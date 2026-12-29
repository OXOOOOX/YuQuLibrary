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
