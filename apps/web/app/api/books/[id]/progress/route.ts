import { bookProgress } from '@yuqu/domain/books';
import { api, currentAccount, json, jsonBody } from '../../../../../lib/api.ts';
import { database } from '../../../../../lib/server.ts';
export const runtime = 'nodejs';
export function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return api(async () => json(await bookProgress(database(), await currentAccount(request, true),
    (await context.params).id, await jsonBody(request))));
}
