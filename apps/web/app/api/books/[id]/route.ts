import { bookDetails } from '@yuqu/domain/books';
import { api, currentAccount, json } from '../../../../lib/api.ts';
import { database } from '../../../../lib/server.ts';
export const runtime = 'nodejs';
export function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return api(async () => json(await bookDetails(database(), await currentAccount(request), (await context.params).id)));
}
