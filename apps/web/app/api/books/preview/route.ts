import { bookUpload } from '../../../../lib/book-upload.ts';
export const runtime = 'nodejs';
export function POST(request: Request) { return bookUpload(request, true); }
