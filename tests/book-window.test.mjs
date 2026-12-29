import assert from 'node:assert/strict';
import test from 'node:test';
import { readingSlots, readingWindow } from '../apps/web/app/book-window.ts';
import { parseText } from '../packages/domain/src/book-text.ts';
import { longText } from './helpers/books.mjs';

const headings = count => parseText(Buffer.from(
  Array.from({ length: count }, (_, i) => '## 章节' + i).join('\n') + '\n尾段'
));

test('a short book with fourteen empty headings includes the final paragraph before the first scroll', () => {
  const slots = readingSlots(headings(15).chapters);
  for (const height of [780, 960, 1320, 4200, 8000]) {
    for (const font of [16, 18, 24, 28]) {
      const { start, end } = readingWindow(slots, 0, height, font * 1.95);
      assert.equal(start, 0);
      assert.equal(end, 15);
    }
  }
});

test('short and repeated chapters use viewport-sized buffers on both sides, including after resize', () => {
  const slots = readingSlots(Array.from({ length: 3000 }, (_, index) => ({
    title: '同名', index, paragraphCount: index % 3 === 0 ? 1 : 0
  })));
  for (const height of [360, 780, 8000, 1320]) {
    for (const font of [16, 18, 28]) {
      const lines = Math.ceil(height / (font * 1.95));
      for (const center of [0, 10, 800, 1500, 2999, 2997, 1100, 1]) {
        const { start, end } = readingWindow(slots, center, height, font * 1.95);
        assert.ok(start === 0 || center - start >= lines + 1);
        assert.ok(end === slots.length || end - center >= 2 * lines + 2);
        assert.ok(end - start <= 3 * lines + 3);
        assert.equal(slots[center].index, center);
      }
    }
  }
});

test('dense books retain the normal window and a resumed paragraph is always included', () => {
  const slots = readingSlots(parseText(longText().bytes).chapters);
  const center = slots.findIndex(s => s.index === 2 && s.start === 11980);
  assert.ok(center > 0);
  const { start, end } = readingWindow(slots, center, 780, 18 * 1.95);
  assert.equal(end - start, 14);
  assert.equal(slots[center].start + 19, 11999);
  assert.ok(start < center && center < end);
  // One full slot next to the anchor must not mask a train of empty chapters.
  const transition = readingSlots(Array.from({ length: 100 }, (_, index) =>
    ({ index, paragraphCount: index === 1 ? 20 : 0 })));
  assert.ok(readingWindow(transition, 0, 780, 35).end >= 47);
});
