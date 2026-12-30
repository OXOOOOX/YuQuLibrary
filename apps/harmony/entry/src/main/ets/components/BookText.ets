import { ActionIcon } from './ActionIcon';
import { BookFlow, FlowRow, BookOutline, OutlineRow, textPieces } from '../services/BookLayout';
import { BookChapter } from '../services/BookApi';
import { BookLibrary, ReadingPage } from '../services/BookLibrary';

// Immutable zero-based rows. LazyForEach materializes only visible text,
// even for a single unmarked 150,000-paragraph chapter.
class BookRows implements IDataSource {
  private size: number;
  constructor(size: number) { this.size = size; }
  totalCount(): number { return this.size; }
  getData(index: number): number { return index; }
  registerDataChangeListener(_listener: DataChangeListener): void {}
  unregisterDataChangeListener(_listener: DataChangeListener): void {}
}

@Component
struct BookLine {
  @Require page: ReadingPage;
  @Require row: FlowRow;
  @Prop readerSize: number = 18;
  @State private pieces: string[] = [];
  @State private failed: boolean = false;
  private epoch: number = 0;

  aboutToAppear(): void { void this.load(); }

  aboutToDisappear(): void {
    this.epoch++;
    this.pieces = [];
  }

  private async load(): Promise<void> {
    const current: number = ++this.epoch;
    this.failed = false;
    try {
      const chapter: number = this.row.chapter.index;
      const text: string = this.page.reader.cached(chapter, this.row.offset) ??
        await this.page.reader.paragraph(chapter, this.row.offset);
      if (this.epoch === current) this.pieces = textPieces(text);
    } catch {
      if (this.epoch === current) this.failed = true;
    }
  }

  build() {
    Column() {
      if (this.failed) {
        Text('无法解密本段，请重试或移除本机副本再下载。').fontColor($r('app.color.yuqu_danger')).fontSize(14)
        ActionIcon({ glyph: 'retry', label: '重试',
          onInvoke: () => { void this.load(); } })
      } else if (!this.pieces.length) {
        Blank().height(this.readerSize * 1.75)
      } else {
        ForEach(this.pieces, (piece: string) => {
          Text(piece).width('100%').fontSize(this.readerSize).lineHeight(`${this.readerSize * 1.75}fp`)
            .fontColor($r('app.color.yuqu_ink')).wordBreak(WordBreak.BREAK_WORD)
        }, (_piece: string, i: number) => String(i))
      }
    }.width('100%').padding({ left: 4, right: 12, bottom: 14 })
  }
}

@Component
export struct BookText {
  @Require page: ReadingPage;
  @Require library: BookLibrary;
  @Prop readerSize: number = 18;
  private readerAnchor: number = 0;
  private readerDelta: number = 0;
  private rows: BookRows = new BookRows(0);
  private flow: BookFlow = new BookFlow([]);

  aboutToAppear(): void {
    this.flow = new BookFlow(this.page.reader.chapters);
    this.rows = new BookRows(this.flow.count);
    this.readerAnchor = this.flow.index(this.page.chapter.index, this.page.start);
    this.page.reader.warm(this.page.chapter.index, this.page.start);
  }

  private trackMotion(delta: number, source: ScrollSource): void {
    const user: boolean = source === ScrollSource.DRAG || source === ScrollSource.FLING ||
      source === ScrollSource.SCROLL_BAR || source === ScrollSource.SCROLL_BAR_FLING ||
      source === ScrollSource.OTHER_USER_INPUT;
    this.readerDelta = user ? delta : 0;
  }

  private trackFirst(first: number): void {
    if (first < 0 || first >= this.flow.count) return;
    const row: FlowRow = this.flow.row(first);
    this.page.reader.warm(row.chapter.index, row.offset);
    // Layout can backfill earlier rows after a jump, resize or async decrypt.
    // Advance only in the direction of user motion. A reverse drag or fling
    // can still move the bookmark back across any number of chapters.
    if ((first - this.readerAnchor) * this.readerDelta <= 0) return;
    this.readerAnchor = first;
    this.library.seen(this.page.revision, row.chapter.index, row.offset);
  }

  private showVolume(chapter: BookChapter): boolean {
    if (!chapter.volume || chapter.volume === chapter.title) return false;
    if (chapter.index === this.page.chapter.index) return true;
    const previous: BookChapter | undefined = this.page.reader.chapters[chapter.index - 1];
    return !previous || previous.volume !== chapter.volume || previous.path?.[0]?.id !== chapter.path?.[0]?.id;
  }

  @Builder
  private item(row: FlowRow) {
    if (row.heading) {
      Column({ space: 5 }) {
        if (this.showVolume(row.chapter)) {
          Text(row.chapter.volume ?? '').fontSize(14).maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis }).fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.yuqu_accent_ink')).width('100%')
        }
        Text(row.chapter.title).fontWeight(FontWeight.Bold).fontSize(this.readerSize + 5)
          .lineHeight(`${(this.readerSize + 5) * 1.4}fp`).wordBreak(WordBreak.BREAK_ALL)
          .fontColor($r('app.color.yuqu_ink')).width('100%')
        if (row.chapter.paragraphCount === 0) {
          Text('本章暂无正文').fontSize(14).fontColor($r('app.color.yuqu_muted')).width('100%')
        }
      }.width('100%').padding({ left: 4, right: 12, top: 22, bottom: 20 })
    } else {
      BookLine({ page: this.page, row: row, readerSize: this.readerSize })
    }
  }

  build() {
    List({ initialIndex: this.readerAnchor }) {
      LazyForEach(this.rows, (index: number) => {
        ListItem() {
          if (index === this.flow.count - 1) {
            // Let even the last paragraph (or empty heading) reach the top.
            // The end marker belongs to that row, never a blank scroll page.
            Column() {
              this.item(this.flow.row(index))
              Text('全书完').fontSize(14).fontColor($r('app.color.yuqu_muted'))
                .textAlign(TextAlign.Center).width('100%').padding(24)
            }.width('100%').constraintSize({ minHeight: '100%' }).justifyContent(FlexAlign.Start)
          } else {
            this.item(this.flow.row(index))
          }
        }
      }, (index: number) => String(index))
    }.width('100%').height('100%').cachedCount(12)
      .onWillScroll((delta: number, _state: ScrollState, source: ScrollSource) => { this.trackMotion(delta, source); })
      .onScrollStop(() => { this.readerDelta = 0; })
      .onScrollIndex((first: number, _last: number, _center: number) => { this.trackFirst(first); })
  }
}

@Component
export struct BookContents {
  chapters: BookChapter[] = [];
  current: number = -1;
  select: (chapter: number) => void = () => {};
  private rows: BookRows = new BookRows(0);
  private bookOutline: BookOutline = new BookOutline([], -1);
  private visibleRows: OutlineRow[] = [];
  private first: number = 0;
  @State private version: number = 0;

  aboutToAppear(): void {
    this.bookOutline = new BookOutline(this.chapters, this.current);
    this.locate('');
  }

  private locate(key: string): void {
    if (!key) this.bookOutline.expand();
    else this.bookOutline.toggle(key);
    this.visibleRows = this.bookOutline.visible();
    this.rows = new BookRows(this.visibleRows.length);
    this.first = Math.max(0, this.visibleRows.findIndex((row: OutlineRow) => key ? row.key === key : row.current) - 1);
    this.version++;
  }

  private marked(row: OutlineRow): boolean {
    return row.current || (row.containsCurrent && this.bookOutline.collapsed(row.key));
  }

  @Builder
  private label(row: OutlineRow) {
    Row({ space: 8 }) {
      Text(row.title).fontSize(row.depth === 0 ? 17 : 15).lineHeight(row.depth === 0 ? '25fp' : '23fp')
        .fontWeight(row.parent || row.current ? FontWeight.Medium : FontWeight.Regular)
        .layoutWeight(1).wordBreak(WordBreak.BREAK_ALL)
        .fontColor(this.marked(row) ? $r('app.color.yuqu_accent_ink') : $r('app.color.yuqu_ink'))
      if (this.marked(row) || row.empty) {
        Text(row.current ? (row.empty ? '在读 · 空章' : '在读') : this.marked(row) ? '在读位置' : '空章')
          .fontSize(12).fontWeight(FontWeight.Medium)
          .fontColor(this.marked(row) ? $r('app.color.yuqu_accent_ink') : $r('app.color.yuqu_muted'))
      }
    }.width('100%').padding({ top: 11, bottom: 11 }).constraintSize({ minHeight: 46 })
  }

  @Builder
  private node(row: OutlineRow) {
    Row() {
      if (row.parent) {
        ActionIcon({ glyph: this.bookOutline.collapsed(row.key) ? 'expand' : 'collapse', label: (this.bookOutline.collapsed(row.key) ? '展开' : '收起') + row.title,
          onInvoke: () => { this.locate(row.key); } })
      }
      if (this.current >= 0) {
        Button({ type: ButtonType.Normal, stateEffect: true }) {
          this.label(row)
        }.layoutWeight(1).padding(0).backgroundColor(Color.Transparent)
          .accessibilitySelected(row.current)
          .accessibilityText(`${row.title}，第 ${row.target + 1} 章${row.empty ? '，空章' : ''}${row.current ? '，在读' : this.marked(row) ? '，含在读章节' : ''}`)
          .onClick(() => { this.select(row.target); })
      } else {
        Column() { this.label(row) }.layoutWeight(1)
      }
    }.width('100%')
      .padding({ left: Math.min(5, row.depth) * 14 + (row.parent ? 0 : row.depth > 0 ? 44 : 10), right: 10 })
      .borderRadius(8)
      .backgroundColor(this.marked(row) ? $r('app.color.yuqu_accent_soft') : Color.Transparent)
  }

  build() {
    Column({ space: 6 }) {
      if (this.current >= 0) {
        Row() {
          Text('目录').fontSize(21).fontWeight(FontWeight.Bold).fontColor($r('app.color.yuqu_ink'))
          Text(`共 ${this.chapters.length} 章`).layoutWeight(1).margin({ left: 10 })
            .fontColor($r('app.color.yuqu_muted')).fontSize(13)
          ActionIcon({ glyph: 'locate', label: '定位在读',
            controlId: 'books-locate',
            onInvoke: () => { this.locate(''); } })
        }.width('100%')
      }
      ForEach([this.version], (_version: number) => {
        List({ initialIndex: this.first, space: 3 }) {
          LazyForEach(this.rows, (i: number) => {
            ListItem() {
              this.node(this.visibleRows[i])
            }
          }, (i: number) => String(i))
        }.width('100%').layoutWeight(1)
      }, (version: number) => String(version))
    }.width('100%').height('100%')
  }
}
