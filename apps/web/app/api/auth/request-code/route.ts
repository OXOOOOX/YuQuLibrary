import { requestCode } from '@yuqu/domain/auth';
import { api, checkOrigin, json, jsonBody } from '../../../../lib/api.ts';
import { authSecret, database } from '../../../../lib/server.ts';
import { deliverCode } from '../../../../lib/mail.ts';

export const runtime = 'nodejs';
export function POST(request: Request) {
  return api(async () => {
    checkOrigin(request);
    const input = await jsonBody(request);
    // Old native clients send only JSON and no app version. These headers describe
    // a wire format, not a trusted device. Keep the separate mail budget in auth.
    const headers = request.headers;
    const native = headers.get('accept')?.trim().toLowerCase() === 'application/json' &&
      !['origin', 'referer', 'cookie', 'authorization'].some(name => headers.has(name)) &&
      !Array.from(headers.keys()).some(name => name.startsWith('sec-fetch-'));
    return json(await requestCode(database(), authSecret(), input, deliverCode, native ? 'native' : 'standard'));
  });
}
