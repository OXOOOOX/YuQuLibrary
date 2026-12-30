import { http } from '@kit.NetworkKit';
import { AccountSync } from './AccountSync';
import { BookError, Upload, validTitle } from './BookFile';

export interface BookPosition { chapterIndex: number; offset: number; }
export interface BookNode { id: string; title: string; kind: string; index: number; }
export interface BookChapter { path?: BookNode[]; index: number; volume: string | null; title: string; paragraphCount: number; }
export interface BookInfo {
  title: string;
  format: string;
  chapterCount: number;
  paragraphCount: number;
  volumeCount: number;
}
export interface PrivateBook extends BookInfo {
  id: string;
  contentVersion: string;
  progress: BookPosition | null;
}
export interface BookPreview extends BookInfo { chapters: BookChapter[]; previewToken: string; }
export interface BookDetail { book: PrivateBook; chapters: BookChapter[]; }
export interface BookImport { book: PrivateBook; duplicate: boolean; }
export interface BookParagraph extends BookPosition { text: string; }
export interface BookBatch {
  contentVersion: string;
  paragraphs: BookParagraph[];
  next: BookPosition | null;
}

interface BooksReply { books: PrivateBook[]; }
interface ProgressReply { progress: BookPosition; }
interface ErrorData { code: string; }
interface ErrorReply { error?: ErrorData; }

function failure(status: number, code: string): BookError {
  if (code === 'BOOK_KEY_UNAVAILABLE') return new BookError('书籍加密服务暂不可用，请稍后重试。');
  if (status === 401) return new BookError('登录已过期，请重新登录。');
  if (code === 'BOOK_NOT_FOUND') return new BookError('书籍不存在或已移除，请刷新书架。', code);
  if (status === 404 || status === 405 || status === 200) return new BookError('当前服务暂不支持书籍，请升级鱼趣服务。');
  if (status === 409) return new BookError('文件已变化或预览过期，请重新预览。', 'PREVIEW_EXPIRED');
  if (status === 413) return new BookError('书籍过大，请检查文件大小、章节数量和段落长度，拆分后重试。');
  if (status === 415) return new BookError('仅支持 TXT 与 EPUB 文件。');
  if (status === 422) return new BookError('无法解析，请选择 UTF-8 文本或未加密、不含外链和脚本的 EPUB。');
  if (code === 'BOOK_LIMIT') return new BookError('书架已满，请先移除不再需要的书。');
  if (status === 429) return new BookError('服务繁忙，请稍后重试。');
  if (status === 400) return new BookError('请检查书名和文件，或刷新书架后重试。');
  if (status === 403) return new BookError('请求被拒绝，请检查鱼趣服务地址。');
  return new BookError('鱼趣服务暂时不可用，请稍后重试。');
}

function invalid(): BookError {
  return new BookError('书籍数据不完整，请刷新或升级鱼趣服务。');
}

function inRange(n: number, max: number): boolean {
  return Number.isSafeInteger(n) && n >= 0 && n <= max;
}

function checkInfo(info: BookInfo): void {
  if (!info || typeof info.title !== 'string' || !validTitle(info.title) ||
    (info.format !== 'txt' && info.format !== 'epub') || !inRange(info.volumeCount, 3000) ||
    !inRange(info.chapterCount, 3000) || info.chapterCount < 1 || !inRange(info.paragraphCount, 150000)) throw invalid();
}

function checkBook(book: PrivateBook): void {
  checkInfo(book);
  if (book.contentVersion !== book.id) throw failure(200, '');
  if (typeof book.id !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(book.id)) throw invalid();
  if (book.progress !== null && (!book.progress || !inRange(book.progress.chapterIndex, book.chapterCount - 1) ||
    !inRange(book.progress.offset, 149999))) throw invalid();
}

export function checkChapters(info: BookInfo, chapters: BookChapter[]): void {
  if (!Array.isArray(chapters) || chapters.length !== info.chapterCount) throw invalid();
  let count: number = 0;
  chapters.forEach((chapter: BookChapter, i: number) => {
    if (!chapter || chapter.index !== i || typeof chapter.title !== 'string' ||
      (chapter.volume !== null && typeof chapter.volume !== 'string') ||
      !inRange(chapter.paragraphCount, 150000)) throw invalid();
    if (chapter.path !== undefined && (!Array.isArray(chapter.path) || chapter.path.some((node: BookNode) =>
      !node || typeof node.id !== 'string' || !node.id || typeof node.title !== 'string' ||
      !inRange(node.index, chapters.length - 1)))) throw invalid();
    count += chapter.paragraphCount;
  });
  if (count !== info.paragraphCount) throw invalid();
}

export class BookApi {
  private owner: number;

  constructor(owner: number) { this.owner = owner; }

  active(): boolean {
    return this.owner >= 0 && AccountSync.getInstance().bookSession() === this.owner;
  }

  private async request(suffix: string, body?: string | ArrayBuffer, type?: string): Promise<string> {
    let response: http.HttpResponse;
    try { response = await AccountSync.getInstance().bookRequest(this.owner, suffix, body, type); }
    catch (error) {
      if (error instanceof BookError) throw error;
      throw new BookError('暂时无法连接鱼趣，请检查网络后重试。');
    }
    const raw: string = typeof response.result === 'string' ? response.result.trim() : '';
    const status: number = response.responseCode;
    if (status === 200 && raw.startsWith('{')) return raw;
    let code: string = '';
    try { code = (JSON.parse(raw) as ErrorReply).error?.code ?? ''; } catch {}
    throw failure(status, code);
  }

  async list(): Promise<PrivateBook[]> {
    const data: BooksReply = JSON.parse(await this.request('')) as BooksReply;
    if (!Array.isArray(data.books) || data.books.length > 50) throw invalid();
    data.books.forEach((book: PrivateBook) => { checkBook(book); });
    return data.books;
  }

  async preview(upload: Upload): Promise<BookPreview> {
    const raw: string = await this.request('/preview', upload.body, upload.type);
    let data: BookPreview;
    try { data = JSON.parse(raw) as BookPreview; }
    catch { throw invalid(); }
    checkInfo(data);
    checkChapters(data, data.chapters);
    if (typeof data.previewToken !== 'string' || !data.previewToken || /[\r\n]/.test(data.previewToken)) throw invalid();
    return data;
  }

  async confirm(upload: Upload): Promise<BookImport> {
    const data: BookImport = JSON.parse(await this.request('', upload.body, upload.type)) as BookImport;
    checkBook(data.book);
    if (typeof data.duplicate !== 'boolean') throw invalid();
    return data;
  }

  async detail(id: string): Promise<BookDetail> {
    const raw: string = await this.request('/' + id);
    let data: BookDetail;
    try { data = JSON.parse(raw) as BookDetail; }
    catch { throw invalid(); }
    checkBook(data.book);
    checkChapters(data.book, data.chapters);
    const p: BookPosition | null = data.book.progress;
    if (data.book.id !== id || (p && p.offset >= Math.max(1, data.chapters[p.chapterIndex].paragraphCount))) throw invalid();
    return data;
  }

  cancel(): void {
    AccountSync.getInstance().cancelBookTransfer(this.owner);
  }

  async batch(id: string, cursor: BookPosition): Promise<BookBatch> {
    const path: string = `/${id}/download?chapterIndex=${cursor.chapterIndex}&offset=${cursor.offset}`;
    return JSON.parse(await this.request(path)) as BookBatch;
  }

  async save(id: string, pos: BookPosition): Promise<void> {
    const raw: string = await this.request('/' + id + '/progress', JSON.stringify(pos));
    const data: ProgressReply = JSON.parse(raw) as ProgressReply;
    if (!data.progress || data.progress.chapterIndex !== pos.chapterIndex || data.progress.offset !== pos.offset) throw invalid();
  }
}
