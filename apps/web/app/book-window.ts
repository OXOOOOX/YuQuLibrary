import type { BookChapter } from '@yuqu/contracts';
import { pageSize } from './book-copy.ts';

export function readingSlots(chapters: BookChapter[]) {
  return chapters.flatMap(c => Array.from({ length: Math.max(1, Math.ceil(c.paragraphCount / pageSize)) }, (_, page) => {
    const start = page * pageSize;
    // A title-only chapter still occupies a line. A heading that replaces the
    // first paragraph (part caption or EPUB title) also keeps its line.
    return { index: c.index, start, rows: Math.max(1, Math.min(pageSize, c.paragraphCount - start)) };
  }));
}

export function readingWindow(slots: ReturnType<typeof readingSlots>, center: number, height: number, lineHeight: number) {
  // Recenter after two slots. Exclude the current and adjacent slots from the
  // line budget: even a full page might be scrolled to its last paragraph.
  const screen = Math.ceil(height / Math.max(1, lineHeight));
  let start = Math.max(0, center - 1), end = Math.min(slots.length, center + 2);
  let before = 0, after = 0;
  while (start > 0 && (center - start < 5 || before < screen)) before += slots[--start].rows;
  while (end < slots.length && (end - center < 9 || after < 2 * screen)) after += slots[end++].rows;
  return { start, end };
}
