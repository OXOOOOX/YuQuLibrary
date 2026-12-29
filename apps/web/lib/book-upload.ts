import busboy from 'busboy';
import { pipeline } from 'node:stream/promises';
import { MAX_FILE, badFormat, importBook, previewBook, tooLarge } from '@yuqu/domain/books';
import { AppError } from '@yuqu/domain/errors';
import { invalid } from '@yuqu/domain/validation';
import { api, currentAccount, json } from './api.ts';
import { authSecret, database } from './server.ts';

const maxBody = 13 * 1024 * 1024;
async function* limited(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      size += value.length;
      if (size > maxBody) throw tooLarge();
      yield value;
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

async function multipart(request: Request) {
  const type = request.headers.get('content-type') ?? '';
  if (!/^multipart\/form-data\s*;/iu.test(type) || !request.body) throw badFormat();
  if (Number(request.headers.get('content-length')) > maxBody) throw tooLarge();
  let filename = '', error: AppError | undefined;
  const fields = new Map<string, string>(), chunks: Buffer[] = [];
  try {
    const parser = busboy({ headers: { 'content-type': type },
      limits: { files: 1, fields: 2, parts: 4, fileSize: MAX_FILE + 1, fieldSize: 1024 } });
    const reject = () => { error = invalid(); };
    parser.on('filesLimit', reject).on('fieldsLimit', reject).on('partsLimit', reject);
    parser.on('field', (key, value, meta) => {
      if (!['title', 'previewToken'].includes(key) || fields.has(key) || meta.valueTruncated) reject();
      fields.set(key, value);
    });
    parser.on('file', (key, file, meta) => {
      if (key !== 'file') reject();
      filename = meta.filename ?? '';
      file.on('data', chunk => chunks.push(chunk));
      file.on('limit', () => { error = tooLarge(); });
      file.on('error', reject);
    });
    await pipeline(limited(request.body), parser);
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    throw invalid('上传未完成，请重新选择文件。');
  }
  if (error) throw error;
  const format = filename.split('.').at(-1)?.toLowerCase();
  if (!filename.includes('.') || (format !== 'txt' && format !== 'epub')) throw badFormat();
  return { upload: { title: fields.get('title') ?? '', format: format as 'txt' | 'epub', bytes: Buffer.concat(chunks) },
    token: fields.get('previewToken') ?? '' };
}

// Bound simultaneous in-memory ZIP / text processing in the web container.
const state = globalThis as typeof globalThis & { yuquUploads?: number };
export function bookUpload(request: Request, preview: boolean) {
  return api(async () => {
    const account = await currentAccount(request, true);
    if ((state.yuquUploads ?? 0) >= 2) throw new AppError(429, 'BOOK_BUSY', '正在处理其他文件，请稍后重试。', undefined, 3);
    state.yuquUploads = (state.yuquUploads ?? 0) + 1;
    try {
      const { upload, token } = await multipart(request);
      return json(preview ? await previewBook(account, upload, authSecret()) :
        await importBook(database(), account, upload, authSecret(), token));
    } finally { state.yuquUploads--; }
  });
}
