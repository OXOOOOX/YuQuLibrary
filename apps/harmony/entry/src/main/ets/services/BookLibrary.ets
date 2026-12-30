import { AccountSync } from './AccountSync';
import { BookApi, BookChapter, BookInfo, BookImport, BookPosition, BookPreview, PrivateBook } from './BookApi';
import { BookError, SelectedBook, Upload, bookMessage, bookUpload, readBook, selectBook, validTitle } from './BookFile';
import { BookReader, BookStore } from './BookStore';
import { BookProgress } from './BookProgress';

export interface ShelfRow {
  book: PrivateBook;
  downloaded: boolean;
  failed: boolean;
  position: BookPosition | null;
}

export interface ReadingPage {
  reader: BookReader;
  chapter: BookChapter;
  start: number;
  revision: number;
}

// Only display fields live in ArkUI state. File URIs, upload bytes, tokens
// and the device credential stay out of the UI model.
export class BookView {
  rows: ShelfRow[] = [];
  busy: string = '';
  error: string = '';
  notice: string = '';
  screen: string = 'shelf';
  transfer: string = '';
  opening: string = '';
  received: number = 0;
  retry: string = '';
  title: string = '';
  format: string = '';
  preview: BookInfo | null = null;
  chapters: BookChapter[] = [];
  pages: ReadingPage[] = [];
  position: BookPosition = { chapterIndex: 0, offset: 0 };
  saveFailed: boolean = false;
}

function matches(a: Uint8Array | undefined, b: Uint8Array): boolean {
  if (!a || a.length !== b.length) return false;
  for (let i: number = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class BookLibrary {
  private static current?: BookLibrary;
  private api: BookApi;
  private saves: BookProgress;
  private view: BookView = new BookView();
  private books: PrivateBook[] = [];
  private store?: BookStore;
  private filesDir: string = '';
  private epoch: number = 0;
  private selected?: SelectedBook;
  private original?: Uint8Array;
  private token: string = '';
  private expiry: number = 0;
  private book?: PrivateBook;
  private reader?: BookReader;
  private revision: number = 0;

  private constructor(owner: number) {
    this.api = new BookApi(owner);
    this.saves = new BookProgress(this.api, () => { this.updateRows(); });
  }

  static instance(): BookLibrary {
    if (BookLibrary.current?.api.active()) return BookLibrary.current;
    const account: AccountSync = AccountSync.getInstance();
    const library: BookLibrary = new BookLibrary(account.bookSession());
    if (library.api.active()) {
      BookLibrary.current = library;
      account.onBookSessionEnd(() => {
        library.saves.clear();
        library.detach(library.view, true);
        BookLibrary.current = undefined;
      });
    }
    return library;
  }

  attach(view: BookView, filesDir: string): void {
    this.view = view;
    this.filesDir = filesDir;
    void this.refresh();
  }

  detach(view: BookView, logout: boolean = false): void {
    if (view !== this.view) return;
    if (!logout) this.flush();
    this.reset();
    this.books = [];
    this.view.rows = [];
    this.view = new BookView();
    if (logout) this.store = undefined;
  }

  private reset(): void {
    this.epoch++;
    if (this.view.busy === 'download' || this.view.busy === 'preview') this.api.cancel();
    this.reader?.close();
    this.reader = undefined;
    this.book = undefined;
    this.clearPreview();
    this.selected = undefined;
    this.view.screen = 'shelf';
    this.view.title = '';
    this.view.format = '';
    this.view.pages = [];
    this.view.position = { chapterIndex: 0, offset: 0 };
    this.view.busy = '';
    this.view.error = '';
    this.view.notice = '';
    this.view.transfer = '';
    this.view.opening = '';
    this.view.retry = '';
    this.view.received = 0;
    this.view.saveFailed = false;
  }

  private clearPreview(): void {
    if (this.expiry) clearTimeout(this.expiry);
    this.expiry = 0;
    this.original?.fill(0);
    this.original = undefined;
    this.token = '';
    this.view.preview = null;
    this.view.chapters = [];
  }

  private live(epoch: number): boolean { return epoch === this.epoch && this.api.active(); }

  private start(action: string): number {
    this.view.busy = action;
    this.view.retry = '';
    this.view.error = '';
    this.view.notice = '';
    return ++this.epoch;
  }

  private updateRows(): void {
    if (!this.api.active()) return;
    this.view.rows = this.books.map((book: PrivateBook): ShelfRow => {
      return { book: book, downloaded: this.store?.has(book.id) === true,
        failed: this.saves.failed(book.id), position: this.saves.local(book.id) ?? book.progress };
    });
    this.view.saveFailed = this.saves.failed(this.book?.id ?? '');
  }

  async refresh(): Promise<void> {
    if (this.view.busy || this.view.screen !== 'shelf') return;
    if (!this.api.active()) { this.view.error = '请先登录鱼趣。'; return; }
    const epoch: number = this.start('refresh');
    try {
      const books: PrivateBook[] = await this.saves.list();
      if (!this.live(epoch)) return;
      this.books = books;
      if (!this.store) {
        const store: BookStore = await BookStore.create(this.filesDir, AccountSync.getInstance().bookIdentity());
        if (!this.live(epoch)) return;
        this.store = store;
      }
    } catch (error) {
      if (this.live(epoch)) this.view.error = bookMessage(error as Error);
    } finally {
      if (this.live(epoch)) { this.view.busy = ''; this.updateRows(); }
    }
  }

  back(): boolean {
    if (this.view.busy === 'confirm' || this.view.busy === 'remove') return true;
    if (this.view.screen === 'contents') { this.view.screen = 'reader'; return true; }
    if (this.view.screen === 'shelf' && !this.view.busy) return false;
    this.flush();
    this.reset();
    this.updateRows();
    return true;
  }

  async choose(): Promise<void> {
    if (!this.api.active() || this.view.busy || this.view.screen !== 'shelf') return;
    const epoch: number = this.start('choose');
    try {
      const selected: SelectedBook | undefined = await selectBook();
      if (!this.live(epoch) || !selected) return;
      this.selected = selected;
      this.view.title = selected.title;
      this.view.format = selected.format;
      this.view.screen = 'import';
    } catch (error) {
      if (this.live(epoch)) this.view.error = bookMessage(error as Error);
    } finally {
      if (this.live(epoch)) this.view.busy = '';
    }
  }

  edit(): void {
    if (this.view.busy || !this.selected) return;
    this.clearPreview();
    this.view.screen = 'import';
    this.view.error = '';
  }

  async upload(confirm: boolean): Promise<void> {
    const file: SelectedBook | undefined = this.selected;
    if (!file || !this.api.active() || this.view.busy || confirm !== !!this.token) return;
    const title: string = this.view.title.trim();
    if (!validTitle(title)) { this.view.error = '请输入 1 至 120 个字符的单行书名。'; return; }
    const epoch: number = this.start(confirm ? 'confirm' : 'preview');
    try {
      const bytes: Uint8Array = await readBook(file, () => this.live(epoch));
      if (!this.live(epoch)) return;
      if (confirm && !matches(this.original, bytes)) throw new BookError('文件已变化，请重新预览。', 'CHANGED');
      const upload: Upload = bookUpload(title, file.format, bytes, this.token);
      if (confirm) {
        const result: BookImport = await this.api.confirm(upload);
        if (!this.live(epoch)) return;
        this.books = [result.book].concat(this.books.filter((b: PrivateBook) => b.id !== result.book.id));
        this.reset();
        this.view.notice = result.duplicate ? '已在云端书架中，保留原书名和进度。' : '已加入个人云端书架。下载后即可阅读。';
        this.updateRows();
      } else {
        const data: BookPreview = await this.api.preview(upload);
        if (!this.live(epoch)) return;
        if (data.title !== title || data.format !== file.format) throw new BookError('预览与所选文件不符，请重试。');
        this.original = bytes;
        this.token = data.previewToken;
        this.view.title = title;
        this.view.preview = { title: title, format: file.format, volumeCount: data.volumeCount,
          chapterCount: data.chapterCount, paragraphCount: data.paragraphCount };
        this.view.chapters = data.chapters;
        this.view.screen = 'preview';
        this.expiry = setTimeout(() => {
          if (this.view.busy || !this.token) return;
          this.edit();
          this.view.error = '预览已过期，请重新预览。';
        }, 900000);
      }
    } catch (error) {
      if (!this.live(epoch)) return;
      if (confirm && error instanceof BookError && (error.code === 'CHANGED' || error.code === 'PREVIEW_EXPIRED')) {
        this.clearPreview();
        this.view.screen = 'import';
      }
      this.view.error = bookMessage(error as Error);
    } finally {
      if (this.live(epoch)) this.view.busy = '';
    }
  }

  async download(id: string): Promise<void> {
    const book: PrivateBook | undefined = this.books.find((b: PrivateBook) => b.id === id);
    if (!this.api.active() || this.view.busy || this.view.screen !== 'shelf' || !book) return;
    if (!this.store) { this.view.error = '请解锁设备并刷新书架后再下载。'; return; }
    const epoch: number = this.start('download');
    this.view.transfer = id;
    this.view.received = 0;
    try {
      await this.store.download(this.api, book, () => this.live(epoch), (count: number) => {
        if (this.live(epoch)) this.view.received = count;
      });
      if (this.live(epoch)) this.view.notice = '已下载并加密保存在本机。';
    } catch (error) {
      if (this.live(epoch)) {
        this.view.retry = id;
        this.view.error = bookMessage(error as Error);
      }
    } finally {
      if (this.live(epoch)) { this.view.busy = ''; this.view.transfer = ''; this.updateRows(); }
    }
  }

  async removeLocal(id: string): Promise<void> {
    if (!this.api.active() || !this.store || this.view.busy || this.view.screen !== 'shelf' ||
      !this.books.some((b: PrivateBook) => b.id === id)) return;
    const epoch: number = this.start('remove');
    try {
      await this.store.remove(id);
      if (this.live(epoch)) this.view.notice = '已移除本机副本，云端书籍和进度仍保留。';
    } catch {
      if (this.live(epoch)) this.view.error = '未能移除本机副本，请重试。';
    } finally {
      if (this.live(epoch)) { this.view.busy = ''; this.updateRows(); }
    }
  }

  async read(id: string): Promise<void> {
    if (!this.api.active() || !this.store || this.view.busy || this.view.screen !== 'shelf' ||
      !this.books.some((b: PrivateBook) => b.id === id) || !this.store.has(id)) return;
    const epoch: number = this.start('open');
    this.view.opening = id;
    try {
      // Validate the current session and refresh cloud progress only. Reading
      // never calls the network directory or download endpoints.
      const books: PrivateBook[] = await this.saves.list();
      if (!this.live(epoch)) return;
      this.books = books;
      const book: PrivateBook | undefined = books.find((b: PrivateBook) => b.id === id);
      if (!book) throw new BookError('书籍已被移除，请刷新书架。');
      const reader: BookReader = await this.store.open(book);
      if (!this.live(epoch)) { reader.close(); return; }
      const pos: BookPosition = book.progress ?? { chapterIndex: 0, offset: 0 };
      if (pos.offset >= Math.max(1, reader.chapters[pos.chapterIndex].paragraphCount)) {
        reader.close();
        throw new BookError('阅读进度无效，请刷新书架。');
      }
      // Prepare the first visible text before mounting the list. Warming
      // adjacent blocks should never move the bookmark or issue HTTP calls.
      reader.warm(pos.chapterIndex, pos.offset);
      if (reader.chapters[pos.chapterIndex].paragraphCount > 0) {
        try { await reader.paragraph(pos.chapterIndex, pos.offset); }
        catch (error) { reader.close(); throw error as Error; }
      }
      if (!this.live(epoch)) { reader.close(); return; }
      this.book = book;
      this.reader = reader;
      this.view.title = book.title;
      this.view.chapters = reader.chapters;
      this.jump(pos.chapterIndex, pos.offset, false);
    } catch (error) {
      if (this.live(epoch)) this.view.error = bookMessage(error as Error);
    } finally {
      if (this.live(epoch)) { this.view.busy = ''; this.view.opening = ''; this.updateRows(); }
    }
  }

  jump(chapter: number, offset: number = 0, save: boolean = true): void {
    if (!this.reader || !this.book || !this.api.active() || !this.reader.chapters[chapter]) return;
    const page: ReadingPage = { reader: this.reader, chapter: this.reader.chapters[chapter], start: offset, revision: ++this.revision };
    this.view.pages = [page];
    this.view.screen = 'reader';
    this.view.position = { chapterIndex: chapter, offset: offset };
    if (save) this.record(this.view.position);
  }

  seen(revision: number, index: number, offset: number): void {
    if (revision !== this.revision || this.view.screen !== 'reader' || !this.reader || !this.book ||
      !this.api.active() || (index === this.view.position.chapterIndex && offset === this.view.position.offset)) return;
    if (!this.reader.chapters[index] || offset < 0 || offset >= Math.max(1, this.reader.chapters[index].paragraphCount)) return;
    this.view.position = { chapterIndex: index, offset: offset };
    this.record(this.view.position);
  }

  private record(position: BookPosition): void {
    if (!this.book) return;
    this.book.progress = position;
    this.saves.mark(this.book.id, position);
  }

  flush(id: string = ''): void {
    this.saves.flush(id || this.book?.id || '');
  }
}
