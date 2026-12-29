import test from 'node:test';
import assert from 'node:assert/strict';
import { parseText } from '../packages/domain/src/book-text.ts';

const txt = text => parseText(Buffer.from(text));
test('explicit part captions travel to the next ## without adding a chapter or dropping a paragraph', () => {
  for (const name of ['上部 新起点', '中部　晴天', '上部　远行', '中部', '下部　风口', '第十二部 归程', '第2部']) {
    const book = txt('# 蓝卷\n## 起步\n石子在发光。\n' + name + '\n\n## 新章\n晨光');
    assert.deepEqual(book.bodies, [['石子在发光。'], [name, '晨光']]);
    assert.equal(book.chapters.length, 2);
  }
});
test('ordinary lines, sentences, separated captions and automatic titles stay in place in marked books', () => {
  const body = ['上部有一道划痕', '下部 还留在原处。', '第一章 重读', '序章', '第九部', '还有一行', '上部，一切照旧。'];
  const book = txt('## 小路\n' + body.join('\n') + '\n## 终点\n下部');
  assert.deepEqual(book.bodies, [body, ['下部']]);
});

test('hierarchy preserves parent text, skips pure groups and disambiguates repeated titles', () => {
  const book = txt('# 甲\n上部　值守\n## 同名\n甲段\n### 节\n#### 小节\n乙段\n### 另一节\n丙段\n## 尾声\n丁段\n# 乙\n## 同名\n戊段');
  assert.deepEqual(book.chapters.map(c => c.path.map(n => n.title)), [
    ['甲', '上部　值守', '同名'], ['甲', '上部　值守', '同名', '节', '小节'],
    ['甲', '上部　值守', '同名', '另一节'], ['甲', '尾声'], ['乙', '同名']
  ]);
  assert.deepEqual(book.bodies, [['上部　值守', '甲段'], ['乙段'], ['丙段'], ['丁段'], ['戊段']]);
  assert.equal(book.chapters[1].path[3].index, 1);
  assert.notEqual(book.chapters[0].path.at(-1).id, book.chapters.at(-1).path.at(-1).id);
});
test('numbered part prefixes group explicit chapters without changing their title or count', () => {
  for (const sep of [' ', '\u00a0', '\u3000']) {
    const title = '第三部' + sep + '新航线和三条失落的河流';
    const { chapters } = txt('## ' + title + '\n河水。\n## 远行\n## 第四部的故事\n## 后记\n完');
    assert.equal(chapters.length, 4);
    assert.equal(chapters[0].title, title);
    assert.deepEqual(chapters.map(c => c.path.find(n => n.kind === 'part')?.title), ['第三部','第三部','第三部',undefined]);
  }
});

import { parseEpub } from '../packages/domain/src/book-epub.ts';
import { epub } from './helpers/books.mjs';
test('UTF-8 BOM, LF, CRLF, preamble, common and empty headings, preserved indentation, plain fallback', () => {
  const book = txt('\ufeff开场\r\n第一卷 蓝色\r\n第一章 门\n  一\n第12章\n序章\n尾声\n末尾');
  assert.deepEqual(book.bodies, [['开场'], ['  一'], [], [], ['末尾']]);
  assert.deepEqual(txt('段首\n段尾').bodies, [['段首','段尾']]);
  assert.deepEqual(txt('# 水\n## 小舟\n一\n# 空卷\n# 云\n## 问\n二').bodies, [['一'],[],['二']]);
  assert.throws(() => parseText(Buffer.from([0xff,0x00])), { code: 'BOOK_INVALID' });
  assert.throws(() => txt('## 空'), { code: 'BOOK_INVALID' });
  assert.throws(() => txt('海'.repeat(65537)), { code: 'BOOK_TOO_LARGE' });
  assert.throws(() => txt('## 空\n'.repeat(3001) + '末尾'), { code: 'BOOK_TOO_LARGE' });
});
for (const version of [2,3]) test('EPUB ' + version + ' follows spine and nested anchored navigation, strips markup', async () => {
  const book = await parseEpub(epub(version));
  assert.deepEqual(book.chapters.map(c => c.path.map(n => n.title)), [['港口'],['港口','潮声'],['沙洲']]);
  assert.deepEqual(book.bodies, [['木门响了。'], ['浪 & 雨'], ['潮水散去。','一盏小灯。']]);
});
test('EPUB rejects invalid ZIP, protected, unsafe, active, external and oversized content', async () => {
  await assert.rejects(parseEpub(Buffer.from('not a book')), { code: 'BOOK_INVALID' });
  for (const extra of [
    { 'META-INF/encryption.xml': '<encryption/>' }, { '../file': 'bad' }, { 'book/script.js': 'bad' },
    { 'book/b.xhtml': '<html><body><script/></body></html>' },
    { 'book/b.xhtml': '<html><body><img src="https://example.test/"/></body></html>' },
    { 'book/b.xhtml': '<!DOCTYPE html [<!ENTITY x "test">]><html><body>&x;</body></html>' },
    { 'book/b.xhtml': '<html><body><img onload="run()"/></body></html>' },
    { 'book/x.css': '@import "https://example.test/";' }, { 'book/a.xhtml': '<html><body>无锚点</body></html>' },
    { 'book/a.xhtml': '<html><p>' }, { mimetype: 'text/plain' }
  ]) await assert.rejects(parseEpub(epub(3, extra)), { code: 'BOOK_INVALID' });
  await assert.rejects(parseEpub(epub(3, { 'book/oversized': Buffer.alloc(32 * 1024 * 1024) })), { code: 'BOOK_TOO_LARGE' });
});

test('large repeated volume names stay below the 16 MiB client directory budget', () => {
  const line = '# ' + '帆'.repeat(512) + '\n';
  const { chapters } = txt(line.repeat(2000) + '归港');
  const bytes = Buffer.byteLength(JSON.stringify({ chapters }));
  assert.equal(chapters.length, 2000);
  assert.ok(bytes > 8 * 1024 * 1024 && bytes + 4096 < 16 * 1024 * 1024);
  assert.throws(() => txt(line.repeat(3000) + '终点'), { code: 'BOOK_TOO_LARGE' });
});
