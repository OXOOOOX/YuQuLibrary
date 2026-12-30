import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';

export interface SelectedBook {
  uri: string;
  title: string;
  format: string;
}

export interface Upload {
  type: string;
  body: ArrayBuffer;
}

export class BookError extends Error {
  code: string;
  constructor(message: string, code: string = '') {
    super(message);
    this.code = code;
  }
}

// UTF-8 JSON bytes. The on-disk nonce and authentication tag are separate.
export const BOOK_DIRECTORY_BYTES: number = 16 * 1024 * 1024;

export function directoryTooLarge(): BookError {
  return new BookError('书籍目录超过 16 MiB，请缩短卷章标题或拆分书籍后重试。');
}

export function bookMessage(error: Error): string {
  // Never surface transport errors, native paths or untrusted response text.
  return error instanceof BookError ? error.message : '暂时无法连接鱼趣，请检查网络后重试。';
}

export async function selectBook(): Promise<SelectedBook | undefined> {
  const options = new picker.DocumentSelectOptions();
  options.maxSelectNumber = 1;
  options.fileSuffixFilters = ['书籍|.txt,.epub'];
  let files: string[];
  try {
    files = await new picker.DocumentViewPicker().select(options);
  } catch {
    throw new BookError('没有选到文件，请重新选择。');
  }
  if (!files || files.length === 0) return undefined;
  if (files.length !== 1) throw new BookError('每次请选择一本书。');
  const uri: string = files[0];
  let name: string = '';
  try {
    const path: string = uri.split(/[?#]/)[0];
    name = decodeURIComponent(path.slice(path.lastIndexOf('/') + 1));
  } catch {
    throw new BookError('未能识别文件名，请重新选择。');
  }
  const dot: number = name.lastIndexOf('.');
  const format: string = name.slice(dot + 1).toLowerCase();
  if (dot < 0 || (format !== 'txt' && format !== 'epub')) throw new BookError('请选择 TXT 或 EPUB 文件。');
  return { uri: uri, title: name.slice(0, dot).replace(/[\r\n]/g, ' ').trim(), format: format };
}

export function validTitle(value: string): boolean {
  const title: string = value.trim();
  return title.length > 0 && title.length <= 120 && !/[\x00-\x1f\x7f\ufffd\u2028\u2029]/.test(title);
}

export async function readBook(file: SelectedBook, live: () => boolean): Promise<Uint8Array> {
  try {
    const source: fs.File = await fs.open(file.uri, fs.OpenMode.READ_ONLY);
    try {
      const size: number = (await fs.stat(source.fd)).size;
      if (size > 12 * 1024 * 1024) throw new BookError('文件超过 12 MiB，请选择较小的书。');
      if (size <= 0) throw new BookError('文件为空，请重新选择。');
      const bytes: Uint8Array = new Uint8Array(size);
      const chunk: ArrayBuffer = new ArrayBuffer(Math.min(256 * 1024, size));
      let pos: number = 0;
      while (pos < size && live()) {
        const n: number = await fs.read(source.fd, chunk, { offset: pos, length: Math.min(chunk.byteLength, size - pos) });
        if (n <= 0) break;
        bytes.set(new Uint8Array(chunk, 0, n), pos);
        pos += n;
      }
      if (pos !== size || (await fs.stat(source.fd)).size !== size) {
        throw new BookError('文件读取不完整或已变化，请重新选择。', 'CHANGED');
      }
      return bytes;
    } finally {
      await fs.close(source);
    }
  } catch (error) {
    if (error instanceof BookError) throw error;
    throw new BookError('无法读取选中的文件，请重新选择。', 'CHANGED');
  }
}

export function bookUpload(title: string, format: string, bytes: Uint8Array, token: string): Upload {
  const boundary: string = 'YuQu-' + util.generateRandomUUID();
  const field: string = '--' + boundary + '\r\nContent-Disposition: form-data; name="';
  let prefix: string = field + 'title"\r\n\r\n' + title + '\r\n';
  if (token) prefix += field + 'previewToken"\r\n\r\n' + token + '\r\n';
  const mime: string = format === 'txt' ? 'text/plain' : 'application/epub+zip';
  prefix += field + 'file"; filename="book.' + format + '"\r\nContent-Type: ' + mime + '\r\n\r\n';
  const encoder: util.TextEncoder = new util.TextEncoder();
  const head: Uint8Array = encoder.encodeInto(prefix);
  const tail: Uint8Array = encoder.encodeInto('\r\n--' + boundary + '--\r\n');
  const buffer: ArrayBuffer = new ArrayBuffer(head.length + bytes.length + tail.length);
  const data: Uint8Array = new Uint8Array(buffer);
  data.set(head);
  data.set(bytes, head.length);
  data.set(tail, head.length + bytes.length);
  return { type: 'multipart/form-data; boundary=' + boundary, body: buffer };
}
