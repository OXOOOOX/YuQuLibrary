import { ActionIcon } from './ActionIcon';
@Component
export struct PrimaryTabs {
  @Prop section: string = 'listen';
  onSelect: (next: string) => void = () => {};

  @Builder
  tabItem(key: string, title: string) {
    ActionIcon({ glyph: key, label: title, active: this.section === key, wide: true, controlId: 'nav-' + key,
      onInvoke: () => { if (this.section !== key) this.onSelect(key); } }).layoutWeight(1)
  }

  build() {
    Row({ space: 6 }) {
      this.tabItem('library', '资料库')
      this.tabItem('listen', '收听')
      this.tabItem('chat', '对话')
    }
    .width('100%')
    .padding({ left: 12, right: 12, top: 4, bottom: 4 })
    .border({ width: { top: 0.5 }, color: $r('app.color.yuqu_line') })
    .backgroundColor($r('app.color.yuqu_surface'))
    .accessibilityRole(AccessibilityRoleType.TAB_BAR)
  }
}
