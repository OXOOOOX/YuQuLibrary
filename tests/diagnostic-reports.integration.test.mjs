import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { purgeExpiredDiagnosticReports, submitDiagnosticReport } from '../packages/domain/src/diagnostic-reports.ts';

const url = process.env.YUQU_TEST_DATABASE_URL;
const pool = url ? new pg.Pool({ connectionString: url, max: 8 }) : null;
const integration = (name, run) => test(name, { skip: !url }, run);
before(async () => {
  if (!pool) return;
  assert.match(new URL(url).pathname, /_test$/u);
  assert.match((await pool.query('SELECT current_database() AS name')).rows[0].name, /_test$/u);
  await pool.query('DROP SCHEMA IF EXISTS yuqu CASCADE');
  await pool.query('DROP TABLE IF EXISTS public.yuqu_schema_migrations');
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../scripts/migrate.mjs', import.meta.url))], {
    env: { ...process.env, DATABASE_URL: url }, windowsHide: true, timeout: 15000
  });
});
after(async () => { await pool?.end(); });

async function account() {
  const user = { id: randomUUID() }, session = { id: randomUUID() };
  await pool.query('INSERT INTO yuqu.users(id,email) VALUES($1,$2)', [user.id, user.id + '@example.test']);
  await pool.query(`INSERT INTO yuqu.device_sessions(id,user_id,token_hash,client,device_name,expires_at)
    VALUES ($1,$2,$3,'harmony','simulator',now()+interval '1 hour')`, [session.id, user.id, randomUUID()]);
  return { user, session };
}
function playback(mediaVersionId = 'fixture-pcm-v1') {
  return { reportId: randomUUID(), kind: 'playback', mediaVersionId,
    events: [{ type: 'error', atMs: Date.now(), positionMs: 1200, code: 5400103 }] };
}

integration('concurrent reports honor the account limit and identical retries keep their receipt', async () => {
  const user = await account(), first = playback();
  const receipts = await Promise.all(Array.from({ length: 3 }, () => submitDiagnosticReport(pool, user, first)));
  assert.deepEqual(receipts, Array(3).fill({ reportId: first.reportId }));
  const removableMedia = randomUUID();
  await pool.query(`INSERT INTO yuqu.media_versions(id,content_id,title,duration_ms,owner_user_id)
    VALUES ($1,$2,'temporary test',3000,$3)`, [removableMedia, randomUUID(), user.user.id]);
  await submitDiagnosticReport(pool, user, playback(removableMedia));
  const batch = await Promise.allSettled(Array.from({ length: 14 }, () => submitDiagnosticReport(pool, user, playback())));
  assert.equal(batch.filter(item => item.status === 'fulfilled').length, 8);
  for (const item of batch.filter(item => item.status === 'rejected')) assert.equal(item.reason.code, 'DIAGNOSTIC_RATE_LIMIT');
  assert.deepEqual(await submitDiagnosticReport(pool, user, first), receipts[0]);
  await assert.rejects(submitDiagnosticReport(pool, user, { ...first, sdkApi: 26 }), { code: 'DIAGNOSTIC_ID_CONFLICT' });
  const other = await account();
  await assert.rejects(submitDiagnosticReport(pool, other, first), { code: 'DIAGNOSTIC_ID_CONFLICT' });
  await pool.query('DELETE FROM yuqu.media_versions WHERE id=$1', [removableMedia]);
  await assert.rejects(submitDiagnosticReport(pool, user, playback()), { code: 'DIAGNOSTIC_RATE_LIMIT' });
  await pool.query(`UPDATE yuqu.diagnostic_submissions SET created_at=now()-interval '25 hours'
    WHERE user_id=$1 AND created_at=(SELECT created_at FROM yuqu.diagnostic_reports WHERE id=$2)`, [user.user.id, first.reportId]);
  await submitDiagnosticReport(pool, user, playback());
  await pool.query('UPDATE yuqu.device_sessions SET revoked_at=now() WHERE id=$1', [user.session.id]);
  await assert.rejects(submitDiagnosticReport(pool, user, first), { code: 'UNAUTHENTICATED' });
});

integration('reports enforce ownership for archived media and related jobs and expire by receipt time', async () => {
  const owner = await account(), other = await account(), media = randomUUID(), job = randomUUID();
  await pool.query(`INSERT INTO yuqu.media_versions(id,content_id,title,duration_ms,owner_user_id,audio_available)
    VALUES ($1,$2,'archived test',3000,$3,false)`, [media, randomUUID(), owner.user.id]);
  await pool.query(`INSERT INTO yuqu.transcript_jobs(id,media_version_id,user_id,status) VALUES ($1,$2,$3,'failed')`,
    [job, media, owner.user.id]);
  const input = { reportId: randomUUID(), kind: 'transcription', mediaVersionId: media, jobId: job,
    events: [{ type: 'transcript_failed', atMs: 0, positionMs: 0, attempts: 3 }] };
  await assert.rejects(submitDiagnosticReport(pool, other, input), { code: 'MEDIA_NOT_FOUND' });
  await assert.rejects(submitDiagnosticReport(pool, owner, { ...input, mediaVersionId: 'fixture-pcm-v1' }), { code: 'TRANSCRIPT_NOT_FOUND' });
  await assert.rejects(submitDiagnosticReport(pool, owner, { ...input, jobId: randomUUID() }), { code: 'TRANSCRIPT_NOT_FOUND' });
  await submitDiagnosticReport(pool, owner, input);
  const stale = playback(), recent = playback(), onMedia = playback(media);
  for (const report of [stale, recent, onMedia]) await submitDiagnosticReport(pool, owner, report);
  await pool.query("UPDATE yuqu.diagnostic_reports SET created_at=now()-interval '15 days' WHERE id=$1", [stale.reportId]);
  await pool.query("UPDATE yuqu.diagnostic_submissions SET created_at=now()-interval '25 hours' WHERE user_id=$1", [owner.user.id]);
  await purgeExpiredDiagnosticReports(pool);
  assert.equal((await pool.query('SELECT 1 FROM yuqu.diagnostic_submissions WHERE user_id=$1', [owner.user.id])).rowCount, 0);
  const ids = async () => (await pool.query('SELECT id FROM yuqu.diagnostic_reports WHERE user_id=$1', [owner.user.id])).rows.map(row => row.id).sort();
  assert.deepEqual(await ids(), [recent.reportId, input.reportId, onMedia.reportId].sort());
  await pool.query('DELETE FROM yuqu.transcript_jobs WHERE id=$1', [job]);
  await pool.query('DELETE FROM yuqu.media_versions WHERE id=$1', [media]);
  assert.deepEqual(await ids(), [recent.reportId]);
});
