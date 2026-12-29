import { downloadBook } from '@yuqu/domain/books';
import { invalid } from '@yuqu/domain/validation';
import { api, currentAccount, json } from '../../../../../lib/api.ts';
import { database } from '../../../../../lib/server.ts';
export const runtime = 'nodejs';
export function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return api(async () => {
    const account = await currentAccount(request), query = new URL(request.url).searchParams;
    const index = query.get('chapterIndex') ?? '0', offset = query.get('offset') ?? '0';
    if (!/^\d{1,6}$/u.test(index) || !/^\d{1,6}$/u.test(offset)) throw invalid();
    return json(await downloadBook(database(), account, (await context.params).id, Number(index), Number(offset)));
  });
}
