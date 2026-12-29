import type { Book, BookChapter, BookDownload, BookPosition } from '@yuqu/contracts';

export const pageSize = 20;
const storeName = 'copies';
const encoder = new TextEncoder();
export const storageError = '无法使用此浏览器的加密存储。请检查安全连接、存储权限和可用空间。';
export const invalidCopy = '书籍校验未通过，请移除本机副本后重新下载。';
type Address = [string, string, number, number];
type Sealed = { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer };
type Header = Sealed & { key: CryptoKey };
type Read = <T>(path: string) => Promise<T>;

function openDB(): Promise<IDBDatabase> {
  if (!globalThis.crypto?.subtle || !globalThis.indexedDB) throw new Error(storageError);
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('yuqu-private-books', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error(storageError));
  });
}

// A single atomic commit makes the encrypted directory and all pages visible.
// A cancelled or failed transfer leaves no partial data in IndexedDB.
async function access<T>(mode: IDBTransactionMode, signal: AbortSignal, work: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await openDB();
  try {
    signal.throwIfAborted();
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      const stop = () => { try { tx.abort(); } catch { /* already settled */ } };
      signal.addEventListener('abort', stop, { once: true });
      const finish = () => signal.removeEventListener('abort', stop);
      tx.onabort = () => { finish(); reject(new Error(storageError)); };
      try {
        const result = work(tx.objectStore(storeName));
        tx.oncomplete = () => { finish(); resolve(result.result); };
      } catch { stop(); finish(); reject(new Error(storageError)); }
    });
  } finally { db.close(); }
}

const header = (owner: string, book: Book): Address => [owner, book.contentVersion, -1, 0];
const range = (owner: string, book: Book) => IDBKeyRange.bound(header(owner, book), [owner, book.contentVersion, Infinity]);
const algorithm = (address: Address, iv: Uint8Array<ArrayBuffer>) =>
  ({ name: 'AES-GCM', iv, additionalData: encoder.encode(JSON.stringify(address)) });
async function seal(key: CryptoKey, address: Address, value: unknown): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(algorithm(address, iv), key, encoder.encode(JSON.stringify(value)));
  return { iv, data };
}
async function unseal<T>(key: CryptoKey, address: Address, value: Sealed): Promise<T> {
  try {
    if (key.extractable || key.algorithm.name !== 'AES-GCM') throw new Error();
    const bytes = await crypto.subtle.decrypt(algorithm(address, value.iv), key, value.data);
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch { throw new Error(invalidCopy); }
}

export async function localCopies(owner: string, signal: AbortSignal) {
  const ids = await access('readonly', signal, store => store.getAllKeys(IDBKeyRange.bound([owner], [owner, []])));
  return new Set(ids.filter(id => Array.isArray(id) && id[2] === -1).map(id => (id as Address)[1]));
}
export async function forgetCopy(owner: string, book: Book, signal: AbortSignal) {
  await access('readwrite', signal, store => store.delete(range(owner, book)));
}

function verify(ok: boolean): asserts ok {
  if (!ok) throw new Error('下载不完整，请重新下载。');
}
export async function download(owner: string, book: Book, read: Read, signal: AbortSignal, progress: (count: number) => void) {
  const version = book.contentVersion;
  const detail = await read<{ book: Book; chapters: BookChapter[] }>('/' + book.id);
  const chapters = detail.chapters;
  verify(version === book.id && detail.book.contentVersion === version && chapters.length === book.chapterCount &&
    chapters.every((c, i) => c.index === i && Number.isInteger(c.paragraphCount) && c.paragraphCount >= 0) &&
    chapters.reduce((sum, c) => sum + c.paragraphCount, 0) === book.paragraphCount);
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const entries: [Address, Sealed][] = [];
  let chapter = 0, offset = 0, count = 0, bytes = 0, page: string[] = [];
  let cursor: BookPosition | null = { chapterIndex: 0, offset: 0 };
  const skipEmpty = () => { while (chapters[chapter]?.paragraphCount === 0) chapter++; };
  skipEmpty();
  while (cursor) {
    const block: BookDownload = await read('/' + book.id + '/download?chapterIndex=' + cursor.chapterIndex + '&offset=' + cursor.offset);
    verify(block.contentVersion === version && block.paragraphs.length > 0 && block.paragraphs.length <= 2000);
    for (const item of block.paragraphs) {
      verify(chapter < chapters.length && item.chapterIndex === chapter && item.offset === offset &&
        typeof item.text === 'string' && item.text.length > 0 && item.text.length <= 65536);
      bytes += encoder.encode(item.text).length;
      verify(bytes <= 32 * 1024 * 1024);
      page.push(item.text);
      offset++; count++;
      if (page.length === pageSize || offset === chapters[chapter].paragraphCount) {
        signal.throwIfAborted();
        const address: Address = [owner, version, chapter, offset - page.length];
        entries.push([address, await seal(key, address, page)]);
        page = [];
      }
      if (offset === chapters[chapter].paragraphCount) { chapter++; offset = 0; skipEmpty(); }
    }
    cursor = block.next;
    verify(cursor === null ? chapter === chapters.length : cursor.chapterIndex === chapter && cursor.offset === offset);
    progress(count);
  }
  verify(count === book.paragraphCount);
  const address = header(owner, book);
  const directory: Header = { key, ...await seal(key, address, chapters) };
  const shelf = await read<{ books: Book[] }>('');
  verify(shelf.books.some(item => item.contentVersion === version));
  await access('readwrite', signal, store => {
    store.delete(range(owner, book));
    for (const [location, data] of entries) store.put(data, location);
    return store.put(directory, address);
  });
}

export async function openCopy(owner: string, book: Book, signal: AbortSignal) {
  const address = header(owner, book);
  const data: Header = await access('readonly', signal, store => store.get(address));
  if (!data) throw new Error(invalidCopy);
  const chapters = await unseal<BookChapter[]>(data.key, address, data);
  return {
    chapters,
    async page(index: number, start: number, request: AbortSignal) {
      if (!chapters[index].paragraphCount) return [];
      const at: Address = [owner, book.contentVersion, index, start];
      const sealed = await access('readonly', request, store => store.get(at));
      return unseal<string[]>(data.key, at, sealed);
    }
  };
}
