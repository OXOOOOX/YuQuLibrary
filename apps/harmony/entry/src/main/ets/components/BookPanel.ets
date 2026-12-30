import { ActionIcon, ActionConfirm } from './ActionIcon';
import { BookContents, BookText } from './BookText';
import { BookInfo, BookPosition } from '../services/BookApi';
import { BookLibrary, BookView, ReadingPage, ShelfRow } from '../services/BookLibrary';
import { validTitle } from '../services/BookFile';

const PANEL_INSET: number = 16;

@Component
export struct BookPanel {
  @State private menuBook: string = '';
  @State private readerMenu: boolean = false;
  private confirmation?: CustomDialogController;

  private confirmAction(heading: string, detail: string, name: string, glyph: string, action: () => void): void {
    this.confirmation?.close();
    this.confirmation = new CustomDialogController({
      builder: ActionConfirm({ heading: heading, detail: detail, confirmName: name, glyph: glyph, applyAction: action }),
      customStyle: true, autoCancel: true
    });
    this.confirmation.open();
  }

  @State private view: BookView = new BookView();
  @State private narrowShelf: boolean = false;
  @State private readerSize: number = 18;
  onNavigate: (section: string) => void = () => {};
  onReadingChange: (active: boolean) => void = () => {};
  private library: BookLibrary = BookLibrary.instance();

  private lastShelfId: string = '';
  private lastShelfTap: number = 0;

  // A second release can land on a freshly mounted retry or read button.
  private acceptShelfTap(id: string): boolean {
    const now: number = Date.now();
    const elapsed: number = now - this.lastShelfTap;
    if (id === this.lastShelfId && elapsed >= 0 && elapsed < 400) return false;
    this.lastShelfId = id;
    this.lastShelfTap = now;
    return true;
  }

  aboutToAppear(): void {
    this.library.attach(this.view, this.getUIContext().getHostContext()?.filesDir ?? '');
  }

  aboutToDisappear(): void {
    this.confirmation?.close();
    this.library.detach(this.view);
  }

  private counts(book: BookInfo): string {
    const volume: string = book.volumeCount ? `${book.volumeCount} 卷 · ` : '';
    return `${book.format.toUpperCase()} · ${volume}${book.chapterCount} 章 · ${book.paragraphCount} 段`;
  }

  private progress(pos: BookPosition | null): string {
    return pos ? `第 ${pos.chapterIndex + 1} 章 · 第 ${pos.offset + 1} 段` : '';
  }

  private remove(id: string): void {
    const owner: BookLibrary = this.library;
    const item: ShelfRow | undefined = this.view.rows.find((row: ShelfRow) => row.book.id === id);
    if (!item?.downloaded || this.view.busy || this.view.screen !== 'shelf') return;
    this.confirmAction('移除本机副本？',
      `只移除《${item.book.title}》在本设备的加密副本，云端书籍和阅读进度仍保留。`,
      '移除本机副本', 'local', () => {
        if (this.view.screen === 'shelf' && this.view.rows.some((row: ShelfRow) => row.book.id === id && row.downloaded)) void owner.removeLocal(id);
      });
  }

  @Builder
  private saveWarning(id: string) {
    Row({ space: 6 }) {
      Text('进度尚未同步').fontSize(13).fontColor($r('app.color.yuqu_danger')).layoutWeight(1)
      ActionIcon({ glyph: 'retry', label: '重试同步' + (this.view.rows.find((row: ShelfRow) => row.book.id === id)?.book.title ?? this.view.title),
        onInvoke: () => { this.library.flush(id); } })
    }.width('100%')
  }

  private preferred(retry: string, rows: ShelfRow[]): string {
    return retry || rows.find((item: ShelfRow) => item.downloaded && !!item.position)?.book.id ||
      rows.find((item: ShelfRow) => item.downloaded)?.book.id || rows[0]?.book.id || '';
  }

  @Builder
  private localMenu(id: string, title: string) {
    Row() {
      ActionIcon({ glyph: 'local', label: '移除本机副本，' + title, available: !this.view.busy,
        onInvoke: () => { this.menuBook = ''; this.remove(id); } })
    }.width('100%').justifyContent(FlexAlign.End)
  }

  @Builder
  private transferRow(row: ShelfRow) {
    Row({ space: 10 }) {
      ActionIcon({ glyph: 'close', label: '取消下载' + row.book.title,
        onInvoke: () => { if (this.view.transfer === row.book.id) this.library.back(); } })
      Column({ space: 6 }) {
        Text(this.view.received === row.book.paragraphCount ? '正在核对加密副本…' :
          `已下载 ${this.view.received} / ${row.book.paragraphCount} 段`)
          .fontSize(13).fontColor($r('app.color.yuqu_muted'))
        Progress({ value: this.view.received, total: Math.max(1, row.book.paragraphCount), type: ProgressType.Linear })
          .width('100%').color($r('app.color.yuqu_accent'))
      }.layoutWeight(1).alignItems(HorizontalAlign.Start)
    }.width('100%').margin({ top: 6 })
  }

  // Stable across sorting, progress updates and changes to the local copy.
  // Select a bundled illustration in memory. No per-book artwork or cache.
  private coverFor(title: string): Resource {
    let value: number = 0;
    for (let i: number = 0; i < title.length; i++) {
      value = (value * 31 + title.charCodeAt(i)) >>> 0;
    }
    switch (value % 5) {
      case 0: return $r('app.media.yuqu_epub');
      case 1: return $r('app.media.yuqu_sail');
      case 2: return $r('app.media.yuqu_moon');
      case 3: return $r('app.media.yuqu_txt');
      default: return $r('app.media.yuqu_beacon');
    }
  }

  @Builder
  private bookRow(row: ShelfRow) {
    Row({ space: this.narrowShelf ? 10 : 14 }) {
      Image(this.coverFor(row.book.title))
        .width(this.narrowShelf ? 42 : 54).height(this.narrowShelf ? 56 : 72)
        .objectFit(ImageFit.Contain).accessibilityLevel('no').margin({ top: 6 })
      Column({ space: 4 }) {
        Row({ space: 4 }) {
          Text(row.book.title).fontSize(19).lineHeight('26fp').fontWeight(FontWeight.Medium)
            .fontColor($r('app.color.yuqu_ink')).layoutWeight(1).wordBreak(WordBreak.BREAK_WORD)
            .lineBreakStrategy(LineBreakStrategy.BALANCED)
          if (row.downloaded) {
            ActionIcon({ glyph: 'more', label: `管理《${row.book.title}》的本机副本`, active: this.menuBook === row.book.id,
              available: !this.view.busy,
              onInvoke: () => { this.menuBook = this.menuBook === row.book.id ? '' : row.book.id; } })
          }
        }.width('100%').constraintSize({ minHeight: 42 })
        if (row.downloaded && this.menuBook === row.book.id) this.localMenu(row.book.id, row.book.title)
        Text(this.counts(row.book)).lineBreakStrategy(LineBreakStrategy.BALANCED)
          .fontSize(13).lineHeight('19fp').fontColor($r('app.color.yuqu_muted'))
        if (row.failed) this.saveWarning(row.book.id)
        if (this.view.transfer === row.book.id) {
          this.transferRow(row)
        } else {
          if (this.view.retry === row.book.id && this.view.error) {
            Text(this.view.error).fontSize(14).fontColor($r('app.color.yuqu_danger')).width('100%')
          }
          Row({ space: 6 }) {
            Column({ space: 3 }) {
              if (row.position) {
                Text(this.progress(row.position)).lineBreakStrategy(LineBreakStrategy.BALANCED)
                  .fontSize(13).fontColor($r('app.color.yuqu_ink'))
              }
              Text(row.downloaded ? '已下载 · 已加密' : '仅在云端').fontSize(12)
                .lineBreakStrategy(LineBreakStrategy.BALANCED)
                .fontColor(row.downloaded ? $r('app.color.yuqu_accent_ink') : $r('app.color.yuqu_muted'))
            }.layoutWeight(1).alignItems(HorizontalAlign.Start)
            if (row.downloaded) {
              ActionIcon({ glyph: row.position ? 'resume' : 'book', label: (this.view.opening === row.book.id ? '打开中…' : row.position ? '继续阅读' : '开始阅读') + row.book.title,
                primary: this.preferred(this.view.retry, this.view.rows) === row.book.id,
                pending: this.view.opening === row.book.id, available: !this.view.busy, hitWidth: 88,
                onInvoke: () => { if (this.acceptShelfTap(row.book.id)) void this.library.read(row.book.id); } })
            } else {
              ActionIcon({ glyph: this.view.retry === row.book.id ? 'retry' : 'download', label: (this.view.retry === row.book.id ? '重试下载' : '下载') + row.book.title,
                primary: this.preferred(this.view.retry, this.view.rows) === row.book.id,
                available: !this.view.busy, hitWidth: 88,
                onInvoke: () => { if (this.acceptShelfTap(row.book.id)) void this.library.download(row.book.id); } })
            }
          }.width('100%').margin({ top: 6 }).enabled(!this.view.busy)
        }
      }.layoutWeight(1).alignItems(HorizontalAlign.Start)
    }.alignItems(VerticalAlign.Top).width('100%').padding({ top: 12, right: PANEL_INSET, bottom: 18 })
  }

  // Keep live action styling on the buttons, outside the row key and by-value builder arguments.
  @Builder
  private shelfList() {
    // Let the native scroll bar occupy the outer gutter. Only the row content is inset.
    List() {
      ForEach(this.view.rows, (row: ShelfRow) => {
        ListItem() { this.bookRow(row) }
      }, (row: ShelfRow) => `${row.book.id}:${row.downloaded}:${row.position?.chapterIndex}:${row.position?.offset}:${row.failed}`)
    }.onDisAppear(() => { this.menuBook = ''; })
      .divider({ strokeWidth: 0.5, color: $r('app.color.yuqu_line'), endMargin: PANEL_INSET }).width('100%').layoutWeight(1)
  }

  @Builder
  private shelf() {
    Row({ space: 6 }) {
      Text(this.view.rows.length ? `个人书架 · ${this.view.rows.length} 本` : '个人书架')
        .fontSize(14).fontColor($r('app.color.yuqu_muted')).layoutWeight(1)
      ActionIcon({ glyph: 'refresh', label: this.view.busy === 'refresh' ? '正在刷新书架' : '刷新书架',
        pending: this.view.busy === 'refresh', available: !this.view.busy,
        controlId: 'books-refresh',
        onInvoke: () => { void this.library.refresh(); } })
    }.width('100%').padding({ right: PANEL_INSET })
    if (!this.view.rows.length && !this.view.busy && !this.view.error) {
      Column({ space: 12 }) {
        Image($r('app.media.yuqu_epub')).width(66).height(88).objectFit(ImageFit.Contain).accessibilityLevel('no')
        Text('书架还是空的').fontSize(20).fontWeight(FontWeight.Medium).fontColor($r('app.color.yuqu_ink'))
        Text('选择 TXT 或 EPUB，核对目录后导入。').fontSize(14).fontColor($r('app.color.yuqu_muted'))
          .textAlign(TextAlign.Center)
      }.layoutWeight(1).width('100%').padding({ right: PANEL_INSET }).justifyContent(FlexAlign.Center)
    } else {
      this.shelfList()
    }
    Row() {
      Row({ space: 12 }) {
        Text(this.narrowShelf ? '个人云端保存\n下载后在本机加密' : '个人云端保存，下载后在本机加密')
          .lineBreakStrategy(LineBreakStrategy.BALANCED)
          .fontSize(13).lineHeight('20fp').layoutWeight(1).fontColor($r('app.color.yuqu_muted'))
        ActionIcon({ glyph: 'add', label: '导入 TXT 或 EPUB 书籍',
          primary: !this.view.rows.length, available: !this.view.busy, hitWidth: 88,
          controlId: 'books-pick',
          onInvoke: () => { void this.library.choose(); } })
      }.width('100%').padding({ top: 10, bottom: 6 })
        .border({ width: { top: 0.5 }, color: $r('app.color.yuqu_line') })
    }.width('100%').padding({ right: PANEL_INSET })
  }

  @Builder
  private importForm() {
    Scroll() {
      Column({ space: 14 }) {
        Text('导入 ' + this.view.format.toUpperCase()).fontSize(22).fontWeight(FontWeight.Bold)
          .fontColor($r('app.color.yuqu_ink'))
        TextInput({ text: this.view.title, placeholder: '填写书名' }).id('books-title')
          .fontColor($r('app.color.yuqu_ink')).backgroundColor($r('app.color.yuqu_surface'))
          .borderRadius(10).accessibilityText('书名').enabled(!this.view.busy)
          .onChange((value: string) => { this.view.title = value; })
        Text('书名 1 至 120 个字符。支持 12 MiB 以内的 UTF-8 文本或未加密的 EPUB。')
          .fontSize(14).fontColor($r('app.color.yuqu_muted'))
        Text('预览会将所选文件和书名发送到鱼趣。核对目录并确认后，才会存入你的个人云端书架。')
          .fontSize(15).lineHeight('24fp').fontColor($r('app.color.yuqu_ink'))
        ActionIcon({ glyph: 'upload', label: this.view.busy ? '正在预览…' : '上传并预览',
          primary: true, pending: !!this.view.busy, available: !this.view.busy && validTitle(this.view.title),
          wide: true,
          controlId: 'books-preview',
          onInvoke: () => { void this.library.upload(false); } })
        ActionIcon({ glyph: 'close', label: '取消', wide: true,
          onInvoke: () => { this.library.back(); } })
      }.padding({ top: 14, bottom: 16 }).width('100%').alignItems(HorizontalAlign.Start)
    }.width('100%').layoutWeight(1).align(Alignment.TopStart)
  }

  @Builder
  private preview() {
    Text(this.view.title).width('100%').fontSize(18).fontWeight(FontWeight.Bold)
      .maxLines(2).textOverflow({ overflow: TextOverflow.Ellipsis }).fontColor($r('app.color.yuqu_ink'))
    if (this.view.preview) {
      Text(this.counts(this.view.preview)).width('100%').fontSize(13).fontColor($r('app.color.yuqu_muted'))
    }
    BookContents({ chapters: this.view.chapters }).layoutWeight(1)
    Text('确认时会重新上传相同文件。重复导入保留原书名和进度。').fontSize(13).fontColor($r('app.color.yuqu_muted'))
    Row({ space: 6 }) {
      ActionIcon({ glyph: 'close', label: '取消', wide: true,
        onInvoke: () => { this.library.back(); } }).layoutWeight(1)
      ActionIcon({ glyph: 'edit', label: '改书名', wide: true,
        onInvoke: () => { this.library.edit(); } }).layoutWeight(1)
      ActionIcon({ glyph: 'check', label: this.view.busy ? '导入中…' : '确认导入',
        primary: true, pending: !!this.view.busy, wide: true,
        controlId: 'books-confirm',
        onInvoke: () => { void this.library.upload(true); } }).layoutWeight(1.5)
    }.width('100%').enabled(!this.view.busy)
  }

  @Builder
  private readingMenu() {
    // Keep the dismiss target in flow. A floating sheet close button overlaps
    // the final destination on narrow screens. Blank space only dismisses.
    Stack({ alignContent: Alignment.Top }) {
      Column() {}.width('100%').height('100%').accessibilityLevel('no')
        .onClick(() => { this.readerMenu = false; })
      Row({ space: 8 }) {
        ActionIcon({ glyph: 'listen', label: '收听', wide: true, controlId: 'books-menu-listen',
          onInvoke: () => { this.readerMenu = false; this.onNavigate('listen'); } }).layoutWeight(1)
        ActionIcon({ glyph: 'chat', label: '文稿对话', wide: true, controlId: 'books-menu-chat',
          onInvoke: () => { this.readerMenu = false; this.onNavigate('chat'); } }).layoutWeight(1)
        ActionIcon({ glyph: 'episodes', label: '节目', wide: true, controlId: 'books-menu-episodes',
          onInvoke: () => { this.readerMenu = false; this.onNavigate('library'); } }).layoutWeight(1)
        ActionIcon({ glyph: 'saved', label: '收藏', wide: true, controlId: 'books-menu-saved',
          onInvoke: () => { this.readerMenu = false; this.onNavigate('saved'); } }).layoutWeight(1)
        ActionIcon({ glyph: 'close', label: '关闭更多', wide: true, controlId: 'books-menu-close',
          onInvoke: () => { this.readerMenu = false; } }).layoutWeight(1)
      }.width('100%').padding({ left: 12, right: 12, top: 16 })
    }.width('100%').height('100%')
  }

  @Builder
  private reading() {
    Row({ space: 8 }) {
      ActionIcon({ glyph: 'back', label: '返回书架',
        controlId: 'books-shelf',
        onInvoke: () => { this.view.screen = 'reader'; this.library.back(); } })
      Column({ space: 2 }) {
        Text(this.view.title).fontSize(16).fontWeight(FontWeight.Medium).fontColor($r('app.color.yuqu_ink'))
          .width('100%').maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(this.view.chapters[this.view.position.chapterIndex]?.title ?? '').fontSize(13)
          .fontColor($r('app.color.yuqu_muted')).width('100%').maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
      }.layoutWeight(1).alignItems(HorizontalAlign.Start)
      Text(`${this.view.position.chapterIndex + 1} / ${this.view.chapters.length}`)
        .fontSize(13).fontColor($r('app.color.yuqu_muted'))
        .accessibilityText(`第 ${this.view.position.chapterIndex + 1} 章，共 ${this.view.chapters.length} 章`)
      ActionIcon({ glyph: 'more', label: '更多，收听、文稿对话、节目和收藏', active: this.readerMenu,
        controlId: 'books-navigate',
        onInvoke: () => { this.readerMenu = true; } })
        .bindSheet($$this.readerMenu, this.readingMenu(), { height: 128, dragBar: true, showClose: false,
          backgroundColor: $r('app.color.yuqu_surface') })
    }.width('100%')
    if (this.view.saveFailed) this.saveWarning('')
    Stack() {
      ForEach(this.view.pages, (page: ReadingPage) => {
        BookText({ page: page, library: this.library, readerSize: this.readerSize })
          .visibility(this.view.screen === 'reader' ? Visibility.Visible : Visibility.Hidden)
      }, (page: ReadingPage) => String(page.revision))
      if (this.view.screen === 'contents') {
        BookContents({ chapters: this.view.chapters, current: this.view.position.chapterIndex,
          select: (chapter: number) => { this.library.jump(chapter); } })
      }
    }.layoutWeight(1).width('100%')
      .onAppear(() => { this.onReadingChange(true); })
      .onDisAppear(() => { this.onReadingChange(false); })
    if (this.view.screen === 'reader') {
      Row({ space: 4 }) {
        ActionIcon({ glyph: 'previous', label: '上一章', available: this.view.position.chapterIndex > 0, wide: true,
          controlId: 'books-previous',
          onInvoke: () => { this.library.jump(this.view.position.chapterIndex - 1); } }).layoutWeight(1)
        ActionIcon({ glyph: 'smaller', label: '缩小字号', available: this.readerSize > 14, wide: true,
          controlId: 'books-smaller',
          onInvoke: () => { this.readerSize -= 2; } }).layoutWeight(1)
        ActionIcon({ glyph: 'contents', label: '目录', wide: true,
          controlId: 'books-contents',
          onInvoke: () => { this.view.screen = 'contents'; } }).layoutWeight(1)
        ActionIcon({ glyph: 'larger', label: '放大字号', available: this.readerSize < 32, wide: true,
          controlId: 'books-larger',
          onInvoke: () => { this.readerSize += 2; } }).layoutWeight(1)
        ActionIcon({ glyph: 'next', label: '下一章',
          available: this.view.position.chapterIndex + 1 < this.view.chapters.length, wide: true,
          controlId: 'books-next',
          onInvoke: () => { this.library.jump(this.view.position.chapterIndex + 1); } }).layoutWeight(1)
      }.width('100%').padding({ top: 4 })
        .border({ width: { top: 0.5 }, color: $r('app.color.yuqu_line') })
    } else {
      ActionIcon({ glyph: 'book', label: '返回正文',
        primary: false, wide: true,
        controlId: 'books-return-reader',
        onInvoke: () => { this.view.screen = 'reader'; } })
    }
  }

  build() {
    Column({ space: 6 }) {
      if (this.view.error && !this.view.retry) {
        Text(this.view.error).fontSize(14).fontColor($r('app.color.yuqu_danger')).width('100%')
          .padding({ right: this.view.screen === 'shelf' ? PANEL_INSET : 0 })
      }
      if (this.view.notice) {
        Text(this.view.notice).fontSize(14).fontColor($r('app.color.yuqu_accent_ink')).width('100%')
          .padding({ right: this.view.screen === 'shelf' ? PANEL_INSET : 0 })
      }
      if (this.view.screen === 'shelf') {
        this.shelf()
      } else if (this.view.screen === 'import') {
        this.importForm()
      } else if (this.view.screen === 'preview') {
        this.preview()
      } else {
        this.reading()
      }
    }.width('100%').height('100%')
      .padding({ left: PANEL_INSET, right: this.view.screen === 'shelf' ? 0 : PANEL_INSET, top: 4, bottom: 6 })
      .onAreaChange((_oldArea: Area, area: Area) => { this.narrowShelf = Number(area.width) < 360; })
  }
}
