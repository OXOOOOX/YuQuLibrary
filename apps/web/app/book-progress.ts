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

// Keep the latest intentional position until its own write succeeds. A failed
// write is retried only on request or superseded by a new reading action.
export class ProgressWrites {
  private latest?: BookPosition;
  private scheduled?: BookPosition;
  private failed?: BookPosition;
  private queue = Promise.resolve();

  constructor(interrupted?: BookPosition) {
    // A recovered coordinate is still unconfirmed. Only explicit retry may send it.
    this.latest = this.failed = interrupted;
  }

  move(at: BookPosition) { this.latest = at; }
  get unsaved() { return !!this.latest; }
  get needsRetry() { return !!this.latest && this.latest === this.failed && !this.scheduled; }

  flush(write: (at: BookPosition) => Promise<void>, showError: (error: boolean) => void, retry = false) {
    const next = this.latest;
    if (!next || next === this.scheduled || (next === this.failed && !retry)) return this.queue;
    this.scheduled = next;
    this.queue = this.queue.then(async () => {
      try {
        if (next !== this.latest) return;
        await write(next);
        if (next === this.latest) {
          this.latest = this.failed = undefined;
          showError(false);
        }
      } catch {
        this.failed = next;
        showError(true);
      } finally {
        if (next === this.scheduled) this.scheduled = undefined;
      }
    });
    return this.queue;
  }
}
