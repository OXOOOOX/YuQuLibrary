import { removeBook } from '@yuqu/domain/books';
import { api, currentAccount, json, jsonBody } from '../../../../../lib/api.ts';
import { database } from '../../../../../lib/server.ts';
export const runtime = 'nodejs';
export function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return api(async () => {
    const account = await currentAccount(request, true);
    await jsonBody(request);
    return json(await removeBook(database(), account, (await context.params).id));
  });
}
