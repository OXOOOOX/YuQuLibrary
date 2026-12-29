import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { requestCode } from './helpers/auth.mjs';
import { epub, longText } from './helpers/books.mjs';
import { verifyCode } from '../packages/domain/src/auth.ts';
import { listLibrary, listImports } from '../packages/domain/src/library.ts';
import { getStorageUsage } from '../packages/domain/src/storage.ts';
import { GET as list, POST as confirm } from '../apps/web/app/api/books/route.ts';
import { POST as preview } from '../apps/web/app/api/books/preview/route.ts';
import { GET as details } from '../apps/web/app/api/books/[id]/route.ts';
import { GET as download } from '../apps/web/app/api/books/[id]/download/route.ts';
import { GET as page } from '../apps/web/app/api/books/[id]/chapters/[index]/route.ts';
import { POST as progress } from '../apps/web/app/api/books/[id]/progress/route.ts';
import { POST as remove } from '../apps/web/app/api/books/[id]/remove/route.ts';

const url = process.env.YUQU_TEST_DATABASE_URL;
const pool = url ? new pg.Pool({ connectionString: url }) : null;
const origin = 'http://127.0.0.1:3000', key = () => randomBytes(32).toString('base64url');
const secret = key(), ring = 'one:' + key();
before(async () => {
  if (!pool) return;
  assert.match(new URL(url).pathname, /_test$/u);
  assert.match((await pool.query('SELECT current_database() AS name')).rows[0].name, /_test$/u);
  await pool.query('DROP SCHEMA IF EXISTS yuqu CASCADE');
  await pool.query('DROP TABLE IF EXISTS public.yuqu_schema_migrations');
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../scripts/migrate.mjs', import.meta.url))],
    { env: { ...process.env, DATABASE_URL: url }, timeout: 15000 });
  Object.assign(process.env, { DATABASE_URL: url, YUQU_ORIGIN: origin, YUQU_AUTH_SECRET: secret, YUQU_BOOK_KEYS: ring });
});
after(async () => { await pool?.end(); await globalThis.yuquPool?.end(); });
async function account(client) {
  let delivered;
  const challenge = await requestCode(pool, secret, { email: randomUUID() + '@example.test' }, async mail => {
    delivered = mail; return 'local';
  });
  return verifyCode(pool, secret, { ...challenge, ...delivered, client, deviceName: client });
}
function upload(bytes, token, format = 'txt', title = '夜间的船') {
  const form = new FormData();
  form.set('title', title); form.set('file', new Blob([bytes]), 'book.' + format);
  if (token) form.set('previewToken', token);
  return form;
}
async function call(route, headers, { body, id, index = 0, query = '', status = 200 } = {}) {
  const json = body && !(body instanceof FormData);
  const request = new Request(origin + '/api/books' + query, { method: body ? 'POST' : 'GET',
    headers: { ...headers, ...(json ? { 'Content-Type': 'application/json' } : {}) },
    body: json ? JSON.stringify(body) : body });
  const response = await route(request, { params: Promise.resolve({ id, index: String(index) }) });
  const value = await response.json();
  assert.equal(response.status, status, value.error?.code);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  if (status !== 200) assert.deepEqual(Object.keys(value), ['error']);
  return value;
}

test('real cookie and bearer isolation, encrypted books, complete long download, progress, failure and removal', { skip: !url }, async () => {
  const a = await account('web'), b = await account('harmony');
  const web = { origin, cookie: 'yuqu_session=' + a.token }, native = { authorization: 'Bearer ' + b.token };
  const { bytes, texts } = longText();
  const audio = async () => [await listLibrary(pool, a), await listImports(pool, a), await getStorageUsage(pool, a),
    (await pool.query('SELECT count(*) AS total FROM yuqu.transcript_jobs')).rows[0]];
  const before = await audio();
  await call(list, {}, { status: 401 });
  await call(list, { ...web, 'X-YuQu-Session': randomUUID() }, { status: 401 });
  await call(preview, { origin }, { body: upload(bytes), status: 401 });
  await call(preview, { cookie: web.cookie }, { body: upload(bytes), status: 403 });
  await call(preview, web, { body: upload(bytes, '', 'pdf'), status: 415 });
  await call(preview, web, { body: upload(Buffer.from([0xff, 0xfe])), status: 422 });
  await call(preview, web, { body: upload(Buffer.alloc(12 * 1024 * 1024 + 1)), status: 413 });
  const pre = await call(preview, web, { body: upload(bytes) });
  assert.deepEqual([pre.volumeCount, pre.chapterCount, pre.paragraphCount], [3, 136, 12266]);
  assert.equal((await call(list, web)).books.length, 0);
  await call(confirm, native, { body: upload(bytes, pre.previewToken), status: 409 });
  await call(confirm, web, { body: upload(bytes, pre.previewToken, 'txt', '更名'), status: 409 });
  await call(confirm, web, { body: upload('改动', pre.previewToken), status: 409 });
  const save = () => call(confirm, web, { body: upload(bytes, pre.previewToken) });
  const saved = await Promise.all([save(), save()]);
  assert.deepEqual(saved.map(s => s.duplicate).sort(), [false, true]);
  const { id } = saved[0].book;
  assert.equal(saved[1].book.id, id);
  const owned = await call(details, web, { id });
  assert.deepEqual(owned.chapters, pre.chapters);
  assert.equal((await call(list, native)).books.length, 0);
  for (const route of [details, page, download, progress, remove]) {
    const body = [progress, remove].includes(route) ? { chapterIndex: 0, offset: 0 } : undefined;
    await call(route, { origin }, { id, body, status: 401 });
    assert.equal((await call(route, native, { id, body, status: 404 })).error.code, 'BOOK_NOT_FOUND');
  }
  const stored = (await pool.query(`SELECT b.title,c.title AS chapter,c.volume,p.body FROM yuqu.books b
    JOIN yuqu.book_chapters c ON c.book_id=b.id JOIN yuqu.book_paragraphs p ON p.book_id=b.id
    WHERE b.id=$1 LIMIT 1`, [id])).rows[0];
  assert.ok(Object.values(stored).every(value => /^one\.[A-Za-z0-9_-]+$/u.test(value)));
  assert.deepEqual((await call(page, web, { id, index: 1 })).paragraphs, []);
  assert.equal((await call(page, web, { id, index: 2, query: '?offset=2&limit=5' })).nextOffset, 7);
  await call(page, web, { id, query: '?limit=101', status: 400 });
  await call(page, web, { id, index: 1, query: '?offset=1', status: 400 });
  await call(progress, web, { id, body: { chapterIndex: 2, offset: 12132 }, status: 400 });
  const paragraphs = [];
  let query = '', calls = 0;
  do {
    const block = await call(download, web, { id, query });
    assert.equal(block.contentVersion, id);
    assert.ok(block.paragraphs.length <= 2000 && Buffer.byteLength(JSON.stringify(block)) < 2 * 1024 * 1024);
    paragraphs.push(...block.paragraphs);
    query = block.next ? '?' + new URLSearchParams(block.next) : '';
    assert.ok(++calls <= 10);
  } while (query);
  assert.deepEqual(paragraphs.map(p => p.text), texts);
  assert.equal(calls, 7);
  for (const [i, p] of paragraphs.entries()) {
    assert.equal(p.chapterIndex, i === 0 ? 0 : i <= 12132 ? 2 : i - 12130);
    assert.equal(p.offset, p.chapterIndex === 2 ? i - 1 : 0);
  }
  const point = { chapterIndex: 2, offset: 11999 };
  await call(progress, web, { id, body: point });
  const { progress: resumed } = (await save()).book;
  assert.equal(resumed.offset, point.offset);
  const restored = await call(page, web, { id, index: resumed.chapterIndex, query: '?offset=' + resumed.offset });
  assert.equal(restored.paragraphs[0], texts[12000]);
  for (const keys of ['', 'one:' + key()]) {
    process.env.YUQU_BOOK_KEYS = keys;
    await call(list, web, { status: 503 });
    await call(remove, web, { id, body: {}, status: 503 });
    assert.deepEqual(await audio(), before);
  }
  process.env.YUQU_BOOK_KEYS = 'two:' + key() + ',' + ring;
  assert.equal((await save()).book.id, id);
  const other = await call(preview, native, { body: upload(epub(), '', 'epub') });
  const own = await call(confirm, native, { body: upload(epub(), other.previewToken, 'epub') });
  assert.equal((await call(download, native, { id: own.book.id })).paragraphs.length, 4);
  await pool.query('UPDATE yuqu.book_paragraphs SET body=$2 WHERE book_id=$1 AND chapter_index=2 AND paragraph_offset=10', [id, stored.chapter]);
  await call(page, web, { id, index: 2, status: 503 });
  await call(remove, web, { id, body: {} });
  await call(details, web, { id, status: 404 });
  assert.equal((await pool.query('SELECT 1 FROM yuqu.book_paragraphs WHERE book_id=$1', [id])).rowCount, 0);
  assert.equal((await call(list, native)).books.length, 1);
  assert.deepEqual(await audio(), before);
});
