import { BookApi, BookPosition, PrivateBook } from './BookApi';

class PendingPosition {
  position: BookPosition;
  timer: number = 0;
  writing: boolean = false;
  failed: boolean = false;
  constructor(position: BookPosition) { this.position = position; }
}

// One queue per immutable book and login. Never issue a second POST for a
// book while the first is in flight. Continuous scrolling cannot starve saves.
export class BookProgress {
  private entries: Map<string, PendingPosition> = new Map();
  private api: BookApi;
  private changed: () => void;

  constructor(api: BookApi, changed: () => void) {
    this.api = api;
    this.changed = changed;
  }

  // A GET begun before the final POST settles may return the previous bookmark.
  // Keep that one overlap local, then accept later reads from other devices.
  async list(): Promise<PrivateBook[]> {
    const pending: Map<string, BookPosition> = new Map<string, BookPosition>();
    this.entries.forEach((entry: PendingPosition, id: string) => { pending.set(id, entry.position); });
    const books: PrivateBook[] = await this.api.list();
    books.forEach((book: PrivateBook) => {
      book.progress = this.local(book.id) ?? pending.get(book.id) ?? book.progress;
    });
    return books;
  }

  local(id: string): BookPosition | undefined { return this.entries.get(id)?.position; }

  failed(id: string): boolean { return this.entries.get(id)?.failed === true; }

  mark(id: string, position: BookPosition): void {
    let entry: PendingPosition | undefined = this.entries.get(id);
    if (!entry) {
      entry = new PendingPosition(position);
      this.entries.set(id, entry);
    }
    entry.position = position;
    if (!entry.timer) entry.timer = setTimeout(() => { this.flush(id); }, 1200);
  }

  flush(id: string): void {
    const entry: PendingPosition | undefined = this.entries.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = 0;
    if (!entry.writing && this.api.active()) void this.write(id, entry);
  }

  private async write(id: string, entry: PendingPosition): Promise<void> {
    entry.writing = true;
    const saved: BookPosition = entry.position;
    try {
      await this.api.save(id, saved);
      if (this.entries.get(id) !== entry || !this.api.active()) return;
      entry.failed = false;
      if (entry.position === saved) this.entries.delete(id);
    } catch {
      entry.failed = true;
    } finally {
      entry.writing = false;
      if (this.api.active() && this.entries.get(id) === entry && entry.position !== saved && !entry.timer) this.flush(id);
      if (this.api.active()) this.changed();
    }
  }

  clear(): void {
    this.entries.forEach((entry: PendingPosition) => { if (entry.timer) clearTimeout(entry.timer); });
    this.entries.clear();
  }
}
