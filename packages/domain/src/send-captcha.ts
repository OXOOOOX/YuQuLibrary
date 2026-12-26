import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { transaction } from './database.ts';
import { AppError } from './errors.ts';
import { emailAddress, object, uuid } from './validation.ts';

const digest = (secret: string, email: string, id: string, answer: string) =>
  createHmac('sha256', secret).update(JSON.stringify(['send-captcha', email, id, answer])).digest('hex');
const invalidCaptcha = () => new AppError(400, 'INVALID_CAPTCHA', '简易验证码错误、已使用或已过期，请换一题后重试。');

export async function requestSendCaptcha(pool: Pool, secret: string, input: unknown) {
  const email = emailAddress(object(input).email);
  const id = randomUUID();
  const left = randomInt(1, 10), right = randomInt(1, 10);
  await transaction(pool, async db => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('yuqu-send-captchas', 0))");
    // Keep consumed challenges for the hourly budget; storage stays bounded.
    await db.query("DELETE FROM yuqu.send_captchas WHERE created_at <= now()-interval '1 hour'");
    const { rows } = await db.query(`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE email=$1)::int AS per_email FROM yuqu.send_captchas`, [email]);
    if (rows[0].per_email >= 30 || rows[0].total >= 1200) {
      throw new AppError(429, 'RATE_LIMITED', '获取简易验证码过于频繁，请稍后再试。', undefined, 3600);
    }
    await db.query('UPDATE yuqu.send_captchas SET consumed_at=now() WHERE email=$1 AND consumed_at IS NULL', [email]);
    await db.query('INSERT INTO yuqu.send_captchas(id,email,answer_hash) VALUES($1,$2,$3)',
      [id, email, digest(secret, email, id, String(left + right))]);
  });
  return { captchaId: id, prompt: `${left} + ${right} = ?`, expiresIn: 300 };
}

export async function consumeSendCaptcha(pool: Pool, secret: string, email: string, input: Record<string, unknown>) {
  if (!input.captchaId || !input.captchaAnswer) {
    throw new AppError(400, 'CAPTCHA_REQUIRED', '请先完成简易验证码，再发送邮箱验证码。');
  }
  let id: string;
  try { id = uuid(input.captchaId); } catch { throw invalidCaptcha(); }
  if (typeof input.captchaAnswer !== 'string' || !/^\d{1,2}$/.test(input.captchaAnswer.trim())) throw invalidCaptcha();
  // One atomic, committed attempt, including a wrong answer. Concurrent requests
  // and retries cannot reuse it; no mail or OTP budget is touched on failure.
  const { rows } = await pool.query(`UPDATE yuqu.send_captchas SET consumed_at=now()
    WHERE id=$1 AND email=$2 AND consumed_at IS NULL AND expires_at>now() RETURNING answer_hash`, [id, email]);
  const expected = digest(secret, email, id, String(Number(input.captchaAnswer.trim())));
  if (!rows[0] || !timingSafeEqual(Buffer.from(rows[0].answer_hash, 'hex'), Buffer.from(expected, 'hex'))) throw invalidCaptcha();
}
