import { BookChapter, BookNode } from './BookApi';

export interface FlowRow { chapter: BookChapter; offset: number; heading: boolean; }

// Only O(chapters) row metadata, independent of the number of paragraphs.
// Chapter headings occupy real scroll space, including consecutive empty ones.
export class BookFlow {
  count: number = 0;
  private starts: number[] = [];
  private chapters: BookChapter[];

  constructor(chapters: BookChapter[]) {
    this.chapters = chapters;
    chapters.forEach((c: BookChapter) => {
      this.starts.push(this.count);
      this.count += 1 + c.paragraphCount;
    });
  }

  index(chapter: number, offset: number): number {
    return this.starts[chapter] + (offset === 0 ? 0 : 1 + offset);
  }

  row(index: number): FlowRow {
    let low: number = 0;
    let high: number = this.chapters.length;
    while (low + 1 < high) {
      const mid: number = Math.floor((low + high) / 2);
      if (this.starts[mid] <= index) low = mid;
      else high = mid;
    }
    const delta: number = index - this.starts[low];
    return { chapter: this.chapters[low], offset: Math.max(0, delta - 1), heading: delta === 0 };
  }
}

export interface OutlineRow {
  key: string;
  title: string;
  target: number;
  depth: number;
  parent: boolean;
  current: boolean;
  containsCurrent: boolean;
  empty: boolean;
}

export class BookOutline {
  private all: OutlineRow[] = [];
  private closed: Set<string> = new Set();
  private current: number;

  constructor(chapters: BookChapter[], current: number) {
    this.current = current;
    const byKey: Map<string, OutlineRow> = new Map();
    let volume: number = 0;
    chapters.forEach((c: BookChapter, i: number) => {
      if (!i || chapters[i - 1].volume !== c.volume) volume = i;
      const path: BookNode[] = [];
      if (c.path && c.path.length) {
        for (const node of c.path) path.push(node);
      } else {
        if (c.volume) path.push({ id: 'volume-' + volume, title: c.volume, kind: 'volume', index: volume });
        path.push({ id: 'chapter-' + i, title: c.title, kind: 'chapter', index: i });
      }
      path.forEach((node: BookNode, depth: number) => {
        const key: string = (c.path?.length ? 'node-' : 'legacy-') + node.id;
        const leaf: boolean = depth === path.length - 1;
        let row: OutlineRow | undefined = byKey.get(key);
        if (!row) {
          row = { key: key, title: node.title, depth: depth, target: node.index,
            parent: false, current: false, containsCurrent: false, empty: false };
          byKey.set(key, row);
          this.all.push(row);
        }
        if (!leaf) row.parent = true;
        if (i === this.current) {
          row.containsCurrent = true;
          if (leaf) row.current = true;
        }
        if (leaf && c.paragraphCount === 0) row.empty = true;
      });
    });
  }

  toggle(key: string): void {
    if (this.closed.has(key)) this.closed.delete(key);
    else this.closed.add(key);
  }

  expand(): void { this.closed.clear(); }
  collapsed(key: string): boolean { return this.closed.has(key); }

  visible(): OutlineRow[] {
    const rows: OutlineRow[] = [];
    let hiddenBelow: number = -1;
    for (const row of this.all) {
      if (hiddenBelow >= 0 && row.depth > hiddenBelow) continue;
      rows.push(row);
      hiddenBelow = this.closed.has(row.key) ? row.depth : -1;
    }
    return rows;
  }
}

export function textPieces(text: string): string[] {
  const pieces: string[] = [];
  let start: number = 0;
  while (start < text.length) {
    let end: number = Math.min(start + 1024, text.length);
    const last: number = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}
