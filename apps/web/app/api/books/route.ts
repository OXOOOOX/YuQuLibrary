import { listBooks } from '@yuqu/domain/books';
import { api, currentAccount, json } from '../../../lib/api.ts';
import { bookUpload } from '../../../lib/book-upload.ts';
import { database } from '../../../lib/server.ts';
export const runtime = 'nodejs';
export function GET(request: Request) {
  return api(async () => json(await listBooks(database(), await currentAccount(request))));
}
export function POST(request: Request) { return bookUpload(request, false); }
