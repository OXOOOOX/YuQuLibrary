function actionArt(glyph: string, primary: boolean): Resource {
  switch (glyph) {
    case 'account': return primary ? $r('app.media.yuqu_tool_account_primary') : $r('app.media.yuqu_tool_account');
    case 'add': return primary ? $r('app.media.yuqu_tool_add_primary') : $r('app.media.yuqu_tool_add');
    case 'all': return $r('app.media.yuqu_tool_all');
    case 'back': return $r('app.media.yuqu_tool_back');
    case 'book': return primary ? $r('app.media.yuqu_tool_book_primary') : $r('app.media.yuqu_tool_book');
    case 'chat': return $r('app.media.yuqu_tool_chat');
    case 'check': return primary ? $r('app.media.yuqu_tool_check_primary') : $r('app.media.yuqu_tool_check');
    case 'close': return primary ? $r('app.media.yuqu_tool_close_primary') : $r('app.media.yuqu_tool_close');
    case 'collapse': return $r('app.media.yuqu_tool_collapse');
    case 'collection': return $r('app.media.yuqu_tool_collection');
    case 'connect': return $r('app.media.yuqu_tool_connect');
    case 'contents': return $r('app.media.yuqu_tool_contents');
    case 'context': return $r('app.media.yuqu_tool_context');
    case 'continuous': return primary ? $r('app.media.yuqu_tool_continuous_primary') : $r('app.media.yuqu_tool_continuous');
    case 'delete': return $r('app.media.yuqu_tool_delete');
    case 'device': return primary ? $r('app.media.yuqu_tool_device_primary') : $r('app.media.yuqu_tool_device');
    case 'document': return $r('app.media.yuqu_tool_document');
    case 'download': return primary ? $r('app.media.yuqu_tool_download_primary') : $r('app.media.yuqu_tool_download');
    case 'earlier': return $r('app.media.yuqu_tool_earlier');
    case 'edit': return $r('app.media.yuqu_tool_edit');
    case 'episodes': return $r('app.media.yuqu_tool_episodes');
    case 'excerpt': return $r('app.media.yuqu_tool_excerpt');
    case 'expand': return $r('app.media.yuqu_tool_expand');
    case 'explain': return $r('app.media.yuqu_tool_explain');
    case 'follow': return $r('app.media.yuqu_tool_follow');
    case 'generate': return $r('app.media.yuqu_tool_generate');
    case 'larger': return $r('app.media.yuqu_tool_larger');
    case 'latest': return $r('app.media.yuqu_tool_latest');
    case 'library': return $r('app.media.yuqu_tool_library');
    case 'listen': return $r('app.media.yuqu_tool_listen');
    case 'local': return $r('app.media.yuqu_tool_local');
    case 'locate': return $r('app.media.yuqu_tool_locate');
    case 'login': return primary ? $r('app.media.yuqu_tool_login_primary') : $r('app.media.yuqu_tool_login');
    case 'logout': return $r('app.media.yuqu_tool_logout');
    case 'loop': return $r('app.media.yuqu_tool_loop');
    case 'mail': return primary ? $r('app.media.yuqu_tool_mail_primary') : $r('app.media.yuqu_tool_mail');
    case 'moment': return $r('app.media.yuqu_tool_moment');
    case 'more': return $r('app.media.yuqu_tool_more');
    case 'muted': return $r('app.media.yuqu_tool_muted');
    case 'next': return $r('app.media.yuqu_tool_next');
    case 'pause': return primary ? $r('app.media.yuqu_tool_pause_primary') : $r('app.media.yuqu_tool_pause');
    case 'play': return primary ? $r('app.media.yuqu_tool_play_primary') : $r('app.media.yuqu_tool_play');
    case 'previous': return $r('app.media.yuqu_tool_previous');
    case 'privacy': return $r('app.media.yuqu_tool_privacy');
    case 'pulse': return $r('app.media.yuqu_tool_pulse');
    case 'quote': return $r('app.media.yuqu_tool_quote');
    case 'refresh': return $r('app.media.yuqu_tool_refresh');
    case 'resume': return primary ? $r('app.media.yuqu_tool_resume_primary') : $r('app.media.yuqu_tool_resume');
    case 'retry': return primary ? $r('app.media.yuqu_tool_retry_primary') : $r('app.media.yuqu_tool_retry');
    case 'returning': return $r('app.media.yuqu_tool_returning');
    case 'saved': return $r('app.media.yuqu_tool_saved');
    case 'search': return $r('app.media.yuqu_tool_search');
    case 'send': return primary ? $r('app.media.yuqu_tool_send_primary') : $r('app.media.yuqu_tool_send');
    case 'settings': return $r('app.media.yuqu_tool_settings');
    case 'smaller': return $r('app.media.yuqu_tool_smaller');
    case 'stop': return $r('app.media.yuqu_tool_stop');
    case 'summary': return $r('app.media.yuqu_tool_summary');
    case 'until': return $r('app.media.yuqu_tool_until');
    case 'upload': return primary ? $r('app.media.yuqu_tool_upload_primary') : $r('app.media.yuqu_tool_upload');
    default: return $r('app.media.yuqu_tool_more');
  }
}

// A held pointer must not turn into a click when it is released. Keep the
// latch through synthesized clicks, but reset it for a new physical press.
export class PressGate {
  private held: boolean = false;
  private tail: number = 0;

  down(): void { this.held = false; this.tail = 0; }
  hold(): void { this.held = true; }
  up(): void {
    if (this.held) this.tail = Date.now() + 350;
    this.held = false;
  }
  permits(): boolean { return !this.held && Date.now() >= this.tail; }
}

@Component
export struct ActionIcon {
  @Prop glyph: string = '';
  @Prop controlId: string = '';
  @Prop label: string = '';
  @Prop active: boolean = false;
  @Prop primary: boolean = false;
  @Prop available: boolean = true;
  @Prop wide: boolean = false;
  @Prop hitWidth: number = 44;
  @Prop pending: boolean = false;
  @Prop safeFocus: boolean = false;
  onInvoke: () => void = () => {};
  private gate: PressGate = new PressGate();
  private timer: number = -1;
  @State private hint: boolean = false;

  private dismiss(): void {
    clearTimeout(this.timer);
    this.timer = -1;
    this.hint = false;
  }

  private reveal(): void {
    this.dismiss();
    this.hint = true;
    this.timer = setTimeout(() => { this.dismiss(); }, 2200);
  }

  aboutToDisappear(): void { clearTimeout(this.timer); }

  build() {
    Button({ type: ButtonType.Normal, stateEffect: true }) {
      Stack() {
        if (this.pending) {
          LoadingProgress().width(22).height(22).accessibilityLevel('no')
            .color(this.primary ? $r('app.color.yuqu_on_primary') : $r('app.color.yuqu_accent_ink'))
        } else if (this.glyph === 'rewind' || this.glyph === 'forward') {
          SymbolGlyph(this.glyph === 'rewind' ? $r('sys.symbol.gobackward_15') : $r('sys.symbol.goforward_15'))
            .fontSize(26).fontColor([$r('app.color.yuqu_accent_ink')]).accessibilityLevel('no')
        } else {
          Image(actionArt(this.glyph, this.primary)).width(24).height(24).objectFit(ImageFit.Contain).accessibilityLevel('no')
        }
      }.width(44).height(40).borderRadius(12)
        .backgroundColor(this.primary ? $r('app.color.yuqu_primary') :
          this.active ? $r('app.color.yuqu_accent_soft') : Color.Transparent)
    }
    .width(this.wide ? '100%' : this.hitWidth).height(44).constraintSize({ minWidth: 44 }).padding(0)
    .id(this.controlId).borderRadius(11).backgroundColor(Color.Transparent)
    .accessibilityText(this.label).accessibilitySelected(this.active)
    .focusable(true).defaultFocus(this.safeFocus).enabled(this.available)
    .onHover((inside: boolean) => { if (inside) this.reveal(); else this.dismiss(); })
    .onFocus(() => { this.reveal(); })
    .onBlur(() => { this.dismiss(); })
    .onTouch((event: TouchEvent) => {
      if (event.type === TouchType.Down) this.gate.down();
      if (event.type === TouchType.Up || event.type === TouchType.Cancel) this.gate.up();
    })
    .parallelGesture(LongPressGesture({ repeat: false, duration: 500 }).onAction(() => {
      this.gate.hold();
      this.reveal();
    }))
    .onClick(() => {
      if (!this.available || !this.gate.permits()) return;
      this.dismiss();
      this.onInvoke();
    })
    .bindPopup(this.hint, { message: this.label, placement: Placement.Top, mask: false, autoCancel: false,
      enableArrow: true })
  }
}

@CustomDialog
export struct ActionConfirm {
  controller?: CustomDialogController;
  heading: string = '';
  detail: string = '';
  confirmName: string = '';
  glyph: string = 'delete';
  applyAction: () => void = () => {};
  private decided: boolean = false;

  private finish(confirmed: boolean): void {
    if (this.decided) return;
    this.decided = true;
    this.controller?.close();
    if (confirmed) this.applyAction();
  }

  build() {
    Column({ space: 14 }) {
      Text(this.heading).fontSize(19).fontWeight(FontWeight.Medium).fontColor($r('app.color.yuqu_ink')).width('100%')
      Scroll() {
        Text(this.detail).fontSize(16).fontColor($r('app.color.yuqu_ink')).width('100%').wordBreak(WordBreak.BREAK_WORD)
      }.constraintSize({ maxHeight: '50%' })
      Row({ space: 16 }) {
        ActionIcon({ glyph: 'close', label: '取消', primary: true, safeFocus: true, wide: true,
          onInvoke: () => { this.finish(false); } }).layoutWeight(1)
        ActionIcon({ glyph: this.glyph, label: this.confirmName, wide: true,
          onInvoke: () => { this.finish(true); } }).layoutWeight(1)
      }.width('100%')
    }.padding(20).backgroundColor($r('app.color.yuqu_surface')).borderRadius(18).width('90%')
  }
}

// Preserve the platform's URL handling and link semantics.
@Component
export struct PrivacyLink {
  @State private hint: boolean = false;
  private timer: number = -1;

  private reveal(): void {
    clearTimeout(this.timer);
    this.hint = true;
    this.timer = setTimeout(() => { this.hint = false; }, 2200);
  }

  aboutToDisappear(): void { clearTimeout(this.timer); }

  build() {
    Hyperlink('https://fish.sdspeed.com.cn/privacy') {
      Image($r('app.media.yuqu_tool_privacy')).width(24).height(24).accessibilityLevel('no')
    }.id('privacy-link').width(44).height(44).focusable(true).accessibilityText('隐私说明与数据管理')
      .onHover((inside: boolean) => { if (inside) this.reveal(); else this.hint = false; })
      .onFocus(() => { this.reveal(); }).onBlur(() => { this.hint = false; })
      .priorityGesture(LongPressGesture({ repeat: false, duration: 500 }).onAction(() => { this.reveal(); }))
      .bindPopup(this.hint, { message: '隐私说明与数据管理', placement: Placement.Top, mask: false, autoCancel: false })
  }
}
