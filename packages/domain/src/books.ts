import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import type { AccountSession, Book, BookChapter, BookDownload, BookFormat, BookInfo, BookPage, BookPreview } from '@yuqu/contracts';
import { requireSession } from './auth.ts';
import { transaction } from './database.ts';
import { AppError } from './errors.ts';
import { invalid, integer, object, uuid } from './validation.ts';
import { MAX_FILE, parseText, tooLarge, type Manuscript } from './book-text.ts';
import { bookKeys, type BookKeys } from './book-keys.ts';
import { parseEpub } from './book-epub.ts';

export { MAX_FILE, tooLarge };
export const badFormat = () => new AppError(415, 'BOOK_FORMAT', '请选择 TXT 或 EPUB 文件。');
const missing = () => new AppError(404, 'BOOK_NOT_FOUND', '书籍不存在或已被移除。');
function owned<T>(pool: Pool, profile: AccountSession, work: (db: PoolClient, user: string, keys: BookKeys) => Promise<T>) {
  return transaction(pool, async db => {
    await requireSession(db, profile);
    return work(db, profile.user.id, bookKeys(profile.user.id));
  });
}
const asBook = (keys: BookKeys, row: QueryResultRow): Book => ({
  id: row.id, contentVersion: row.id, title: keys.open(row.id, 'title', row.title), format: row.format, volumeCount: row.volume_count,
  chapterCount: row.chapter_count, paragraphCount: row.paragraph_count, createdAt: row.created_at.toISOString(),
  progress: row.read_at ? { chapterIndex: row.chapter_index, offset: row.paragraph_offset, updatedAt: row.read_at.toISOString() } : null
});
function asChapter(keys: BookKeys, row: QueryResultRow): BookChapter {
  const value = keys.open(row.book_id, 'chapter/' + row.chapter_index, row.title);
  // V1 titles never contain NUL. Keep existing encrypted books readable as-is.
  const label = value.startsWith('\0') ? JSON.parse(value.slice(1)) : { title: value };
  return { ...label, index: row.chapter_index, paragraphCount: row.paragraph_count,
    volume: row.volume === null ? null : keys.open(row.book_id, 'volume/' + row.chapter_index, row.volume) };
}

interface Upload { title: string; format: BookFormat; bytes: Buffer }
function identity(profile: AccountSession, upload: Upload, secret: string) {
  if (upload.bytes.length > MAX_FILE) throw tooLarge();
  const title = upload.title.trim();
  if (!title || title.length > 120 || /[\x00-\x1f\x7f\ufffd]/u.test(title)) throw invalid('请填写 1 至 120 个字符的单行书名。');
  const hash = createHash('sha256').update(upload.bytes).digest('hex');
  const sign = (until: number) => createHmac('sha256', secret)
    .update(JSON.stringify(['book-preview-v1', profile.user.id, title, upload.format, hash, until])).digest('base64url');
  return { title, hash, sign };
}
const parse = ({ format, bytes }: Upload) => format === 'epub' ? parseEpub(bytes) : parseText(bytes);
const info = (title: string, format: BookFormat, data: Manuscript): BookInfo => ({
  title, format, volumeCount: data.volumeCount, chapterCount: data.chapters.length, paragraphCount: data.paragraphCount
});

export async function previewBook(profile: AccountSession, upload: Upload, secret: string): Promise<BookPreview> {
  bookKeys(profile.user.id);
  const { title, sign } = identity(profile, upload, secret);
  const data = await parse(upload);
  const until = Date.now() + 900000;
  return { ...info(title, upload.format, data), chapters: data.chapters, previewToken: until + '.' + sign(until) };
}

export async function importBook(pool: Pool, profile: AccountSession, upload: Upload, secret: string, token: string) {
  const { title, hash, sign } = identity(profile, upload, secret);
  const parts = /^(\d{13})\.([a-zA-Z0-9_-]{43})$/u.exec(token);
  if (!parts || Number(parts[1]) <= Date.now() || !timingSafeEqual(Buffer.from(parts[2]), Buffer.from(sign(Number(parts[1]))))) {
    throw new AppError(409, 'PREVIEW_EXPIRED', '预览已过期或内容发生变化，请重新预览。');
  }
  const data = await parse(upload);
  return owned(pool, profile, async (db, user, keys) => {
    await db.query('SELECT id FROM yuqu.users WHERE id=$1 FOR NO KEY UPDATE', [user]);
    const hashes = keys.hashes(hash);
    const { rows } = await db.query('SELECT * FROM yuqu.books WHERE user_id=$1', [user]);
    // Do not silently create duplicates when the operator has lost an older key.
    for (const row of rows) {
      const book = asBook(keys, row);
      if (hashes.includes(row.source_hash)) return { book, duplicate: true };
    }
    if (rows.length >= 50) throw new AppError(429, 'BOOK_LIMIT', '最多可保留 50 本书，请移除旧书后重试。');
    const id = randomUUID();
    const created = await db.query(`INSERT INTO yuqu.books
      (id,user_id,source_hash,title,format,volume_count,chapter_count,paragraph_count)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [id, user, hashes[0], keys.seal(id, 'title', title), upload.format, data.volumeCount, data.chapters.length, data.paragraphCount]);
    await db.query(`INSERT INTO yuqu.book_chapters SELECT $1, c."index", c.title, c.volume, c."paragraphCount"
      FROM json_to_recordset($2::json) AS c("index" int,title text,volume text,"paragraphCount" int)`,
      [id, JSON.stringify(data.chapters.map(c => ({ ...c, title: keys.seal(id, 'chapter/' + c.index, '\0' + JSON.stringify({ title: c.title, path: c.path })),
        volume: c.volume === null ? null : keys.seal(id, 'volume/' + c.index, c.volume) })))]);
    // Bound parameters and SQL work for both many short chapters and one very long chapter.
    let batch: [number, number, string][] = [], chars = 0;
    async function flush() {
      await db.query(`INSERT INTO yuqu.book_paragraphs SELECT $1, (p->>0)::int, (p->>1)::int, p->>2
        FROM json_array_elements($2::json) AS p`, [id, JSON.stringify(batch)]);
      batch = []; chars = 0;
    }
    for (const [index, body] of data.bodies.entries()) {
      for (const [offset, text] of body.entries()) {
        batch.push([index, offset, keys.seal(id, 'paragraph/' + index + '/' + offset, text)]);
        chars += text.length;
        if (batch.length >= 2000 || chars >= 256000) await flush();
      }
    }
    if (batch.length) await flush();
    return { book: asBook(keys, created.rows[0]), duplicate: false };
  });
}

export function listBooks(pool: Pool, profile: AccountSession) {
  return owned(pool, profile, async (db, user, keys) => ({
    books: (await db.query('SELECT * FROM yuqu.books WHERE user_id=$1 ORDER BY created_at DESC', [user])).rows.map(row => asBook(keys, row))
  }));
}
export function bookDetails(pool: Pool, profile: AccountSession, id: string) {
  return owned(pool, profile, async (db, user, keys) => {
    const book = (await db.query('SELECT * FROM yuqu.books WHERE user_id=$1 AND id=$2 FOR SHARE', [user, uuid(id)])).rows[0];
    if (!book) throw missing();
    const { rows } = await db.query('SELECT * FROM yuqu.book_chapters WHERE book_id=$1 ORDER BY chapter_index', [id]);
    return { book: asBook(keys, book), chapters: rows.map(row => asChapter(keys, row)) };
  });
}
async function position(db: PoolClient, user: string, keys: BookKeys, id: string, index: number, offset: number) {
  const result = await db.query(`SELECT c.* FROM yuqu.books b LEFT JOIN yuqu.book_chapters c
    ON c.book_id=b.id AND c.chapter_index=$3 WHERE b.user_id=$1 AND b.id=$2 FOR KEY SHARE OF b`, [user, uuid(id), integer(index)]);
  if (!result.rowCount) throw missing();
  if (result.rows[0].chapter_index === null) throw invalid('章节位置无效。');
  const chapter = asChapter(keys, result.rows[0]);
  if (integer(offset) >= Math.max(1, chapter.paragraphCount)) throw invalid('章节或段落位置无效。');
  return chapter;
}
export function bookPage(pool: Pool, profile: AccountSession, id: string, index: number, offset: number, limit: number): Promise<BookPage> {
  return owned(pool, profile, async (db, user, keys) => {
    const chapter = await position(db, user, keys, id, index, offset);
    const { rows } = await db.query(`SELECT body,paragraph_offset FROM (
      SELECT body,paragraph_offset,sum(octet_length(body)) OVER (ORDER BY paragraph_offset) AS bytes
      FROM (SELECT body,paragraph_offset FROM yuqu.book_paragraphs
        WHERE book_id=$1 AND chapter_index=$2 AND paragraph_offset >= $3 ORDER BY paragraph_offset LIMIT $4) page
      ) bounded WHERE bytes <= 360448 ORDER BY paragraph_offset`, [id, index, offset, integer(limit, 1, 100)]);
    const next = offset + rows.length;
    return { chapter, offset, paragraphs: rows.map(row => keys.open(uuid(id), 'paragraph/' + index + '/' + row.paragraph_offset, row.body)), nextOffset: next < chapter.paragraphCount ? next : null };
  });
}
export function bookProgress(pool: Pool, profile: AccountSession, id: string, input: unknown) {
  const body = object(input), index = integer(body.chapterIndex), offset = integer(body.offset);
  return owned(pool, profile, async (db, user, keys) => {
    await position(db, user, keys, id, index, offset);
    const { rows } = await db.query(`UPDATE yuqu.books SET chapter_index=$3,paragraph_offset=$4,read_at=clock_timestamp()
      WHERE user_id=$1 AND id=$2 RETURNING *`, [user, id, index, offset]);
    return { progress: asBook(keys, rows[0]).progress };
  });
}
export function removeBook(pool: Pool, profile: AccountSession, id: string) {
  return owned(pool, profile, async (db, user, keys) => {
    const prior = await db.query('SELECT * FROM yuqu.books WHERE user_id=$1 AND id=$2 FOR UPDATE', [user, uuid(id)]);
    if (!prior.rowCount) throw missing();
    asBook(keys, prior.rows[0]);
    if (!(await db.query('DELETE FROM yuqu.books WHERE user_id=$1 AND id=$2', [user, uuid(id)])).rowCount) throw missing();
    return { removed: true };
  });
}

// One extra position identifies the next cursor, including across empty chapters.
export function downloadBook(pool: Pool, profile: AccountSession, id: string, index: number, offset: number): Promise<BookDownload> {
  return owned(pool, profile, async (db, user, keys) => {
    await position(db, user, keys, id, index, offset);
    const { rows } = await db.query(`WITH page AS (
      SELECT chapter_index,paragraph_offset,body FROM yuqu.book_paragraphs
      WHERE book_id=$1 AND (chapter_index,paragraph_offset) >= ($2,$3)
      ORDER BY chapter_index,paragraph_offset LIMIT 2001
    ) SELECT chapter_index,paragraph_offset,
      CASE WHEN sum(octet_length(body)) OVER (ORDER BY chapter_index,paragraph_offset)
        - octet_length(body) < 1048576 THEN body END AS body
      FROM page ORDER BY chapter_index,paragraph_offset`, [id, index, offset]);
    const result: BookDownload = { contentVersion: uuid(id), paragraphs: [], next: null };
    let size = 0;
    for (const row of rows) {
      const cursor = { chapterIndex: row.chapter_index, offset: row.paragraph_offset };
      if (row.body === null || result.paragraphs.length === 2000) { result.next = cursor; break; }
      const text = keys.open(result.contentVersion, 'paragraph/' + cursor.chapterIndex + '/' + cursor.offset, row.body);
      const item = { ...cursor, text };
      size += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (size > 2000000) { result.next = cursor; break; }
      result.paragraphs.push(item);
    }
    return result;
  });
}
