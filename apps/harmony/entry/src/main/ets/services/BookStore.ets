import { fileIo as fs } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { BookApi, BookBatch, BookChapter, BookDetail, BookPosition, PrivateBook, checkChapters } from './BookApi';
import { BookCipher, bookKey, bookScope } from './BookCipher';
import { BookError } from './BookFile';

interface LocalIndex {
  chapters: BookChapter[];
  ends: number[];
}

function damaged(): BookError {
  return new BookError('书籍校验未通过，请重试下载。');
}

function storageFailure(): BookError {
  return new BookError('无法使用本机加密副本，请解锁设备、检查剩余空间后重试，或移除本机副本再下载。');
}

function same(a: BookPosition | null, b: BookPosition | null): boolean {
  return a === null ? b === null : !!b && a.chapterIndex === b.chapterIndex && a.offset === b.offset;
}

function nextPosition(chapters: BookChapter[], chapter: number, offset: number): BookPosition | null {
  while (chapter < chapters.length && chapters[chapter].paragraphCount === offset) {
    chapter++;
    offset = 0;
  }
  if (chapter === chapters.length) return null;
  return { chapterIndex: chapter, offset: offset };
}

// Keep only a small window of authenticated blocks. A pending decrypt may
// finish after logout, so every caller also checks the reader's lifetime.
export class BookReader {
  chapters: BookChapter[];
  private starts: number[] = [];
  private ends: number[];
  private dir: string;
  private cipher: BookCipher;
  private blocks: Map<number, Promise<string[]>> = new Map();
  private ready: Map<number, string[]> = new Map();
  private center: number = -1;
  private closed: boolean = false;

  constructor(index: LocalIndex, dir: string, cipher: BookCipher) {
    this.chapters = index.chapters;
    this.ends = index.ends;
    this.dir = dir;
    this.cipher = cipher;
    let start: number = 0;
    for (const chapter of index.chapters) {
      this.starts.push(start);
      start += chapter.paragraphCount;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.blocks.clear();
    this.ready.clear();
    this.chapters = [];
    this.cipher.clear();
  }

  private async block(i: number): Promise<string[]> {
    const rows: string[] = JSON.parse(await this.cipher.read(this.dir, String(i))) as string[];
    if (this.closed || rows.length !== this.ends[i] - (this.ends[i - 1] ?? 0)) throw damaged();
    return rows;
  }

  private fetchBlock(i: number): Promise<string[]> {
    const prior: Promise<string[]> | undefined = this.blocks.get(i);
    if (prior) return prior;
    const pending: Promise<string[]> = this.block(i).then((rows: string[]) => {
      if (!this.closed && this.blocks.get(i) === pending) this.ready.set(i, rows);
      return rows;
    }).catch((_error: Error) => {
      if (this.blocks.get(i) === pending) this.blocks.delete(i);
      throw storageFailure();
    });
    this.blocks.set(i, pending);
    return pending;
  }

  private blockAt(absolute: number): number {
    return this.ends.findIndex((end: number) => end > absolute);
  }

  // May read one encrypted block on either side of the viewport. This is
  // deliberately independent of both the network and the progress writer.
  warm(chapter: number, offset: number): void {
    if (this.closed) return;
    const i: number = this.blockAt(this.starts[chapter] + offset);
    if (i < 0 || this.center === i) return;
    this.center = i;
    this.blocks.forEach((_value: Promise<string[]>, k: number) => {
      if (Math.abs(i - k) > 1) { this.blocks.delete(k); this.ready.delete(k); }
    });
    for (let k: number = Math.max(0, i - 1); k <= Math.min(i + 1, this.ends.length - 1); k++) {
      void this.fetchBlock(k).catch((_error: Error) => {});
    }
  }

  cached(chapter: number, offset: number): string | undefined {
    const absolute: number = this.starts[chapter] + offset;
    const i: number = this.blockAt(absolute);
    return this.ready.get(i)?.[absolute - (this.ends[i - 1] ?? 0)];
  }

  async paragraph(chapter: number, offset: number): Promise<string> {
    if (this.closed || !this.chapters[chapter] || offset < 0 || offset >= this.chapters[chapter].paragraphCount) throw damaged();
    const absolute: number = this.starts[chapter] + offset;
    const i: number = this.blockAt(absolute);
    if (i < 0) throw damaged();
    const rows: string[] = await this.fetchBlock(i);
    if (this.closed) throw damaged();
    if (Math.abs(i - this.center) > 1) { this.blocks.delete(i); this.ready.delete(i); }
    return rows[absolute - (this.ends[i - 1] ?? 0)];
  }
}

export class BookStore {
  private scope: string;
  private root: string;

  private constructor(scope: string, root: string) {
    this.scope = scope;
    this.root = root;
  }

  private static async discardStage(path: string): Promise<void> {
    try { await fs.rmdir(path); }
    catch {
      // Only part-* directories can reach here. Retry on the next store open
      // without hiding the download error or blocking completed books.
    }
  }

  static async create(filesDir: string, identity: string): Promise<BookStore> {
    if (!filesDir) throw storageFailure();
    const scope: string = await bookScope(identity);
    const root: string = filesDir + '/' + scope;
    try {
      if (!fs.accessSync(root)) fs.mkdirSync(root);
      // Clean interrupted downloads after a process death, only inside this account.
      for (const name of await fs.listFile(root)) {
        if (/^part-[0-9a-f-]{36}$/i.test(name)) await BookStore.discardStage(root + '/' + name);
      }
    } catch { throw storageFailure(); }
    return new BookStore(scope, root);
  }

  private path(id: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw damaged();
    return this.root + '/' + id;
  }

  has(id: string): boolean {
    try { return fs.accessSync(this.path(id) + '/index'); }
    catch { return false; }
  }

  async remove(id: string): Promise<void> {
    const dir: string = this.path(id);
    try { if (fs.accessSync(dir)) await fs.rmdir(dir); }
    catch { throw storageFailure(); }
  }

  async open(book: PrivateBook): Promise<BookReader> {
    const dir: string = this.path(book.id);
    let cipher: BookCipher | undefined = undefined;
    try {
      cipher = new BookCipher(await bookKey(this.scope, false), this.scope, book.id);
      const index: LocalIndex = JSON.parse(await cipher.read(dir, 'index')) as LocalIndex;
      checkChapters(book, index.chapters);
      if (index.ends[index.ends.length - 1] !== book.paragraphCount) throw damaged();
      return new BookReader(index, dir, cipher);
    } catch (error) {
      cipher?.clear();
      if (error instanceof BookError) throw error;
      throw storageFailure();
    }
  }

  async download(api: BookApi, book: PrivateBook, live: () => boolean, progress: (n: number) => void): Promise<void> {
    const dir: string = this.path(book.id);
    const stage: string = this.root + '/part-' + util.generateRandomUUID();
    if (this.has(book.id)) return;
    let cipher: BookCipher | undefined = undefined;
    let ownsStage: boolean = false;
    try {
      if (fs.accessSync(dir)) throw storageFailure();
      const existing: string[] = await fs.listFile(this.root);
      if (!live()) return;
      const first: boolean = !existing.some((name: string) => /^[0-9a-f-]{36}$/i.test(name));
      fs.mkdirSync(stage);
      ownsStage = true;
      cipher = new BookCipher(await bookKey(this.scope, first), this.scope, book.id);
      if (!live()) return;
      const detail: BookDetail = await api.detail(book.id);
      checkChapters(book, detail.chapters);
      const index: LocalIndex = { chapters: detail.chapters, ends: [] };
      let expected: BookPosition | null = nextPosition(index.chapters, 0, 0);
      let cursor: BookPosition = { chapterIndex: 0, offset: 0 };
      let count: number = 0;
      let size: number = 0;
      const encoder: util.TextEncoder = new util.TextEncoder();
      while (live() && expected !== null) {
        const batch: BookBatch = await api.batch(book.id, cursor);
        if (!live()) return;
        if (batch.contentVersion !== book.contentVersion || !Array.isArray(batch.paragraphs) ||
          batch.paragraphs.length === 0 || batch.paragraphs.length > 2000) throw damaged();
        const lines: string[] = [];
        for (const p of batch.paragraphs) {
          if (!p || expected === null || !same(expected, p) || typeof p.text !== 'string' ||
            !p.text.length || p.text.length > 65536) throw damaged();
          expected = nextPosition(index.chapters, p.chapterIndex, p.offset + 1);
          lines.push(p.text);
        }
        if (!same(expected, batch.next)) throw damaged();
        count += lines.length;
        size += encoder.encodeInto(lines.join('')).length;
        if (size > 32 * 1024 * 1024) throw damaged();
        await cipher.write(stage, String(index.ends.length), JSON.stringify(lines));
        if (!live()) return;
        index.ends.push(count);
        progress(count);
        if (batch.next === null) break;
        cursor = batch.next;
      }
      if (!live()) return;
      if (expected !== null || count !== book.paragraphCount || count === 0) throw damaged();
      await cipher.write(stage, 'index', JSON.stringify(index));
      if (!live()) return;
      // No async gap between checking the owning session and publishing.
      if (fs.accessSync(dir)) throw storageFailure();
      fs.renameSync(stage, dir);
      ownsStage = false;
    } catch (error) {
      if (error instanceof BookError) throw error;
      throw storageFailure();
    } finally {
      try { cipher?.clear(); }
      catch {
        // An invalid key handle must not interrupt staging cleanup or
        // replace the result of the already completed download attempt.
      }
      if (ownsStage) await BookStore.discardStage(stage);
    }
  }
}
