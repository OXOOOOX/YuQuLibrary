import assert from 'node:assert/strict';
import { requestCode as sendCode, requestSendCaptcha } from '../../packages/domain/src/auth.ts';

export function solveCaptcha(captcha) {
  const match = /^(\d) \+ (\d) = \?$/.exec(captcha.prompt);
  assert.ok(match, 'Expected a simple addition challenge');
  return { captchaId: captcha.captchaId, captchaAnswer: String(Number(match[1]) + Number(match[2])) };
}

export async function requestCode(pool, secret, input, deliver) {
  const captcha = await requestSendCaptcha(pool, secret, input);
  return sendCode(pool, secret, { ...input, ...solveCaptcha(captcha) }, deliver);
}
