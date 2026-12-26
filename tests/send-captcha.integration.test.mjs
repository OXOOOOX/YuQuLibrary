import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { requestCode, requestSendCaptcha } from '../packages/domain/src/auth.ts';

const url = process.env.YUQU_TEST_DATABASE_URL || '';
const pool = url ? new pg.Pool({ connectionString: url, max: 8 }) : null;
const secret = 'send-captcha-integration-only-secret-12345678901234567890';
const integration = (name, work) => test(name, { skip: !url }, work);
const run = promisify(execFile);
const trackedEmails = new Set();

before(async () => {
  if (!pool) return;
  const parsed = new URL(url);
  assert.match(parsed.pathname, /_test$/u, 'Refusing to reset a database without _test suffix');
  assert.match((await pool.query('SELECT current_database() AS name')).rows[0].name, /_test$/u);
  await pool.query('DROP SCHEMA IF EXISTS yuqu CASCADE');
  await pool.query('DROP TABLE IF EXISTS public.yuqu_schema_migrations');
  await run(process.execPath, [fileURLToPath(new URL('../scripts/migrate.mjs', import.meta.url))], {
    env: { ...process.env, DATABASE_URL: url }, windowsHide: true, timeout: 15000
  });
});

afterEach(async () => {
  if (!pool || trackedEmails.size === 0) return;
  const emails = [...trackedEmails];
  await pool.query('DELETE FROM yuqu.send_captchas WHERE email = ANY($1::text[])', [emails]);
  await pool.query('DELETE FROM yuqu.login_challenges WHERE email = ANY($1::text[])', [emails]);
  trackedEmails.clear();
});

after(async () => { await pool?.end(); });

function email(label = 'case') {
  const value = `send-captcha-${label}-${randomUUID()}@example.test`;
  trackedEmails.add(value);
  return value;
}

function answerFor(captcha) {
  const match = /^(\d+) \+ (\d+) = \?$/u.exec(captcha.prompt);
  assert.ok(match, `Unexpected captcha prompt: ${captcha.prompt}`);
  return String(Number(match[1]) + Number(match[2]));
}

function captchaInput(captcha, address) {
  return { email: address, captchaId: captcha.captchaId, captchaAnswer: answerFor(captcha) };
}

function delivering(messages, value = 'local') {
  return async message => { messages.push(message); return value; };
}

function fail(errorCode) {
  return error => error?.code === errorCode;
}

async function countRows(table, address) {
  const result = await pool.query(`SELECT count(*)::int AS count FROM yuqu.${table} WHERE email=$1`, [address]);
  return result.rows[0].count;
}

async function insertCaptchas(rows) {
  const params = [];
  const values = rows.map((row, index) => {
    const offset = index * 4;
    params.push(row.id, row.email, row.createdAt || new Date(), '00'.repeat(32));
    return `($${offset + 1},$${offset + 2},$${offset + 3},$${offset + 4})`;
  }).join(',');
  await pool.query(`INSERT INTO yuqu.send_captchas(id,email,created_at,answer_hash) VALUES ${values}`, params);
}

integration('requires a simple captcha and stores only its HMAC answer', async () => {
  const address = email('required');
  const messages = [];
  await assert.rejects(requestCode(pool, secret, { email: address }, delivering(messages)), fail('CAPTCHA_REQUIRED'));
  assert.equal(messages.length, 0);
  assert.equal(await countRows('login_challenges', address), 0);

  const captcha = await requestSendCaptcha(pool, secret, { email: address });
  assert.deepEqual(Object.keys(captcha).sort(), ['captchaId', 'expiresIn', 'prompt']);
  const answer = answerFor(captcha);
  const row = (await pool.query('SELECT * FROM yuqu.send_captchas WHERE id=$1', [captcha.captchaId])).rows[0];
  assert.equal(row.email, address);
  assert.equal(row.answer_hash.length, 64);
  assert.equal(row.answer_hash, createHmac('sha256', secret)
    .update(JSON.stringify(['send-captcha', address, captcha.captchaId, answer])).digest('hex'));
  assert.match(captcha.prompt, /^\d+ \+ \d+ = \?$/u);
  assert.doesNotMatch(captcha.prompt, /= \d+$/u);

  const wrong = String(Number(answer) + 1);
  await assert.rejects(requestCode(pool, secret, { email: address, captchaId: captcha.captchaId, captchaAnswer: wrong }, delivering(messages)), fail('INVALID_CAPTCHA'));
  assert.equal(messages.length, 0);
  assert.equal(await countRows('login_challenges', address), 0);
  assert.ok((await pool.query('SELECT consumed_at FROM yuqu.send_captchas WHERE id=$1', [captcha.captchaId])).rows[0].consumed_at);
  await assert.rejects(requestCode(pool, secret, captchaInput(captcha, address), delivering(messages)), fail('INVALID_CAPTCHA'));
});

integration('binds a captcha to its email, expires it, and invalidates refreshed questions', async () => {
  const address = email('binding');
  const other = email('other');
  const first = await requestSendCaptcha(pool, secret, { email: address });
  const firstInput = captchaInput(first, address);
  await assert.rejects(requestCode(pool, secret, { ...firstInput, email: other }, async () => 'local'), fail('INVALID_CAPTCHA'));
  assert.equal((await pool.query('SELECT consumed_at FROM yuqu.send_captchas WHERE id=$1', [first.captchaId])).rows[0].consumed_at, null);
  assert.equal(await countRows('login_challenges', other), 0);

  const refreshed = await requestSendCaptcha(pool, secret, { email: address });
  assert.notEqual(refreshed.captchaId, first.captchaId);
  assert.ok((await pool.query('SELECT consumed_at FROM yuqu.send_captchas WHERE id=$1', [first.captchaId])).rows[0].consumed_at);
  await assert.rejects(requestCode(pool, secret, firstInput, async () => 'local'), fail('INVALID_CAPTCHA'));

  await pool.query("UPDATE yuqu.send_captchas SET expires_at=now()-interval '1 second' WHERE id=$1", [refreshed.captchaId]);
  await assert.rejects(requestCode(pool, secret, captchaInput(refreshed, address), async () => 'local'), fail('INVALID_CAPTCHA'));
  assert.equal(await countRows('login_challenges', address), 0);
});

integration('sends one email per captcha and rejects a replay', async () => {
  const address = email('success');
  const captcha = await requestSendCaptcha(pool, secret, { email: address.toUpperCase() });
  const messages = [];
  const issued = await requestCode(pool, secret, captchaInput(captcha, address.toUpperCase()), delivering(messages));
  assert.equal(issued.delivery, 'local');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].email, address);
  assert.match(messages[0].code, /^\d{6}$/u);
  assert.equal((await pool.query('SELECT status FROM yuqu.login_challenges WHERE id=$1', [issued.challengeId])).rows[0].status, 'sent');
  assert.equal(await countRows('login_challenges', address), 1);
  await assert.rejects(requestCode(pool, secret, captchaInput(captcha, address.toUpperCase()), delivering(messages)), fail('INVALID_CAPTCHA'));
  assert.equal(messages.length, 1);
  assert.equal(await countRows('login_challenges', address), 1);
});

integration('concurrent submissions consume a captcha exactly once', async () => {
  const address = email('concurrent');
  const captcha = await requestSendCaptcha(pool, secret, { email: address });
  const input = captchaInput(captcha, address);
  const messages = [];
  const outcomes = await Promise.allSettled([
    requestCode(pool, secret, input, delivering(messages)),
    requestCode(pool, secret, input, delivering(messages))
  ]);
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter(item => item.status === 'rejected' && item.reason?.code === 'INVALID_CAPTCHA').length, 1);
  assert.equal(messages.length, 1);
  assert.equal(await countRows('login_challenges', address), 1);
});

integration('mail failure consumes the captcha and leaves the OTP failed', async () => {
  const address = email('mail-failure');
  const captcha = await requestSendCaptcha(pool, secret, { email: address });
  await assert.rejects(requestCode(pool, secret, captchaInput(captcha, address), async () => { throw new Error('smtp offline'); }), fail('EMAIL_UNAVAILABLE'));
  assert.equal(await countRows('login_challenges', address), 1);
  assert.equal((await pool.query('SELECT status FROM yuqu.login_challenges WHERE email=$1', [address])).rows[0].status, 'failed');
  await assert.rejects(requestCode(pool, secret, captchaInput(captcha, address), async () => 'smtp'), fail('INVALID_CAPTCHA'));
});

integration('keeps the existing sixty-second email send limit', async () => {
  const address = email('cooldown');
  const firstCaptcha = await requestSendCaptcha(pool, secret, { email: address });
  await requestCode(pool, secret, captchaInput(firstCaptcha, address), async () => 'local');
  const secondCaptcha = await requestSendCaptcha(pool, secret, { email: address });
  const messages = [];
  await assert.rejects(requestCode(pool, secret, captchaInput(secondCaptcha, address), delivering(messages)), fail('RATE_LIMITED'));
  assert.equal(messages.length, 0);
  assert.equal(await countRows('login_challenges', address), 1);
});

integration('enforces per-email and global captcha budgets', async () => {
  const perEmail = email('per-limit');
  await insertCaptchas(Array.from({ length: 30 }, () => ({ id: randomUUID(), email: perEmail })));
  await assert.rejects(requestSendCaptcha(pool, secret, { email: perEmail }), fail('RATE_LIMITED'));
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM yuqu.send_captchas WHERE email=$1', [perEmail])).rows[0].count, 30);
  await pool.query('DELETE FROM yuqu.send_captchas WHERE email=$1', [perEmail]);

  const globalRows = Array.from({ length: 1199 }, () => ({ id: randomUUID(), email: email('global') }));
  await insertCaptchas(globalRows);
  const target = email('global-target');
  const boundary = await requestSendCaptcha(pool, secret, { email: target });
  assert.ok(boundary.captchaId);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM yuqu.send_captchas')).rows[0].count, 1200);
  await assert.rejects(requestSendCaptcha(pool, secret, { email: target }), fail('RATE_LIMITED'));
});

integration('deletes captcha rows outside the one-hour window before issuing a new question', async () => {
  const address = email('window');
  const oldId = randomUUID();
  await insertCaptchas([{ id: oldId, email: address, createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) }]);
  const current = await requestSendCaptcha(pool, secret, { email: address });
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM yuqu.send_captchas WHERE id=$1', [oldId])).rows[0].count, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM yuqu.send_captchas WHERE id=$1', [current.captchaId])).rows[0].count, 1);
});
