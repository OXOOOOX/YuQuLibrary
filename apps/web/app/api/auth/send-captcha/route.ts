import { requestSendCaptcha } from '@yuqu/domain/auth';
import { api, checkOrigin, json, jsonBody } from '../../../../lib/api.ts';
import { authSecret, database } from '../../../../lib/server.ts';

export const runtime = 'nodejs';
export function POST(request: Request) {
  return api(async () => {
    checkOrigin(request);
    return json(await requestSendCaptcha(database(), authSecret(), await jsonBody(request)));
  });
}
