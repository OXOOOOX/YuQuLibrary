import { bookPage } from '@yuqu/domain/books';
import { invalid } from '@yuqu/domain/validation';
import { api, currentAccount, json } from '../../../../../../lib/api.ts';
import { database } from '../../../../../../lib/server.ts';
export const runtime = 'nodejs';
function number(value: string) {
  if (!/^\d{1,6}$/u.test(value)) throw invalid('页码无效。');
  return Number(value);
}
export function GET(request: Request, context: { params: Promise<{ id: string; index: string }> }) {
  return api(async () => {
    const account = await currentAccount(request), { id, index } = await context.params;
    const query = new URL(request.url).searchParams;
    return json(await bookPage(database(), account, id, number(index), number(query.get('offset') ?? '0'), number(query.get('limit') ?? '50')));
  });
}
