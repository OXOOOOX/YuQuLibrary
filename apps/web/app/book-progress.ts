import type { BookPosition } from '@yuqu/contracts';

// Rendering updates the visible anchor too. Only a selection or a reader-driven
// scroll may turn a change of anchor into a pending cloud write.
export class ReadingProgress {
  private anchor: BookPosition;
  private top = 0;
  scrolling = false;

  constructor(start: BookPosition = { chapterIndex: 0, offset: 0 }) { this.anchor = start; }

  align(top: number) { this.top = top; }

  observe(at: BookPosition, top: number, source: 'layout' | 'scroll' | 'selection') {
    const previous = this.anchor;
    const moved = source === 'selection' || (source === 'scroll' && this.scrolling && top !== this.top);
    this.anchor = at;
    this.top = top;
    return moved && (previous.chapterIndex !== at.chapterIndex || previous.offset !== at.offset);
  }
}
