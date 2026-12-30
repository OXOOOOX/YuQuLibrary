import { ActionIcon, ActionConfirm, PrivacyLink } from '../components/ActionIcon';
import { KeyboardAvoidMode } from '@kit.ArkUI';
import { BookPanel } from '../components/BookPanel';
import { BookLibrary } from '../services/BookLibrary';
import { PrimaryTabs } from '../components/PrimaryTabs';
import { TranscriptSentences } from '../components/TranscriptSentences';
import { SearchResult, SearchHighlight, SavedItem } from '../services/KnowledgeTypes';
import { Chapter } from '../services/ChapterTypes';
import { SummaryPart, SummaryResult, SummaryEvidence, SummaryPoint, SummaryTopicOverview, SummaryTopic, SummaryTopicPoint } from '../services/SummaryTypes';
import { PlaybackService, PlaybackViewState } from '../services/PlaybackService';
import { ConnectionProbe, ProbeViewState } from '../services/ConnectionProbe';
import { AccountSync, AccountViewState, LibraryItem, ImportJob, FeedEpisode, TranscriptJob, TranscriptSegment, ChatTurn, ChatCitation } from '../services/AccountSync';
import { DEBUG } from 'BuildProfile';
interface TextPiece { text: string; marked: boolean; }
const PLAYER_BACK_SWIPE_DISTANCE: number = 64; // vp

@Entry
@Component
struct Index {
  @State private menuMedia: string = '';
  private confirmation?: CustomDialogController;

  private confirmAction(heading: string, detail: string, name: string, glyph: string, action: () => void): void {
    this.confirmation?.close();
    this.confirmation = new CustomDialogController({
      builder: ActionConfirm({ heading: heading, detail: detail, confirmName: name, glyph: glyph, applyAction: action }),
      customStyle: true, autoCancel: true
    });
    this.confirmation.open();
  }

  @State private viewState: PlaybackViewState = PlaybackService.getInstance().getSnapshot();
  @State private seekValue: number = 0;
  @State private probeState: ProbeViewState = ConnectionProbe.getInstance().getSnapshot();
  @State private serverUrl: string = AccountSync.getInstance().getSnapshot().baseUrl;
  @State private account: AccountViewState = AccountSync.getInstance().getSnapshot();
  @State private email: string = '';
  @State private code: string = '';
  @State private captchaAnswer: string = '';
  @State private showDiagnostics: boolean = false;
  @State private showLibrary: boolean = false;
  @State private importUrl: string = '';
  @State private locatingSaved: string = '';
  @State private bookReading: boolean = false;
  @State private section: string = 'listen';
  @State private searchText: string = '';
  @State private editingSaved: string = '';
  @State private noteDraft: string = '';
  @State private editingSavedTitle: string = '';
  @State private expandedChatTurn: string = '';
  @State private accountOpen: boolean = false;
  @State private importOpen: boolean = false;
  @State private chatOptionsOpen: boolean = false;
  @State private inputFocused: boolean = false;
  @State private citationSheetOpen: boolean = false;
  @State private citationTurnId: string = '';
  @State private citationFilter: string[] = [];
  @State private showPlayerOptions: boolean = false;
  private pageVisible: boolean = false;
  private chatScroller: Scroller = new Scroller();
  private chatScrollTarget: string = '';
  private chatAtBottom: boolean = true;
  private followComposerResize: boolean = false;
  private dragging: boolean = false;
  private unsubscribe: (() => void) | undefined = undefined;
  private unsubscribeProbe: (() => void) | undefined = undefined;
  private unsubscribeAccount: (() => void) | undefined = undefined;
  private rates: number[] = [1, 1.25, 1.5, 2];
  private readerScroller: Scroller = new Scroller();
  private scrollWindowY: number = 0;
  private scrollWindowHeight: number = 0;
  @State private activeSentenceId: string = '';
  @State private followTranscript: boolean = true;
  @State private draggingSelection: boolean = false;
  @State private sentenceSearchOpen: boolean = false;
  private sentenceAnchor: string = '';
  private sentenceTops: Map<string, number> = new Map<string, number>();
  private lastFollowQuery: number = -1;
  private lastFollowQueryTime: number = 0;
  private alignedSentenceId: string = '';
  private followTimer: number = 0;
  private locatePausedSentence: boolean = false;
  private contextFocusId: string = '';
  private contextFocusTimer: number = 0;
  private searchScrollOffset: number = 0;
  private restoreSearchScroll: boolean = false;
  private chapterScrollOffset: number = 0;
  private chapterTopOffset: number = 0;
  private focusChapterList: boolean = false;
  private restoreChapterScroll: boolean = false;
  @State private chapterInput: string = '';
  private chapterFocusId: string = '';
  private chapterFocusTimer: number = 0;
  private summaryFocusScope: string = '';
  private summaryFocusEpoch: number = 0;
  private summaryFocusTimer: number = 0;

  private readingPlayback(state: AccountViewState): boolean {
    return this.section === 'listen' && state.loggedIn && state.transcriptOpen && !state.chatOpen &&
      state.mediaVersionId.length > 0 && (!state.readingMediaVersionId || state.readingMediaVersionId === state.mediaVersionId) &&
      !state.readingArchived && state.audioAvailable;
  }

  private readingAudioAvailable(): boolean {
    if (this.account.readingMediaVersionId && this.account.readingMediaVersionId !== this.account.mediaVersionId) {
      return !this.account.readingArchived;
    }
    return !this.account.readingArchived && this.account.audioAvailable;
  }

  private toggleTranscriptTool(tool: string): void {
    const account: AccountSync = AccountSync.getInstance();
    const chapters: boolean = tool === 'chapters' && !this.account.chaptersOpen;
    const summaries: boolean = tool === 'summaries' && !this.account.summariesOpen;
    this.sentenceSearchOpen = tool === 'search' && !this.sentenceSearchOpen;
    this.pauseTranscriptFollow();
    this.contextFocusId = ''; this.restoreChapterScroll = false; this.restoreSearchScroll = false;
    if (!this.sentenceSearchOpen && (this.account.searchView || this.account.searchBusy)) account.clearSearch();
    this.chapterFocusId = '';
    this.focusChapterList = chapters;
    if (this.account.chaptersOpen !== chapters) account.setChaptersOpen(chapters);
    if (this.account.summariesOpen !== summaries) account.setSummariesOpen(summaries);
  }

  private canFollowSentence(state: AccountViewState): boolean {
    return this.readingPlayback(state) && this.followTranscript && !this.accountOpen && !this.sentenceSearchOpen &&
      !state.chaptersOpen && !state.summariesOpen && !state.searchView && !this.draggingSelection &&
      state.selectedSegmentIds.length === 0 && (state.playing || this.locatePausedSentence);
  }

  private pauseTranscriptFollow(): void {
    this.followTranscript = false;
    this.locatePausedSentence = false;
    this.alignedSentenceId = '';
    this.lastFollowQuery = -1;
    if (this.followTimer) clearTimeout(this.followTimer);
    this.followTimer = 0;
  }

  private resumeTranscriptFollow(): void {
    this.followTranscript = true;
    this.locatePausedSentence = true;
    this.alignedSentenceId = '';
    this.lastFollowQuery = -1;
    this.updateTranscriptPlayback(this.account);
  }

  private updateTranscriptPlayback(state: AccountViewState): void {
    const current: TranscriptSegment | undefined = this.readingPlayback(state) ?
      state.transcriptSegments.find((s: TranscriptSegment) => s.startMs <= state.positionMs && state.positionMs < s.endMs) : undefined;
    const id: string = current?.id ?? '';
    if (this.activeSentenceId !== id) this.activeSentenceId = id;
    if (!this.canFollowSentence(state)) return;
    if (id) {
      this.lastFollowQuery = -1;
      this.alignPlayingSentence();
      return;
    }
    const job: TranscriptJob | null = state.transcriptJob;
    if (!job || !state.transcriptLoaded || state.transcriptBusy || state.positionMs >= job.completedMs) return;
    // Each transcript page owns five 30-second chunks. Silence inside it has no current sentence.
    const chunk: number = Math.floor(state.positionMs / 30000);
    // A sentence starting on the preceding page can extend into the first chunk on this page.
    const first: TranscriptSegment | undefined = state.transcriptSegments[0];
    const precedingPageMayOwnSentence: boolean = state.transcriptPageCursor >= 0 && chunk === state.transcriptPageCursor + 1 &&
      (!first || state.positionMs < first.startMs);
    if (chunk > state.transcriptPageCursor && chunk <= state.transcriptPageCursor + 5 && !precedingPageMayOwnSentence) return;
    if (this.lastFollowQuery === chunk && (!state.transcriptError || Date.now() - this.lastFollowQueryTime < 10000)) return;
    this.lastFollowQuery = chunk;
    this.lastFollowQueryTime = Date.now();
    void AccountSync.getInstance().refreshTranscript(false, state.positionMs, () =>
      this.canFollowSentence(this.account) && Math.floor(this.account.positionMs / 30000) === chunk);
  }

  private alignPlayingSentence(): void {
    const id: string = this.activeSentenceId;
    if (!id || this.alignedSentenceId === id || this.followTimer || !this.pageVisible ||
      this.scrollWindowHeight <= 0 || !this.sentenceTops.has(id)) return;
    this.followTimer = setTimeout(() => {
      this.followTimer = 0;
      if (!this.pageVisible || !this.canFollowSentence(this.account)) return;
      const currentId: string = this.activeSentenceId;
      const measured: number | undefined = this.sentenceTops.get(currentId);
      if (measured === undefined || !currentId) return;
      const top: number = measured - this.scrollWindowY;
      const relative: number = top - (this.readerScroller.offset()?.yOffset ?? 0);
      if (relative < 8 || relative > this.scrollWindowHeight * 0.68) {
        this.readerScroller.scrollTo({ xOffset: 0, yOffset: Math.max(0, top - this.scrollWindowHeight * 0.24), animation: false });
      }
      this.alignedSentenceId = currentId;
      this.locatePausedSentence = false;
    }, 0);
  }

  private recordSentenceArea(id: string, area: Area): void {
    const top: number = Number(area.globalPosition.y) + (this.readerScroller.offset()?.yOffset ?? 0);
    if (Number.isFinite(top)) this.sentenceTops.set(id, top);
    this.alignSearchContext(id, area);
    if (id === this.activeSentenceId && this.canFollowSentence(this.account)) this.alignPlayingSentence();
  }

  private async playSentence(id: string): Promise<void> {
    this.pauseTranscriptFollow();
    const account: AccountSync = AccountSync.getInstance();
    if (await account.playTranscriptSegment(id) && this.readingPlayback(this.account) &&
      this.account.transcriptSegments.some((s: TranscriptSegment) => s.id === id)) this.resumeTranscriptFollow();
  }

  private selectSentenceRange(anchor: string, end: string): void {
    this.pauseTranscriptFollow();
    this.sentenceAnchor = anchor;
    AccountSync.getInstance().setTranscriptSelectionRange(anchor, end);
  }

  private tapSelectedSentence(id: string): void {
    if (this.account.selectedSegmentIds.length === 1 && this.account.selectedSegmentIds[0] === id) {
      AccountSync.getInstance().clearSelection();
    } else {
      this.selectSentenceRange(this.sentenceAnchor || this.account.selectedSegmentIds[0], id);
    }
  }

  private openChapterContext(chapter: Chapter): void {
    this.clearSummaryFocus();
    this.chapterScrollOffset = this.readerScroller.offset()?.yOffset ?? 0;
    this.contextFocusId = chapter.startSegmentId; this.restoreChapterScroll = false; this.restoreSearchScroll = false;
    void AccountSync.getInstance().showContext(chapter.startMs, '', chapter.id);
  }
  private canLocateChapter(): boolean {
    return this.section === 'listen' && this.account.loggedIn && this.account.audioAvailable && !this.account.readingArchived &&
      !!this.account.mediaVersionId && this.account.mediaVersionId !== 'fixture-pcm-v1' &&
      (!this.account.readingMediaVersionId || this.account.readingMediaVersionId === this.account.mediaVersionId);
  }
  private locateCurrentChapter(): void {
    this.getUIContext().getFocusController().clearFocus();
    const account: AccountSync = AccountSync.getInstance();
    this.pauseTranscriptFollow();
    this.sentenceSearchOpen = false; this.contextFocusId = ''; this.restoreSearchScroll = false;
    this.restoreChapterScroll = false; this.focusChapterList = false; this.chapterFocusId = ''; this.chapterInput = '';
    if (this.account.searchView || this.account.searchBusy) account.clearSearch();
    if (this.account.summariesOpen) account.setSummariesOpen(false);
    if (!this.account.transcriptOpen) account.setTranscriptOpen(true);
    account.locateCurrentChapter();
  }
  private searchSentences(): void {
    if (!this.sentenceSearchOpen || this.account.searchBusy || !this.searchText.trim()) return;
    this.contextFocusId = ''; this.restoreSearchScroll = false;
    this.getUIContext().getFocusController().clearFocus();
    void AccountSync.getInstance().searchTranscript(this.searchText);
  }

  private closeSearch(): void {
    this.sentenceSearchOpen = false; this.contextFocusId = ''; this.restoreSearchScroll = false;
    AccountSync.getInstance().clearSearch();
  }

  private searchChapters(value: string): void {
    if (this.account.chaptersBusy || (!value.trim() && !this.account.chaptersQuery)) return;
    this.getUIContext().getFocusController().clearFocus();
    this.chapterInput = value.trim(); this.chapterFocusId = ''; this.restoreChapterScroll = false;
    this.focusChapterList = false;
    this.readerScroller.scrollTo({ xOffset: 0, yOffset: Math.max(0, this.chapterTopOffset - 12), animation: false });
    AccountSync.getInstance().searchChapters(this.chapterInput);
  }
  private alignChapter(id: string, area: Area): void {
    if (this.chapterFocusId !== id) return;
    const top: number = (this.readerScroller.offset()?.yOffset ?? 0) + Number(area.globalPosition.y) - this.scrollWindowY;
    if (!Number.isFinite(top)) return;
    if (this.chapterFocusTimer > 0) clearTimeout(this.chapterFocusTimer);
    this.chapterFocusTimer = setTimeout(() => {
      this.chapterFocusTimer = 0;
      if (this.chapterFocusId !== id || !this.account.chaptersOpen || this.account.chapterContext !== null) return;
      this.chapterFocusId = '';
      this.readerScroller.scrollTo({ xOffset: 0, yOffset: Math.max(0, top - 12), animation: false });
    }, 100);
  }
  private chapterPlaying(chapter: Chapter): boolean {
    return this.readingPlayback(this.account) && this.account.chaptersPage?.audioAvailable === true &&
      !this.account.stale &&
      this.account.positionMs >= chapter.startMs && this.account.positionMs < chapter.endMs;
  }
  private chapterStatus(): string {
    const page = this.account.chaptersPage;
    if (!page || !page.document) return '';
    const status: string = page.document.status;
    if (status === 'complete') {
      const start: number = this.account.chaptersPageStart;
      const total: number = page.total ?? page.chapters.length;
      if (this.account.chaptersQuery) {
        if (!total) return '未找到匹配章节，请换个章号或标题。';
        return total > 40 ? `找到 ${total} 章 · 第 ${start + 1}–${start + page.chapters.length} 条` : `找到 ${total} 章 · 保留原章号`;
      }
      if (!page.chapters.length) return '暂时没有可显示的章节';
      return start > 0 || page.nextAfter !== null ? `第 ${start + 1}–${start + page.chapters.length} 章${page.total === undefined ? '' : ' · 共 ' + total + ' 章'}` : `共 ${total} 章`;
    }
    if (status === 'failed') return '整理失败，已完成的章节仍保留';
    if (status === 'cancelled') return '已停止，已完成的章节仍保留';
    if (status === 'running') return '正在整理章节';
    return '等待整理章节';
  }
  private summaryStatus(): string {
    const status: string = this.account.summariesPage?.document?.status ?? '';
    if (status === 'complete') return '总结已完成';
    if (status === 'failed') return '总结失败，已完成部分仍保留';
    if (status === 'cancelled') return '已停止，已完成部分仍保留';
    if (status === 'running') return '正在整理总结';
    return '等待整理总结';
  }
  private summaryResultNode(result: SummaryResult): string { return result.id; }
  private summaryPointKey(nodeId: string, pointIndex: number): string {
    return `${nodeId}:${pointIndex}`;
  }
  private summaryPointExpanded(nodeId: string, pointIndex: number): boolean {
    return this.account.summaryExpandedNode === this.summaryPointKey(nodeId, pointIndex);
  }
  private summaryTopicScope(state: AccountViewState, index: number): string {
    return `${state.readingMediaVersionId || state.mediaVersionId}:${state.summariesPage?.document?.id ?? ''}:${index}`;
  }
  private clearSummaryFocus(): void {
    this.summaryFocusScope = ''; this.summaryFocusEpoch++;
    if (this.summaryFocusTimer > 0) clearTimeout(this.summaryFocusTimer);
    this.summaryFocusTimer = 0;
  }
  private requestSummaryFocus(index: number): void {
    this.clearSummaryFocus(); this.summaryFocusScope = this.summaryTopicScope(this.account, index);
    this.contextFocusId = ''; this.restoreSearchScroll = false; this.restoreChapterScroll = false;
  }
  private openSummaryTopic(index: number): void {
    if (this.account.summaryTopicIndex === index) this.clearSummaryFocus();
    else this.requestSummaryFocus(index);
    AccountSync.getInstance().openSummaryTopic(index);
  }
  private turnSummaryTopic(next: boolean): void {
    if (this.account.summaryTopicBusy || this.account.summaryTopicIndex < 0 ||
      (next ? this.account.summaryTopicPage?.nextAfter == null : !this.account.summaryTopicCanPrevious)) return;
    this.requestSummaryFocus(this.account.summaryTopicIndex);
    if (next) AccountSync.getInstance().nextSummaryTopic();
    else AccountSync.getInstance().previousSummaryTopic();
  }
  private retrySummaryTopic(): void {
    if (this.account.summaryTopicBusy || this.account.summaryTopicIndex < 0) return;
    this.requestSummaryFocus(this.account.summaryTopicIndex); void AccountSync.getInstance().refreshSummaryTopic();
  }
  private alignSummaryTopic(area: Area): void {
    if (this.summaryFocusScope.length === 0 || this.account.summaryTopicBusy ||
      (this.account.summaryTopicPage === null && this.account.summaryTopicError.length === 0)) return;
    const scope: string = this.summaryFocusScope, epoch: number = this.summaryFocusEpoch;
    const target: number = Math.max(0, (this.readerScroller.offset()?.yOffset ?? 0) + Number(area.globalPosition.y) - this.scrollWindowY - 12);
    if (!Number.isFinite(target)) return;
    if (this.summaryFocusTimer > 0) clearTimeout(this.summaryFocusTimer);
    this.summaryFocusTimer = setTimeout(() => {
      this.summaryFocusTimer = 0;
      const live: AccountViewState = AccountSync.getInstance().getSnapshot();
      if (epoch !== this.summaryFocusEpoch || scope !== this.summaryFocusScope || this.section !== 'listen' ||
        !live.loggedIn || !live.transcriptOpen || !live.summariesOpen || live.summaryTopicBusy ||
        scope !== this.summaryTopicScope(live, live.summaryTopicIndex)) return;
      this.clearSummaryFocus(); this.readerScroller.scrollTo({ xOffset: 0, yOffset: target, animation: false });
    }, 150);
  }
  private playSummaryEvidence(evidence: SummaryEvidence, segment: TranscriptSegment): void {
    const end: number = Math.max(segment.startMs, segment.endMs);
    const available: boolean = evidence.audioAvailable && !this.account.readingArchived && end > segment.startMs;
    if (!available) return;
    void AccountSync.getInstance().playExcerpt(evidence.mediaVersionId, segment.startMs, end);
  }
  private turnChapters(next: boolean): void {
    this.chapterFocusId = ''; this.chapterScrollOffset = this.chapterTopOffset; this.restoreChapterScroll = true;
    if (next) AccountSync.getInstance().nextChapters();
    else AccountSync.getInstance().previousChapters();
  }
  private returnToChapters(): void {
    this.contextFocusId = ''; this.restoreChapterScroll = true; AccountSync.getInstance().returnToChapters();
  }

  private openSearchContext(result: SearchResult): void {
    this.clearSummaryFocus();
    this.searchScrollOffset = this.readerScroller.offset()?.yOffset ?? 0;
    this.contextFocusId = result.id; this.restoreSearchScroll = false; this.restoreChapterScroll = false;
    void AccountSync.getInstance().showContext(result.startMs, result.id);
  }
  private alignSearchContext(id: string, area: Area): void {
    const targetId: string = this.account.searchView === 'context' ? this.account.searchContextId : this.account.chapterContext?.startSegmentId ?? '';
    if (this.contextFocusId !== id || targetId !== id) return;
    const offset: number = this.readerScroller.offset()?.yOffset ?? 0;
    const y: number = Number(area.globalPosition.y);
    if (!Number.isFinite(y) || !Number.isFinite(this.scrollWindowY)) return;
    const targetOffset: number = Math.max(0, offset + y - this.scrollWindowY - 12);
    if (this.contextFocusTimer > 0) clearTimeout(this.contextFocusTimer);
    this.contextFocusTimer = setTimeout(() => {
      this.contextFocusTimer = 0;
      const currentId: string = this.account.searchView === 'context' ? this.account.searchContextId : this.account.chapterContext?.startSegmentId ?? '';
      if (this.contextFocusId !== id || currentId !== id) return;
      this.contextFocusId = '';
      this.readerScroller.scrollTo({ xOffset: 0, yOffset: targetOffset, animation: false });
    }, 150);
  }

  aboutToAppear(): void {
    AccountSync.getInstance().setLibraryOpen(this.showLibrary);
    this.unsubscribe = PlaybackService.getInstance().subscribe((state: PlaybackViewState) => {
      this.viewState = state;
      if (!this.dragging && !this.account.loggedIn) {
        this.seekValue = state.positionMs;
      }
    });
    this.unsubscribeProbe = ConnectionProbe.getInstance().subscribe((state: ProbeViewState) => {
      this.probeState = state;
    });
    this.unsubscribeAccount = AccountSync.getInstance().subscribe((state: AccountViewState) => {
      const readingChanged: boolean = (state.readingMediaVersionId || state.mediaVersionId) !==
        (this.account.readingMediaVersionId || this.account.mediaVersionId);
      if (readingChanged || state.transcriptJob?.id !== this.account.transcriptJob?.id ||
        !state.transcriptOpen || state.transcriptPageCursor !== this.account.transcriptPageCursor) {
        this.sentenceTops.clear();
        this.alignedSentenceId = '';
      }
      if (readingChanged || !state.loggedIn) {
        this.followTranscript = true;
        this.lastFollowQuery = -1;
        this.locatePausedSentence = false;
        this.sentenceSearchOpen = false;
      }
      if (readingChanged || !state.loggedIn || !state.chaptersOpen) {
        this.chapterFocusId = ''; this.chapterInput = state.chaptersQuery;
      } else if (state.chapterLocateRevision !== this.account.chapterLocateRevision) {
        this.chapterFocusId = state.chaptersPage?.locatedChapterId ?? '';
        this.focusChapterList = !this.chapterFocusId;
      } else if (state.chaptersQuery !== this.account.chaptersQuery && !state.chaptersQuery) this.chapterInput = '';
      if (state.selectedSegmentIds.length === 0) this.sentenceAnchor = '';
      if (this.summaryFocusScope.length > 0 && (!state.loggedIn || !state.transcriptOpen || !state.summariesOpen ||
        this.summaryFocusScope !== this.summaryTopicScope(state, state.summaryTopicIndex))) this.clearSummaryFocus();
      if ((state.readingMediaVersionId || state.mediaVersionId) !==
        (this.account.readingMediaVersionId || this.account.mediaVersionId) || !state.loggedIn) {
        this.expandedChatTurn = ''; this.searchText = ''; this.contextFocusId = ''; this.restoreSearchScroll = false; this.restoreChapterScroll = false;
        this.citationSheetOpen = false; this.chatOptionsOpen = false; this.draggingSelection = false;
      }
      if (!state.loggedIn || (this.editingSaved.length > 0 && !state.savedEditing)) { this.editingSaved = ''; this.noteDraft = ''; this.editingSavedTitle = ''; }
      if (state.loggedIn !== this.account.loggedIn || (!state.challengeReady && this.account.challengeReady)) this.code = '';
      if (!this.account.loggedIn && state.loggedIn) {
        this.accountOpen = false; this.email = ''; this.captchaAnswer = '';
      }
      if (state.logoutCleanup === 'failed' && this.account.logoutCleanup !== 'failed') this.accountOpen = true;
      if (!state.loggedIn && this.account.loggedIn) {
        this.confirmation?.close();
        this.menuMedia = '';
        this.email = ''; this.captchaAnswer = ''; this.importUrl = ''; this.locatingSaved = '';
        this.dragging = false; this.draggingSelection = false; this.showPlayerOptions = false;
        this.bookReading = false;
        this.section = 'listen'; this.showLibrary = false; this.importOpen = false;
        this.chatOptionsOpen = false; this.inputFocused = false;
      }
      if (state.hint.length > 0 && state.hint !== this.account.hint && state.loggedIn && !this.accountOpen) {
        this.notifyAction(state.hint);
      }
      const last: ChatTurn | undefined = state.chatTurns[state.chatTurns.length - 1];
      const previous: ChatTurn | undefined = this.account.chatTurns[this.account.chatTurns.length - 1];
      if (state.chatOpen && state.chatIsLatest && last !== undefined && previous !== undefined &&
        ((last.id !== previous.id && (this.chatAtBottom || this.account.chatBusy)) ||
        (this.chatAtBottom && last.status !== previous.status))) this.chatScrollTarget = 'latest';
      if (this.account.captchaId !== state.captchaId) this.captchaAnswer = '';
      this.account = state;
      this.updateTranscriptPlayback(state);
      if (!this.dragging) this.seekValue = state.positionMs;
      if (state.loggedIn) this.serverUrl = state.baseUrl;
    });
  }

  aboutToDisappear(): void {
    this.confirmation?.close();
    this.chapterFocusId = '';
    if (this.chapterFocusTimer > 0) clearTimeout(this.chapterFocusTimer);
    this.pauseTranscriptFollow();
    this.sentenceTops.clear();
    this.clearSummaryFocus();
    if (this.contextFocusTimer > 0) clearTimeout(this.contextFocusTimer);
    this.contextFocusTimer = 0;
    this.contextFocusId = ''; this.restoreSearchScroll = false; this.restoreChapterScroll = false;
    AccountSync.getInstance().setLibraryOpen(false);
    AccountSync.getInstance().setTranscriptOpen(false);
    AccountSync.getInstance().setChatOpen(false);
    AccountSync.getInstance().setSavedOpen(false);
    if (this.unsubscribe !== undefined) {
      this.unsubscribe();
      this.unsubscribe = undefined;
    }
    if (this.unsubscribeProbe !== undefined) {
      this.unsubscribeProbe();
      this.unsubscribeProbe = undefined;
    }
    if (this.unsubscribeAccount !== undefined) {
      this.unsubscribeAccount();
      this.unsubscribeAccount = undefined;
    }
    // Playback continues when this page disappears or the screen locks.
  }

  private formatTime(timeMs: number): string {
    const seconds: number = Math.floor(Math.max(0, timeMs) / 1000);
    const minutes: number = Math.floor(seconds / 60) % 60;
    const prefix: string = seconds >= 3600 ? `${Math.floor(seconds / 3600)}:${minutes.toString().padStart(2, '0')}` : minutes.toString();
    return `${prefix}:${(seconds % 60).toString().padStart(2, '0')}`;
  }

  private canControl(): boolean {
    return this.viewState.ready && !this.viewState.recovering && !this.viewState.busy && !this.account.busy &&
      !this.account.restoring && (!this.account.loggedIn || (this.account.owner && this.account.audioAvailable));
  }

  private canRetryPlayback(): boolean {
    return this.viewState.playerState === 'error' && this.account.owner && this.account.audioAvailable &&
      !this.account.busy && !this.account.restoring && !this.viewState.busy &&
      this.viewState.mediaVersionId === this.account.mediaVersionId;
  }

  private playbackActionLabel(): string {
    if (this.viewState.recovering) return '取消重连';
    if (this.canRetryPlayback()) return '重试播放';
    return this.viewState.playerState === 'playing' ? '暂停' : '播放';
  }

  private togglePlayback(): void {
    if (this.viewState.recovering) void PlaybackService.getInstance().pause();
    else if (this.canRetryPlayback()) {
      const position = Math.round(this.viewState.positionMs);
      void AccountSync.getInstance().takeover(this.viewState.mediaVersionId,
        position >= 0 && position < this.account.durationMs ? position : undefined);
    }
    else if (this.canControl()) void AccountSync.getInstance().playOrPause();
  }

  private formatBytes(value: number): string {
    if (value >= 1073741824) return `${(value / 1073741824).toFixed(2)} GiB`;
    if (value >= 1048576) return `${(value / 1048576).toFixed(1)} MiB`;
    return `${Math.ceil(Math.max(0, value) / 1024)} KiB`;
  }

  private confirmRemoval(item: LibraryItem, mode: string): void {
    this.confirmAction(mode === 'audio' ? '清理云端音频？' : '删除云端整期资料？',
      mode === 'audio' ? `“${item.title}”的音频将被清理，文稿、章节、聊天记录和收藏保留。清理后无法播放。` :
        `“${item.title}”的音频、文稿、章节、聊天记录及收藏备注都将删除，无法撤销。`,
      mode === 'audio' ? '确认清理音频' : '确认删除整期', mode === 'audio' ? 'muted' : 'delete', () => { void AccountSync.getInstance().removeLibrary(item.mediaVersionId, mode); });
  }

  private confirmImportRemoval(job: ImportJob): void {
    this.confirmAction('移除导入任务？',
      `将移除“${job.title}”的导入任务。`,
      '确认移除', 'delete', () => { void AccountSync.getInstance().removeImport(job.id); });
  }

  private importStatus(status: string): string {
    if (status === 'queued') return '等待下载';
    if (status === 'downloading') return '正在下载';
    if (status === 'ready') return '音频已就绪';
    return '导入失败';
  }

  private transcriptStatus(): string {
    if (!this.account.transcriptLoaded) return this.account.transcriptError ? '文稿未载入' : '正在读取文稿…';
    const status: string = this.account.transcriptJob?.status ?? '';
    if (status === 'queued') return '等待转写';
    if (status === 'processing') return '正在转写';
    if (status === 'ready') return '整期文稿已完成';
    if (status === 'failed') return '转写暂未完成';
    return '本期暂无文稿';
  }

  private chatStatus(status: string): string {
    if (status === 'queued') return '等待回答';
    if (status === 'running') return '正在生成';
    if (status === 'complete') return '已完成';
    if (status === 'cancelled') return '已取消';
    return '回答失败';
  }
  private chatScope(scope: string): string {
    if (scope === 'all') return '整期内容';
    if (scope === 'until') return '截至这里';
    if (scope === 'selection') return '选中片段';
    if (scope === 'retrieval') return '整期检索';
    return '当前位置附近';
  }
  private chatRetrievalMeta(turn: ChatTurn): string {
    const retrieval = turn.retrieval;
    if (retrieval === undefined || retrieval === null) return '整期文稿已固定';
    return `${retrieval.selectedSegments}/${retrieval.totalSegments} 段 · 文稿截至 ${this.formatTime(retrieval.snapshot.throughMs)}`;
  }
  private chatRetrievalNoEvidence(turn: ChatTurn): boolean {
    return turn.scope === 'retrieval' && turn.retrieval?.status === 'no-evidence';
  }

  private notifyAction(message: string): void {
    if (!this.pageVisible) return;
    try {
      this.getUIContext().getPromptAction().showToast({ message: message });
    } catch {
      // The account sheet also retains this message if the window has just closed.
    }
  }

  private sectionTitle(): string {
    if (!this.account.loggedIn) return '鱼趣知识库';
    if (this.section === 'library' || this.section === 'saved' || this.section === 'books') return '资料库';
    return this.section === 'chat' ? '文稿对话' : '收听';
  }

  onPageHide(): void {
    if (this.section === 'books') BookLibrary.instance().flush();
  }

  onBackPress(): boolean {
    if (this.citationSheetOpen) { this.citationSheetOpen = false; return true; }
    if (this.chatOptionsOpen) { this.chatOptionsOpen = false; return true; }
    if (this.accountOpen) { this.accountOpen = false; return true; }
    if (this.importOpen) { this.importOpen = false; return true; }
    if (this.menuMedia) { this.menuMedia = ''; return true; }
    if (this.section === 'chat') { this.showTranscript(); return true; }
    if (this.section === 'listen' && this.account.selectedSegmentIds.length > 0) {
      AccountSync.getInstance().clearSelection(); return true;
    }
    if (this.account.chapterContext !== null && this.section === 'listen') { this.returnToChapters(); return true; }
    if (this.account.searchView === 'context' && this.section === 'listen') { this.returnToSearch(); return true; }
    if (this.section === 'listen') {
      if (this.sentenceSearchOpen || this.account.searchView) { this.closeSearch(); return true; }
      if (this.account.chaptersOpen) { this.toggleTranscriptTool('chapters'); return true; }
      if (this.account.summariesOpen) {
        if (this.account.summaryTopicIndex >= 0) this.openSummaryTopic(this.account.summaryTopicIndex);
        else this.toggleTranscriptTool('summaries');
        return true;
      }
      if (this.showPlayerOptions) { this.showPlayerOptions = false; return true; }
    }
    if (this.section === 'books') {
      if (!BookLibrary.instance().back()) this.switchSection('library');
      return true;
    }
    if (this.section === 'saved') { this.switchSection('library'); return true; }
    if (this.account.loggedIn && this.section === 'listen') { this.switchSection('library'); return true; }
    return false;
  }

  private canSwipeBackFromPlayer(): boolean {
    return this.account.loggedIn && this.section === 'listen' && !this.account.chatOpen && !this.accountOpen &&
      !this.draggingSelection && this.account.selectedSegmentIds.length === 0;
  }

  private finishPlayerSwipe(event: GestureEvent): void {
    const distanceLeft: number = -event.offsetX;
    if (this.canSwipeBackFromPlayer() && distanceLeft >= PLAYER_BACK_SWIPE_DISTANCE && distanceLeft > Math.abs(event.offsetY)) {
      this.onBackPress();
    }
  }

  private returnToSearch(): void {
    this.contextFocusId = ''; this.restoreSearchScroll = true;
    AccountSync.getInstance().returnToSearch();
  }

  private showCitations(turn: ChatTurn, marker: string = ''): void {
    const numbers: RegExpMatchArray | null = marker.match(/\d+/g);
    const ids: string[] = [];
    if (numbers !== null) {
      const first: number = Number(numbers[0]), last: number = Number(numbers[numbers.length - 1]);
      for (let n: number = first; n <= last && ids.length < 32; n++) ids.push(`S${n}`);
    }
    this.expandedChatTurn = ''; this.citationTurnId = turn.id;
    this.citationFilter = ids; this.citationSheetOpen = true;
  }

  private switchSection(section: string): void {
    if (section !== 'listen') {
      this.sentenceSearchOpen = false; this.showPlayerOptions = false;
      this.dragging = false; this.draggingSelection = false;
      this.contextFocusId = ''; this.restoreSearchScroll = false; this.restoreChapterScroll = false;
    }
    if (section !== 'saved') this.locatingSaved = '';
    if (this.section !== 'chat' && this.section !== 'books' && section !== 'chat' && this.section !== section && this.pageVisible) {
      this.readerScroller.scrollTo({ xOffset: 0, yOffset: 0, animation: false });
    }
    if (section === 'chat') this.chatScrollTarget = 'latest';
    else {
      this.inputFocused = false; this.chatOptionsOpen = false; this.citationSheetOpen = false;
    }
    this.importOpen = false;
    if (section !== 'books') this.bookReading = false;
    this.menuMedia = '';
    this.section = section; this.showLibrary = section === 'library';
    AccountSync.getInstance().setLibraryOpen(this.showLibrary);
    AccountSync.getInstance().setSavedOpen(section === 'saved', this.account.savedThisEpisode);
    if (section !== 'chat') AccountSync.getInstance().setChatOpen(false);
    if (section !== 'listen' || !this.account.transcriptOpen) AccountSync.getInstance().setTranscriptOpen(section === 'listen');
    if (section === 'chat' && !this.account.chatOpen) AccountSync.getInstance().setChatOpen(true);
  }
  private openEpisode(id: string): void {
    if (this.section !== 'library' || !this.account.libraryItems.some((item: LibraryItem) => item.mediaVersionId === id)) return;
    AccountSync.getInstance().selectReading(id);
    this.showTranscript();
  }

  private async openSaved(item: SavedItem): Promise<void> {
    if (this.section !== 'saved' || this.locatingSaved || this.account.savedBusy) return;
    this.locatingSaved = item.id;
    await AccountSync.getInstance().readSaved(item);
    if (this.section !== 'saved' || this.locatingSaved !== item.id) return;
    this.locatingSaved = '';
    if (!this.account.savedError && this.account.readingMediaVersionId === item.mediaVersionId) this.showTranscript();
  }

  private editImportUrl(value: string): void {
    if (this.importUrl !== value && this.account.feedEpisodes.length > 0) AccountSync.getInstance().clearFeed();
    this.importUrl = value;
  }

  private loginTargetChanged(): void {
    this.code = ''; this.captchaAnswer = '';
    AccountSync.getInstance().loginTargetChanged();
  }

  private requestLoginCode(): void {
    if (this.account.busy || this.account.retrySeconds > 0 || !this.email.trim()) return;
    if (this.account.captchaReady) {
      if (this.captchaAnswer) void AccountSync.getInstance().requestCode(this.serverUrl, this.email, this.captchaAnswer);
    } else void AccountSync.getInstance().requestCaptcha(this.serverUrl, this.email);
  }

  private verifyLogin(): void {
    if (!this.account.busy && this.account.challengeReady && this.code.length === 6) {
      void AccountSync.getInstance().verifyCode(this.serverUrl, this.email, this.code);
    }
  }

  private showChat(): void {
    this.switchSection('chat');
  }
  private showTranscript(): void {
    this.switchSection('listen');
  }
  private highlighted(result: SearchResult): TextPiece[] {
    const pieces: TextPiece[] = []; let from: number = 0;
    result.highlights.forEach((range: SearchHighlight) => {
      if (range.start > from) pieces.push({ text: result.text.slice(from, range.start), marked: false });
      pieces.push({ text: result.text.slice(range.start, range.end), marked: true }); from = range.end;
    });
    if (from < result.text.length) pieces.push({ text: result.text.slice(from), marked: false });
    return pieces;
  }
  private answerPieces(turn: ChatTurn): TextPiece[] {
    const pieces: TextPiece[] = [];
    const regex: RegExp = /\[S\d+(?:\s*[-–—~～]\s*S?\d+)?\]/g;
    let from: number = 0; let match: RegExpExecArray | null = regex.exec(turn.answer);
    while (match !== null) {
      if (match.index > from) pieces.push({ text: turn.answer.slice(from, match.index), marked: false });
      const numbers: RegExpMatchArray | null = match[0].match(/\d+/g);
      let valid: boolean = numbers !== null;
      if (numbers !== null) {
        const first: number = Number(numbers[0]), last: number = Number(numbers[numbers.length - 1]);
        valid = last >= first && last - first < 32;
        for (let n: number = first; valid && n <= last; n++) valid = turn.citations.some((citation: ChatCitation) => citation.id === `S${n}`);
      }
      pieces.push({ text: match[0], marked: valid }); from = match.index + match[0].length; match = regex.exec(turn.answer);
    }
    if (from < turn.answer.length) pieces.push({ text: turn.answer.slice(from), marked: false });
    return pieces;
  }
  private libraryTranscriptLabel(item: LibraryItem): string {
    if (item.transcript === null || item.transcript === undefined) return '';
    return `文稿已到 ${this.formatTime(item.transcript.completedMs)} · ${item.transcript.status === 'ready' ? '整期可问' : '已转写部分可问'}`;
  }
  private hasEditingSavedItem(): boolean {
    return this.editingSaved.length > 0 && this.account.savedItems.some((item: SavedItem) => item.id === this.editingSaved);
  }
  private beginNote(item: SavedItem): void {
    this.editingSaved = item.id; this.noteDraft = item.note; this.editingSavedTitle = item.mediaTitle;
    AccountSync.getInstance().setSavedEditing(true, item.id, item.mediaVersionId);
  }
  private cancelNote(): void {
    this.editingSaved = ''; this.noteDraft = ''; this.editingSavedTitle = '';
    AccountSync.getInstance().setSavedEditing(false);
  }
  private async commitNote(id: string): Promise<void> {
    const saved: boolean = await AccountSync.getInstance().updateSavedNote(id, this.noteDraft);
    if (saved && this.editingSaved === id) this.cancelNote();
  }
  private confirmSavedRemoval(item: SavedItem): void {
    this.confirmAction('删除云端收藏？',
      `《${item.mediaTitle}》的这条收藏及备注会删除，原文稿和对话保留。`,
      '删除收藏', 'delete', () => { void AccountSync.getInstance().deleteSaved(item.id); });
  }

  build() {
    Column() {
      if (!this.bookReading) {
        Row({ space: 10 }) {
          Image($r('app.media.app_icon')).width(28).height(28).objectFit(ImageFit.Contain).accessibilityLevel('no')
          Text(this.sectionTitle()).fontSize(24).fontWeight(FontWeight.Bold)
            .fontColor($r('app.color.yuqu_ink')).layoutWeight(1)
          ActionIcon({ glyph: 'account', label: this.account.loggedIn ? '账户' : '邮箱登录',
            primary: !this.account.loggedIn,
            controlId: 'account-open',
            onInvoke: () => { this.accountOpen = true; } })
            .bindSheet($$this.accountOpen, this.accountSheet(), { height: SheetSize.LARGE,
              dragBar: true, showClose: true, title: { title: this.account.loggedIn ? '账户' : '邮箱登录' },
              backgroundColor: $r('app.color.yuqu_page') })
        }.padding({ left: 16, right: 16, top: 8, bottom: 4 }).width('100%')
      }
      if (this.account.loggedIn && this.account.error.length > 0 && !this.accountOpen) {
        Text(this.account.error).fontSize(13).fontColor($r('app.color.yuqu_danger')).width('100%')
          .padding({ left: 18, right: 18, bottom: 4 })
      }
      if (this.account.loggedIn && this.section === 'chat' &&
        this.account.readingMediaVersionId.length === 0 && this.account.mediaVersionId.length === 0) {
        Column({ space: 12 }) {
          Text('先在资料库选择一期节目，再围绕文稿提问。').fontSize(15).fontColor($r('app.color.yuqu_muted'))
          ActionIcon({ glyph: 'library', label: '打开资料库',
            onInvoke: () => { this.switchSection('library'); } })
        }.width('100%').layoutWeight(1).justifyContent(FlexAlign.Center)
      } else if (this.account.loggedIn && this.section === 'chat') {
        this.miniPlayer()
        Scroll(this.chatScroller) {
          this.chatHistory()
        }.id('chat-history').layoutWeight(1).width('100%').align(Alignment.TopStart)
          .onDidScroll(() => { this.chatAtBottom = this.chatScroller.isAtEnd(); })
          .onTouch((event: TouchEvent) => { if (event.type === TouchType.Down) this.followComposerResize = false; })
          .onAreaChange((oldArea: Area, area: Area) => {
            if (this.followComposerResize && this.inputFocused && Number(area.height) < Number(oldArea.height)) {
              this.chatScroller.scrollEdge(Edge.Bottom);
            }
          })
          .bindSheet($$this.citationSheetOpen, this.citationSheet(), { height: SheetSize.MEDIUM,
            detents: [SheetSize.MEDIUM, SheetSize.LARGE], dragBar: true,
            showClose: true, title: { title: '引用原文' }, backgroundColor: $r('app.color.yuqu_surface') })
        this.chatComposer()
      } else if (this.account.loggedIn && this.section === 'books') {
        if (!this.bookReading) this.libraryTabs()
        BookPanel({ onReadingChange: (active: boolean) => { this.bookReading = this.section === 'books' && active; },
          onNavigate: (next: string) => { this.switchSection(next); } })
          .layoutWeight(1).width('100%')
      } else {
        if (this.account.loggedIn && (this.section === 'library' || this.section === 'saved')) {
          this.libraryTabs()
        }
        if (this.account.loggedIn && this.section === 'listen' && this.account.chapterContext !== null) {
          ActionIcon({ glyph: 'contents', label: '返回章节目录', wide: true,
            controlId: 'chapters-return',
            onInvoke: () => { this.returnToChapters(); } })
        }
        Scroll(this.readerScroller) {
          Column({ space: 14 }) {
            if (!DEBUG && !this.account.loggedIn) {
              Image($r('app.media.yuqu_tide')).width('100%').aspectRatio(360 / 156)
                .objectFit(ImageFit.Contain).constraintSize({ maxHeight: 196 }).accessibilityLevel('no')
              Text(this.account.restoring ? '正在检查登录状态…' : this.account.logoutCleanup ?
                '本机退出尚未完成' : '登录后即可收听节目、阅读书籍并同步进度。')
                .fontSize(16).fontColor($r('app.color.yuqu_ink')).width('100%')
              if (this.account.error && !this.accountOpen) {
                Text(this.account.error).fontSize(14).fontColor($r('app.color.yuqu_danger')).width('100%')
              }
            } else if (this.section === 'listen' || !this.account.loggedIn) {
              this.fullPlayer()
              if (this.account.loggedIn) {
                this.readingActions()
                if (this.account.transcriptOpen) this.transcriptPanel()
              }
            } else if (this.section === 'library') {
              this.libraryList()
            } else if (this.section === 'saved') {
              this.savedList()
            }
            if ((DEBUG || this.account.loggedIn) && this.viewState.error.length > 0) {
              Text(this.viewState.error).fontSize(14).fontColor($r('app.color.yuqu_danger'))
            }
          }.padding({ left: 16, right: 16, top: 6, bottom: 20 }).width('100%')
        }.width('100%').layoutWeight(1).align(Alignment.TopStart)
          .enableScrollInteraction(!this.draggingSelection)
          .onWillScroll((_x: number, _y: number, _state: ScrollState, source: ScrollSource) => {
            if (this.followTranscript && this.account.transcriptOpen && (source === ScrollSource.DRAG ||
              source === ScrollSource.SCROLL_BAR || source === ScrollSource.OTHER_USER_INPUT)) this.pauseTranscriptFollow();
          })
          .onAreaChange((_old: Area, area: Area) => {
            this.scrollWindowY = Number(area.globalPosition.y);
            this.scrollWindowHeight = Number(area.height);
            if (this.canFollowSentence(this.account)) this.alignPlayingSentence();
          })
        if (this.account.loggedIn) {
          if (this.section !== 'listen') {
            this.miniPlayer()
          } else if (this.account.replayReturnLabel.length > 0) {
            this.replayActions()
          }
          if (this.section === 'listen' && this.account.transcriptOpen && this.account.searchView !== 'results' &&
            this.account.transcriptJob !== null) this.transcriptToolbar()
        }
      }
      if (this.account.loggedIn && !this.bookReading) {
        PrimaryTabs({ section: this.section === 'saved' || this.section === 'books' ? 'library' : this.section,
          onSelect: (next: string) => { this.switchSection(next); } })
      }
    }.width('100%').height('100%').backgroundColor($r('app.color.yuqu_page'))
      .gesture(PanGesture({ fingers: 1, direction: this.canSwipeBackFromPlayer() ? PanDirection.Left : PanDirection.None,
        distance: PLAYER_BACK_SWIPE_DISTANCE }).onActionEnd((event: GestureEvent) => { this.finishPlayerSwipe(event); }))
      .onAppear(() => { this.pageVisible = true; this.getUIContext().setKeyboardAvoidMode(KeyboardAvoidMode.RESIZE); })
      .onDisAppear(() => { this.pageVisible = false; })
  }

  @Builder
  private accountSheet() {
    Scroll() {
      Column({ space: 14 }) {
        Column({ space: 10 }) {
          if (this.account.restoring) {
            Text('正在恢复登录…').id('account-restoring').fontSize(14)
          } else if (this.account.logoutCleanup) {
            if (this.account.logoutCleanup === 'failed') {
              ActionIcon({ glyph: 'retry', label: '重试清除本机登录凭据',
                controlId: 'account-cleanup-retry',
                onInvoke: () => { void AccountSync.getInstance().retryLogoutCleanup(); } })
            } else {
              Text('正在清除本机登录凭据…').fontSize(14)
            }
          } else if (this.account.loggedIn) {
            Text(this.account.email).id('account-email-current').fontSize(16)
            Text(this.account.syncStatus).id('account-sync-status').fontSize(14)
              .fontColor(this.account.stale ? $r('app.color.yuqu_danger') : $r('app.color.yuqu_ink'))
            if (!this.account.owner) {
              ActionIcon({ glyph: 'device', label: '在此设备播放',
                available: !this.account.busy && this.account.audioAvailable && this.account.mediaVersionId.length > 0,
                wide: true,
                controlId: 'account-takeover',
                onInvoke: () => { void AccountSync.getInstance().takeover(); } })
            }
            ActionIcon({ glyph: 'logout', label: '退出登录',
              controlId: 'account-logout',
              onInvoke: () => { this.code = ''; void AccountSync.getInstance().logout(); } })
          } else {
            if (DEBUG) {
              TextInput({ text: this.serverUrl, placeholder: '服务地址' }).id('account-server-url')
                .enabled(!this.account.busy)
                .onChange((value: string) => { this.serverUrl = value; this.loginTargetChanged(); })
            }
            TextInput({ text: this.email, placeholder: '你的邮箱' }).id('account-email')
              .backgroundColor($r('app.color.yuqu_surface')).fontColor($r('app.color.yuqu_ink'))
              .placeholderColor($r('app.color.yuqu_muted')).borderRadius(10)
              .type(InputType.Email).enabled(!this.account.busy)
              .onChange((value: string) => { this.email = value; this.loginTargetChanged(); })
              .onSubmit(() => { this.requestLoginCode(); })
            if (this.account.captchaReady) {
              Text(`简易验证：${this.account.captchaPrompt}`).id('account-captcha-prompt').fontSize(15)
              TextInput({ text: this.captchaAnswer, placeholder: '输入计算结果' }).id('account-captcha-answer')
                .backgroundColor($r('app.color.yuqu_surface')).fontColor($r('app.color.yuqu_ink'))
                .placeholderColor($r('app.color.yuqu_muted')).borderRadius(10)
                .type(InputType.Number).maxLength(2).enabled(!this.account.busy)
                .onChange((value: string) => { this.captchaAnswer = value.replace(/\D/g, ''); })
                .onSubmit(() => { this.requestLoginCode(); })
              ActionIcon({ glyph: 'refresh', label: '换一题', available: !this.account.busy,
                controlId: 'account-refresh-captcha',
                onInvoke: () => { void AccountSync.getInstance().requestCaptcha(this.serverUrl, this.email); } })
            }
            if (this.account.retrySeconds > 0) Text(String(this.account.retrySeconds) + ' 秒后可重发').fontSize(13).fontColor($r('app.color.yuqu_muted'))
            ActionIcon({ glyph: 'mail', label: this.account.retrySeconds > 0 ? `${this.account.retrySeconds} 秒后可重发` : this.account.captchaReady ? '验证并发送' : '获取邮箱验证码',
              primary: !this.account.challengeReady,
              available: !this.account.busy && this.account.retrySeconds === 0 &&
                this.email.trim().length > 0 && (!this.account.captchaReady || this.captchaAnswer.length > 0),
              wide: true,
              controlId: 'account-request-code',
              onInvoke: () => { this.requestLoginCode(); } })
            TextInput({ text: this.code, placeholder: '6 位验证码' }).id('account-code')
              .backgroundColor($r('app.color.yuqu_surface')).fontColor($r('app.color.yuqu_ink'))
              .placeholderColor($r('app.color.yuqu_muted')).borderRadius(10)
              .type(InputType.Number).maxLength(6).enabled(!this.account.busy && this.account.challengeReady)
              .onChange((value: string) => { this.code = value.replace(/\D/g, ''); })
              .onSubmit(() => { this.verifyLogin(); })
            ActionIcon({ glyph: 'login', label: this.account.busy ? '处理中…' : '登录',
              primary: this.account.challengeReady, pending: this.account.busy,
              available: !this.account.busy && this.account.challengeReady && this.code.length === 6, wide: true,
              controlId: 'account-verify-code',
              onInvoke: () => { this.verifyLogin(); } })
            Text('使用同一邮箱登录，可跨设备同步进度。').fontSize(12).fontColor($r('app.color.yuqu_muted'))
            Text('邮箱用于登录。导入资料、文稿、播放进度和对话将保存到云端。你提问时，开发者部署的大模型服务会调用外部模型处理你的问题和相关文稿，生成回答。')
              .fontSize(12).fontColor($r('app.color.yuqu_muted'))
          }
          PrivacyLink()
          if (this.account.hint.length > 0) {
            Text(this.account.hint).id('account-hint').fontSize(13).fontColor($r('app.color.yuqu_muted'))
          }
          if (this.account.error.length > 0) {
            Text(this.account.error).id('account-error').fontSize(13).fontColor($r('app.color.yuqu_danger'))
          }
        }.width('100%').alignItems(HorizontalAlign.Start)
        if (DEBUG) {
          ActionIcon({ glyph: 'pulse', label: this.showDiagnostics ? '收起连接诊断' : '连接诊断', active: this.showDiagnostics,
            controlId: 'diagnostics-toggle',
            onInvoke: () => { this.showDiagnostics = !this.showDiagnostics; } })
          if (this.showDiagnostics) {
            Column({ space: 8 }) {
              Text(`播放器：${this.viewState.playerState}${this.viewState.busy ? ' · 处理中' : ''}`).fontSize(14)
              Text(`后台任务：${this.viewState.backgroundStatus}`).fontSize(14)
              Text(`应用：${this.viewState.foreground ? '前台' : '后台'} · 当前倍率 ${this.viewState.rate}×`).fontSize(14)
              Text('模拟器只能验证部分行为，锁屏与耳机体验仍需真机复核。').fontSize(13).fontColor($r('app.color.yuqu_muted'))
              if (!this.account.loggedIn) {
                ActionIcon({ glyph: 'refresh', label: '重新加载样本', available: !this.viewState.busy,
                  onInvoke: () => { void PlaybackService.getInstance().reload(); } })
              }
            }.padding(16).width('100%').alignItems(HorizontalAlign.Start)
              .backgroundColor($r('app.color.yuqu_subtle')).borderRadius(16)
            Column({ space: 8 }) {
              Text('事件连接诊断').fontSize(17).fontWeight(FontWeight.Medium)
              Text(`同步版本 ${this.account.revision} · 播放代次 ${this.account.generation} · 序号 ${this.account.sequence}`)
                .id('account-sync-numbers').fontSize(12)
              TextInput({ text: this.serverUrl, placeholder: '服务地址' })
                .id('probe-server-url').enabled(!this.probeState.requested && !this.account.loggedIn)
                .onChange((value: string) => { this.serverUrl = value; this.loginTargetChanged(); })
              Row({ space: 8 }) {
                ActionIcon({ glyph: this.probeState.requested ? 'close' : 'connect', label: this.probeState.requested ? '断开连接' : '连接事件',
                  active: this.probeState.requested, wide: true,
                  controlId: 'probe-connect',
                  onInvoke: () => {
                    if (this.probeState.requested) ConnectionProbe.getInstance().disconnect();
                    else ConnectionProbe.getInstance().connect(this.serverUrl);
                  } }).layoutWeight(1)
                ActionIcon({ glyph: 'retry', label: '模拟重连', available: this.probeState.requested, wide: true,
                  controlId: 'probe-reconnect',
                  onInvoke: () => { ConnectionProbe.getInstance().reconnect(); } }).layoutWeight(1)
              }.width('100%')
              Text(`事件连接：${this.probeState.status}`).id('probe-status').fontSize(14)
              Text(`已收 ${this.probeState.received} · 最新 ${this.probeState.lastSequence}`)
                .id('probe-received').fontSize(14)
              Text(`重复 ${this.probeState.duplicates} · 缺口 ${this.probeState.gaps} · 重连 ${this.probeState.reconnects} · 重置 ${this.probeState.resets}`)
                .id('probe-counts').fontSize(13)
              if (this.probeState.message.length > 0) {
                Text(this.probeState.message).fontSize(13).fontColor($r('app.color.yuqu_ink'))
              }
              if (this.probeState.error.length > 0) {
                Text(this.probeState.error).id('probe-error').fontSize(13).fontColor($r('app.color.yuqu_danger'))
              }
              Text('仅连接开发诊断接口。退到后台会断开，回到前台后恢复事件；本地音频继续播放。')
                .fontSize(12).fontColor($r('app.color.yuqu_muted'))
            }.padding(16).width('100%').alignItems(HorizontalAlign.Start)
              .backgroundColor($r('app.color.yuqu_subtle')).borderRadius(16)
            Column({ space: 8 }) {
              Text('最近播放事件').fontSize(17).fontWeight(FontWeight.Medium)
              ForEach(this.viewState.events, (event: string, index: number) => {
                Text(event).fontSize(12).fontColor($r('app.color.yuqu_muted')).width('100%')
              }, (event: string, index: number) => `${index}-${event}`)
            }.width('100%').alignItems(HorizontalAlign.Start)
          }
        }
      }.padding(18).width('100%').alignItems(HorizontalAlign.Start)
    }.width('100%').height('100%').align(Alignment.TopStart)
  }

  @Builder
  private fullPlayer() {
    Column({ space: 12 }) {
      if (!this.account.transcriptOpen && !this.showPlayerOptions) {
        Image($r('app.media.yuqu_tide')).width('100%').aspectRatio(360 / 156).objectFit(ImageFit.Contain)
          .constraintSize({ maxHeight: 196 }).accessibilityLevel('no').margin({ bottom: 8 })
      }
      Text(this.account.title).id('current-media-title').fontSize(this.account.transcriptOpen ? 20 : 23)
        .fontWeight(FontWeight.Bold).fontColor($r('app.color.yuqu_ink')).width('100%')
      Row({ space: 8 }) {
        Text(`${this.formatTime(this.account.positionMs)} / ${this.formatTime(this.account.durationMs)}`)
          .id('playback-position').fontSize(14).fontColor($r('app.color.yuqu_muted')).layoutWeight(1)
        if (this.account.loggedIn && !this.account.owner) {
          Text('跟随进度 · 本机静音').fontSize(13).fontColor($r('app.color.yuqu_muted'))
        }
      }.width('100%')
      Slider({ value: this.seekValue, min: 0, max: Math.max(1, this.account.durationMs), step: 1000 })
        .selectedColor($r('app.color.yuqu_accent_ink')).id('playback-seek').enabled(this.canControl())
        .onChange((value: number, mode: SliderChangeMode) => {
          this.seekValue = value;
          if (mode === SliderChangeMode.End || mode === SliderChangeMode.Click) {
            this.dragging = false;
            void AccountSync.getInstance().seek(value);
          } else {
            this.dragging = true;
          }
        })
      Row({ space: 6 }) {
        ActionIcon({ glyph: 'rewind', label: '后退15秒', available: this.canControl(), wide: true,
          controlId: 'playback-back',
          onInvoke: () => { void AccountSync.getInstance().seek(this.viewState.positionMs - 15000); } }).layoutWeight(1)
        if (this.account.loggedIn && !this.account.owner && !this.viewState.recovering) {
          ActionIcon({ glyph: 'device', label: '在此设备播放',
            primary: true,
            available: !this.account.busy && this.account.audioAvailable && this.account.mediaVersionId.length > 0,
            wide: true,
            controlId: 'listen-takeover',
            onInvoke: () => { void AccountSync.getInstance().takeover(); } }).layoutWeight(1.7)
        } else {
          ActionIcon({ glyph: this.viewState.recovering ? 'close' : this.canRetryPlayback() ? 'retry' : this.viewState.playerState === 'playing' ? 'pause' : 'play', label: this.playbackActionLabel(),
            primary: true, available: this.viewState.recovering || this.canControl() || this.canRetryPlayback(),
            wide: true,
            controlId: 'playback-toggle',
            onInvoke: () => { this.togglePlayback(); } }).layoutWeight(1.7)
        }
        ActionIcon({ glyph: 'forward', label: '前进15秒', available: this.canControl(), wide: true,
          controlId: 'playback-forward',
          onInvoke: () => { void AccountSync.getInstance().seek(this.viewState.positionMs + 15000); } }).layoutWeight(1)
      }.width('100%')
      Row({ space: 6 }) {
        if (this.account.loggedIn) {
          this.rememberMomentButton()
          if (this.canLocateChapter() && (!this.account.transcriptOpen || this.account.transcriptJob === null ||
            this.sentenceSearchOpen || !!this.account.searchView || this.account.summariesOpen)) {
            this.locateChapterButton()
          }
        }
        Blank().layoutWeight(1)
        if (this.account.looping) Image($r('app.media.yuqu_tool_loop')).width(18).height(18).accessibilityText('循环播放中')
        Text(String(this.account.speed) + '×').fontSize(14).fontColor($r('app.color.yuqu_muted'))
        ActionIcon({ glyph: 'settings', label: `播放设置，${this.account.speed} 倍速，循环${this.account.looping ? '开启' : '关闭'}`,
          active: this.showPlayerOptions,
          controlId: 'player-settings',
          onInvoke: () => { this.showPlayerOptions = !this.showPlayerOptions; } })
      }.width('100%')
      if (this.account.loggedIn && this.account.momentFeedback.length > 0) {
        Text(this.account.momentFeedback).fontSize(13).fontColor($r('app.color.yuqu_accent_ink'))
      }
      if (this.account.loggedIn && this.viewState.diagnosticIncidentId.length > 0 &&
        this.account.mediaVersionId === this.viewState.mediaVersionId) {
        this.diagnosticPrompt('playback')
      }
      if (this.showPlayerOptions) {
        if (this.account.loggedIn && !this.account.owner && this.account.audioAvailable) {
          Text('在此设备播放后可调整倍速和循环。').fontSize(13).fontColor($r('app.color.yuqu_muted'))
        }
        Row({ space: 8 }) {
          ForEach(this.rates, (rate: number) => {
            Button(`${rate}×`).quietAction().layoutWeight(1)
              .backgroundColor(this.account.speed === rate ? $r('app.color.yuqu_accent_soft') : $r('app.color.yuqu_subtle'))
              .fontColor(this.account.speed === rate ? $r('app.color.yuqu_accent_ink') : $r('app.color.yuqu_ink'))
              .accessibilityText(rate + ' 倍速').accessibilitySelected(this.account.speed === rate)
              .enabled(this.canControl())
              .onClick(() => { if (this.account.speed !== rate) void AccountSync.getInstance().setRate(rate); })
          }, (rate: number) => rate.toString())
        }.width('100%')
        Row() {
          Image($r('app.media.yuqu_tool_loop')).width(24).height(24).accessibilityLevel('no')
          Blank()
          Toggle({ type: ToggleType.Switch, isOn: this.account.looping }).selectedColor($r('app.color.yuqu_accent_ink'))
            .enabled(this.canControl())
            .accessibilityText('循环播放').onChange((enabled: boolean) => { if (enabled !== this.account.looping) void AccountSync.getInstance().setLooping(enabled); })
        }.width('100%')
        if (this.account.loggedIn && this.account.mediaVersionId !== 'fixture-pcm-v1' && this.account.audioAvailable) {
          if (this.account.owner && this.account.mediaVersionId === this.viewState.mediaVersionId && this.viewState.ready) {
            Row({ space: 8 }) {
              Text(this.viewState.cacheBytes > 0 ? this.formatBytes(this.viewState.cacheBytes) : '本期音频')
                .layoutWeight(1).fontSize(14).fontWeight(FontWeight.Medium)
              if (this.viewState.cacheStatus === 'downloading') {
                ActionIcon({ glyph: 'close', label: '取消下载',
                  controlId: 'playback-download-cancel',
                  onInvoke: () => { PlaybackService.getInstance().cancelEpisodeDownload(); } })
              } else if (this.viewState.cacheStatus !== 'ready') {
                ActionIcon({ glyph: this.viewState.cacheStatus === 'failed' ? 'retry' : 'download', label: this.viewState.cacheStatus === 'failed' ? '重试下载' : '下载本期',
                  available: !this.account.busy && !this.viewState.recovering,
                  controlId: 'playback-download',
                  onInvoke: () => { PlaybackService.getInstance().downloadEpisode(); } })
              }
            }.width('100%')
            Text('按需在线播放。下载完成后本次可离线听，换集或退出登录后清理。')
              .fontSize(13).fontColor($r('app.color.yuqu_muted'))
          } else {
            Text('在此设备播放后，可下载本期供离线收听。').fontSize(13).fontColor($r('app.color.yuqu_muted'))
          }
        }
        Text('网络中断后会尝试从原位置续播。来电或耳机断开后请手动继续播放。').fontSize(13).fontColor($r('app.color.yuqu_muted'))
      }
      if (this.account.owner && this.account.mediaVersionId === this.viewState.mediaVersionId && this.viewState.cacheStatus !== 'idle') {
        Text(this.viewState.cacheStatus === 'ready' ? '本期已下载，可断网继续听' :
          this.viewState.cacheStatus === 'failed' ? '下载未完成，仍可在线收听' :
          `正在下载本期 ${this.viewState.cachePercent}% · 请保持联网`)
          .id('playback-cache-status').fontSize(13).fontColor($r('app.color.yuqu_muted'))
      }
    }.padding({ top: 10, bottom: 8 }).width('100%').alignItems(HorizontalAlign.Start)
      .border({ width: { bottom: 0.5 }, color: $r('app.color.yuqu_line') })
  }

  @Builder
  private readingActions() {
    if (this.account.readingMediaVersionId.length > 0) {
      Column({ space: 8 }) {
        Text(`正在阅读 · ${this.account.readingTitle}`).id('reading-title').fontSize(16).fontWeight(FontWeight.Medium)
        Text(this.account.readingArchived ? '音频已清理，文稿和对话仍可查看；选择片段或检索整期文稿提问。' : '查看这期文稿和对话，选择片段或检索整期文稿提问；当前播放保持不变。')
          .fontSize(12).fontColor($r('app.color.yuqu_muted'))
        ActionIcon({ glyph: 'returning', label: '返回当前节目', wide: true,
          controlId: 'reading-return',
          onInvoke: () => { AccountSync.getInstance().returnToCurrent(); } })
      }.padding(16).width('100%').alignItems(HorizontalAlign.Start).backgroundColor($r('app.color.yuqu_subtle')).borderRadius(16)
    }
    if (!this.account.transcriptOpen) {
      ActionIcon({ glyph: 'document', label: '查看文稿', wide: true,
        controlId: 'transcript-toggle',
        onInvoke: () => {
          this.showTranscript();
          if (this.readingPlayback(this.account)) this.resumeTranscriptFollow();
        } })
    }
  }

  @Builder
  private diagnosticPrompt(kind: string) {
    if (this.account.diagnosticKind !== kind) {
      Text(kind === 'playback' ? '本期播放遇到过问题，愿意上传日志帮助排查吗？' : '转写失败，愿意上传日志帮助排查吗？').fontSize(14)
      ActionIcon({ glyph: 'document', label: '查看待上传日志', available: this.account.diagnosticPhase !== 'sending',
        controlId: `diagnostic-open-${kind}`,
        onInvoke: () => { AccountSync.getInstance().previewDiagnostic(kind); } })
    } else if (this.account.diagnosticPhase === 'sent') {
      Text(`日志已上传，受理编号 ${this.account.diagnosticId}`).fontSize(14).copyOption(CopyOptions.LocalDevice).id(`diagnostic-receipt-${kind}`)
    } else {
      ForEach([this.account.diagnosticId], (reportId: string) => {
        this.diagnosticReview(kind, reportId)
      }, (reportId: string) => reportId)
    }
  }

  @Builder
  private diagnosticReview(kind: string, reportId: string) {
    Column({ space: 10 }) {
      Text('上传故障日志').fontSize(16).fontWeight(FontWeight.Medium)
      Text(`确认后会把以下内容发送至 ${this.account.baseUrl}，供维护人员排查这次故障。报告与当前账号关联，在线保留 14 天。`).fontSize(13)
      Text(this.account.diagnosticPreview).fontSize(13).copyOption(CopyOptions.LocalDevice).id(`diagnostic-preview-${kind}`)
      if (this.account.diagnosticError.length > 0) {
        Text(this.account.diagnosticError).fontSize(13).fontColor($r('app.color.yuqu_danger'))
      }
      Row({ space: 8 }) {
        ActionIcon({ glyph: 'close', label: '取消', available: this.account.diagnosticPhase !== 'sending',
          controlId: `diagnostic-cancel-${kind}`,
          onInvoke: () => { AccountSync.getInstance().cancelDiagnostic(reportId); } })
        ActionIcon({ glyph: this.account.diagnosticPhase === 'failed' ? 'retry' : 'upload', label: this.account.diagnosticPhase === 'sending' ? '正在上传…' :
          this.account.diagnosticPhase === 'failed' ? '重试上传' : '确认上传',
          pending: this.account.diagnosticPhase === 'sending',
          available: this.account.diagnosticPhase !== 'sending',
          controlId: `diagnostic-send-${kind}`,
          onInvoke: () => { void AccountSync.getInstance().submitDiagnostic(reportId); } })
      }
    }.width('100%').alignItems(HorizontalAlign.Start)
  }

  @Builder
  private locateChapterButton() {
    ActionIcon({ glyph: 'locate', label: '定位当前章',
      available: !this.account.stale && !this.dragging && !this.account.chaptersBusy && !this.account.busy,
      controlId: 'chapters-locate',
      onInvoke: () => { this.locateCurrentChapter(); } })
  }

  @Builder
  private transcriptToolbar() {
    if (this.account.selectedSegmentIds.length > 0) {
      Row({ space: 6 }) {
        Text(`已选 ${this.account.selectedSegmentIds.length} 句`).layoutWeight(1).fontSize(14).fontWeight(FontWeight.Medium)
        ActionIcon({ glyph: 'chat', label: '提问',
          controlId: 'selection-ask',
          onInvoke: () => { AccountSync.getInstance().askSelection(); this.showChat(); } })
        ActionIcon({ glyph: 'saved', label: '收藏', available: !this.account.savedBusy,
          controlId: 'selection-save',
          onInvoke: () => { void AccountSync.getInstance().saveSelection(); } })
        ActionIcon({ glyph: 'close', label: '取消',
          controlId: 'selection-cancel',
          onInvoke: () => { AccountSync.getInstance().clearSelection(); } })
      }.width('100%').padding({ left: 16, right: 16, top: 4, bottom: 4 })
    } else if ((this.readingPlayback(this.account) || this.account.chaptersOpen) && !this.account.summariesOpen &&
      !this.sentenceSearchOpen && !this.account.searchView) {
      Row({ space: 6 }) {
        if (this.readingPlayback(this.account)) {
          Text(`${this.account.playing ? '播放至' : '停在'} ${this.formatTime(this.account.positionMs)}`).fontSize(13).layoutWeight(1)
        }
        if (this.canLocateChapter()) this.locateChapterButton()
        if (!this.account.chaptersOpen) {
          ActionIcon({ glyph: 'follow', label: this.followTranscript ? '暂停文稿自动滚动' : '回到播放位置并跟读',
            active: this.followTranscript,
            controlId: 'transcript-follow',
            onInvoke: () => { if (this.followTranscript) this.pauseTranscriptFollow(); else this.resumeTranscriptFollow(); } })
        } else if (this.account.chapterContext === null &&
          ((this.account.chaptersPage?.chapters.length ?? 0) > 0 || !!this.account.chaptersQuery)) {
          ActionIcon({ glyph: 'search', label: '查找章节',
            controlId: 'chapters-find-shortcut',
            onInvoke: () => {
              this.chapterFocusId = ''; this.restoreChapterScroll = false;
              this.readerScroller.scrollTo({ xOffset: 0, yOffset: Math.max(0, this.chapterTopOffset - 12), animation: false });
              this.getUIContext().getFocusController().requestFocus('chapter-query');
            } })
        }
      }.width('100%').padding({ left: 16, right: 16, top: 4, bottom: 4 })
    }
  }

  @Builder
  private transcriptPanel() {
    Column({ space: 12 }) {
      Row({ space: 8 }) {
        Text(this.transcriptStatus()).id('transcript-status').fontSize(17).fontWeight(FontWeight.Medium).fontColor($r('app.color.yuqu_ink')).layoutWeight(1)
        if (this.account.transcriptJob !== null) {
          Text(this.account.transcriptJob.sourceLabel ?? '自动转写').fontSize(12).fontColor($r('app.color.yuqu_muted'))
        }
      }.width('100%')
      if (this.account.transcriptJob !== null) {
        if (this.account.transcriptJob.status !== 'ready') Text(`已处理至 ${this.formatTime(this.account.transcriptJob.completedMs)} / ${this.formatTime(this.account.transcriptJob.durationMs)}`)
          .id('transcript-progress').fontSize(13).fontColor($r('app.color.yuqu_muted'))
        if (this.account.transcriptJob.error !== null) {
          Text(this.account.transcriptJob.error).fontSize(13).fontColor($r('app.color.yuqu_danger'))
        }
        if (this.account.transcriptJob.status === 'failed' && !this.account.readingArchived) {
          ActionIcon({ glyph: 'retry', label: '重试转写', available: !this.account.transcriptBusy,
            controlId: 'transcript-retry',
            onInvoke: () => { void AccountSync.getInstance().refreshTranscript(true); } })
        }
        if (this.account.transcriptDiagnosticAvailable) {
          this.diagnosticPrompt('transcription')
        }
      }
      if (this.account.transcriptError.length > 0) {
        Text(this.account.transcriptError).id('transcript-error').fontSize(13).fontColor($r('app.color.yuqu_danger'))
        ActionIcon({ glyph: 'refresh', label: '重新读取文稿', available: !this.account.transcriptBusy,
          controlId: 'transcript-reload',
          onInvoke: () => { void AccountSync.getInstance().refreshTranscript(); } })
      }
      Row({ space: 6 }) {
        ActionIcon({ glyph: 'contents', label: this.account.chaptersOpen ? '收起章节' : '章节目录',
          active: this.account.chaptersOpen, wide: true,
          controlId: 'chapters-toggle',
          onInvoke: () => { this.toggleTranscriptTool('chapters'); } }).layoutWeight(1)
        ActionIcon({ glyph: 'summary', label: this.account.summariesOpen ? '收起总结' : '总结',
          active: this.account.summariesOpen, wide: true,
          controlId: 'summaries-toggle',
          onInvoke: () => { this.toggleTranscriptTool('summaries'); } }).layoutWeight(1)
        ActionIcon({ glyph: 'search', label: this.sentenceSearchOpen ? '收起搜索' : '搜索', active: this.sentenceSearchOpen,
          wide: true,
          controlId: 'transcript-search-toggle',
          onInvoke: () => { this.toggleTranscriptTool('search'); } }).layoutWeight(1)
      }.width('100%')
      if (this.account.chaptersOpen) {
        Column({ space: 10 }) {
          if (this.account.chapterContext === null) {
            Text(!this.readingAudioAvailable() || this.account.chaptersPage?.audioAvailable === false ?
              '音频已清理，仍可查看各章文稿。' : 'AI 按文稿分章。连播会接着听下一章，只听本章会在章末暂停。')
              .fontSize(12).fontColor($r('app.color.yuqu_muted'))
          }
          if (this.account.chaptersError.length > 0) {
            Text(this.account.chaptersError).id('chapters-error').fontSize(13).fontColor($r('app.color.yuqu_danger'))
            ActionIcon({ glyph: 'retry', label: '重试读取章节', available: !this.account.chaptersBusy,
              onInvoke: () => { void AccountSync.getInstance().refreshChapters(); } })
          }
          if (this.account.chapterContext !== null) {
            Text(`章节 · ${this.account.chapterContext.title}`).fontSize(16).fontWeight(FontWeight.Medium)
            Text('这里显示当前文稿，章节依据生成时的原文整理。').fontSize(12).fontColor($r('app.color.yuqu_muted'))
            if (this.account.transcriptLoaded && !this.account.transcriptBusy && this.account.transcriptError.length === 0 &&
              !this.account.transcriptSegments.some((segment: TranscriptSegment) => segment.id === this.account.chapterContext?.startSegmentId)) {
              Text('当前文稿未找到原章节起点，可返回目录查看章节范围。').fontSize(12).fontColor($r('app.color.yuqu_muted'))
            }
          } else {
            if (this.account.chaptersPage === null && this.account.chaptersError.length === 0) Text('正在读取章节…').fontSize(13)
            if (this.account.chaptersPage !== null) {
              if (this.account.chapterNotice.length > 0) {
                Text(this.account.chapterNotice).fontSize(13).fontColor($r('app.color.yuqu_muted'))
              }
              if (this.account.chaptersPage.document !== null) {
                if (this.account.chaptersPage.chapters.length > 0 || this.account.chaptersQuery.length > 0) {
                  Row({ space: 6 }) {
                    TextInput({ text: this.chapterInput, placeholder: '输入章号或标题' }).id('chapter-query')
                      .maxLength(80).layoutWeight(1).fontSize(14).enterKeyType(EnterKeyType.Search)
                      .onChange((value: string) => { this.chapterInput = value; })
                      .onSubmit(() => { this.searchChapters(this.chapterInput); })
                    ActionIcon({ glyph: 'search', label: '查找',
                      available: !this.account.chaptersBusy && (!!this.chapterInput.trim() || !!this.account.chaptersQuery),
                      controlId: 'chapter-find',
                      onInvoke: () => { this.searchChapters(this.chapterInput); } })
                    if (this.account.chaptersQuery.length > 0) {
                      ActionIcon({ glyph: 'close', label: '清除',
                        controlId: 'chapter-clear',
                        onInvoke: () => { this.searchChapters(''); } })
                    }
                  }.width('100%')
                }
                Text(this.account.chaptersPage.document.status === 'complete' ? this.chapterStatus() :
                  `${this.chapterStatus()} · ${this.account.chaptersPage.document.completedBatches}/${this.account.chaptersPage.document.totalBatches} 批`)
                  .id('chapters-status').fontSize(13).fontColor($r('app.color.yuqu_muted'))
                if (['queued','running'].includes(this.account.chaptersPage.document.status)) {
                  if (!this.account.chaptersPage.bridgeOnline) Text('章节生成服务暂未连接，任务会保留等待。').fontSize(12)
                  ActionIcon({ glyph: 'stop', label: '停止整理章节', available: !this.account.chaptersBusy,
                    onInvoke: () => { void AccountSync.getInstance().chapterAction('cancel'); } })
                }
                if (['failed','cancelled'].includes(this.account.chaptersPage.document.status)) {
                  ActionIcon({ glyph: 'retry', label: '继续整理章节', available: !this.account.chaptersBusy,
                    onInvoke: () => { void AccountSync.getInstance().chapterAction('retry'); } })
                }
              }
              if (this.account.chaptersPage.canGenerate) {
                ActionIcon({ glyph: 'generate', label: '生成章节', available: !this.account.chaptersBusy,
                  controlId: 'chapters-generate',
                  onInvoke: () => { void AccountSync.getInstance().chapterAction('generate'); } })
              } else if (this.account.chaptersPage.document === null) {
                Text('整期文稿完成后可生成章节。').fontSize(13).fontColor($r('app.color.yuqu_muted'))
              }
              if (this.account.chaptersCanPrevious || this.account.chaptersPage.nextAfter !== null) {
                Row({ space: 8 }) {
                  ActionIcon({ glyph: 'previous', label: '上一页章节',
                    available: !this.account.chaptersBusy && this.account.chaptersCanPrevious, wide: true,
                    onInvoke: () => { this.turnChapters(false); } }).layoutWeight(1)
                  ActionIcon({ glyph: 'next', label: '下一页章节',
                    available: !this.account.chaptersBusy && this.account.chaptersPage?.nextAfter !== null,
                    wide: true,
                    onInvoke: () => { this.turnChapters(true); } }).layoutWeight(1)
                }.width('100%')
              }
              ForEach(this.account.chaptersPage.chapters, (chapter: Chapter, index: number) => {
                Column({ space: 6 }) {
                  Text(`第 ${chapter.number ?? this.account.chaptersPageStart + index + 1} 章 · ${this.formatTime(chapter.startMs)}–${this.formatTime(chapter.endMs)}${this.chapterPlaying(chapter) ? (this.account.playing ? '   正在播放' : '   当前章') : ''}`)
                    .fontSize(12).fontColor(this.chapterPlaying(chapter) ? $r('app.color.yuqu_accent_ink') : $r('app.color.yuqu_muted'))
                  Text(chapter.title).fontSize(15).fontWeight(FontWeight.Medium).width('100%')
                  Row({ space: 6 }) {
                    if (this.readingAudioAvailable() && this.account.chaptersPage?.audioAvailable === true && chapter.endMs > chapter.startMs) {
                      ActionIcon({ glyph: 'continuous', label: '从本章连播' + '，' + chapter.title + '，' + this.formatTime(chapter.startMs),
                        primary: true, available: !this.account.busy, wide: true,
                        onInvoke: () => { void AccountSync.getInstance().takeover(this.account.readingMediaVersionId || this.account.mediaVersionId, chapter.startMs); } }).layoutWeight(1.18)
                      ActionIcon({ glyph: 'excerpt', label: '只听本章' + '，' + chapter.title + '，' + this.formatTime(chapter.startMs),
                        available: !this.account.busy, wide: true,
                        onInvoke: () => { void AccountSync.getInstance().playExcerpt(this.account.readingMediaVersionId || this.account.mediaVersionId, chapter.startMs, chapter.endMs); } }).layoutWeight(1)
                    } else if (chapter.endMs <= chapter.startMs) {
                      Text('无可播放时长').fontSize(12).fontColor($r('app.color.yuqu_muted')).layoutWeight(1.5)
                    }
                    ActionIcon({ glyph: 'document', label: '查看文稿' + '，' + chapter.title + '，' + this.formatTime(chapter.startMs),
                      wide: true,
                      onInvoke: () => { this.openChapterContext(chapter); } }).layoutWeight(1)
                  }.width('100%')
                }.width('100%').padding(10).borderRadius(10).alignItems(HorizontalAlign.Start)
                  .backgroundColor(this.chapterPlaying(chapter) ? $r('app.color.yuqu_accent_soft') : $r('app.color.yuqu_subtle'))
                  .onAreaChange((_old: Area, area: Area) => { this.alignChapter(chapter.id, area); })
              }, (chapter: Chapter) => `${chapter.id}:${chapter.number}:${chapter.title}:${chapter.endMs}:${this.account.chapterLocateRevision}`)
              if (this.account.chaptersCanPrevious || this.account.chaptersPage.nextAfter !== null) {
                Row({ space: 8 }) {
                  ActionIcon({ glyph: 'previous', label: '上一页章节',
                    available: !this.account.chaptersBusy && this.account.chaptersCanPrevious, wide: true,
                    onInvoke: () => { this.turnChapters(false); } }).layoutWeight(1)
                  ActionIcon({ glyph: 'next', label: '下一页章节',
                    available: !this.account.chaptersBusy && this.account.chaptersPage?.nextAfter !== null,
                    wide: true,
                    onInvoke: () => { this.turnChapters(true); } }).layoutWeight(1)
                }.width('100%')
              }
            }
          }
        }.width('100%').alignItems(HorizontalAlign.Start).onAreaChange((_oldArea: Area, area: Area) => {
          const top: number = (this.readerScroller.offset()?.yOffset ?? 0) + Number(area.globalPosition.y) - this.scrollWindowY;
          if (Number.isFinite(top)) this.chapterTopOffset = Math.max(0, top);
          if (this.focusChapterList && (this.account.chaptersPage !== null || this.account.chaptersError.length > 0)) {
            this.focusChapterList = false;
            this.readerScroller.scrollTo({ xOffset: 0, yOffset: Math.max(0, this.chapterTopOffset - 56), animation: false });
          } else if (this.restoreChapterScroll && this.account.chapterContext === null) {
            this.restoreChapterScroll = false;
            this.readerScroller.scrollTo({ xOffset: 0, yOffset: this.chapterScrollOffset, animation: false });
          }
        })
      }
      if (this.account.summariesOpen) {
        Column({ space: 10 }) {
          Text('分段与整期总结').fontSize(16).fontWeight(FontWeight.Medium)
          Text('总结依据生成时冻结的整期文稿；展开要点后才读取依据，便于逐条核对。').fontSize(12).fontColor($r('app.color.yuqu_muted'))
          if (this.account.summariesError.length > 0) {
            Text(this.account.summariesError).id('summaries-error').fontSize(13).fontColor($r('app.color.yuqu_danger'))
            ActionIcon({ glyph: 'retry', label: '重试读取总结', available: !this.account.summariesBusy,
              onInvoke: () => { void AccountSync.getInstance().refreshSummaries(); } })
          }
          if (this.account.summariesPage === null && this.account.summariesError.length === 0) Text('正在读取总结…').fontSize(13)
          if (this.account.summariesPage !== null) {
            if (this.account.summariesPage.document === null) {
              if (!this.account.summariesPage.canGenerate) Text('整期文稿完成后可生成总结。').fontSize(13).fontColor($r('app.color.yuqu_muted'))
            } else {
              Text(`${this.summaryStatus()} · 已完成 ${this.account.summariesPage.document.completedParts}/${this.account.summariesPage.document.totalParts} 段 · 任务 ${this.account.summariesPage.document.completedTasks}/${this.account.summariesPage.document.totalTasks}`)
                .id('summaries-status').fontSize(13)
              if (this.account.summariesPage.document.status === 'queued' || this.account.summariesPage.document.status === 'running') {
                if (!this.account.summariesPage.bridgeOnline) Text('总结服务暂未连接，任务会保留等待。').fontSize(12)
                ActionIcon({ glyph: 'stop', label: '停止整理总结', available: !this.account.summariesBusy,
                  onInvoke: () => { void AccountSync.getInstance().summaryAction('cancel'); } })
              }
              if (this.account.summariesPage.document.status === 'failed' || this.account.summariesPage.document.status === 'cancelled') {
                ActionIcon({ glyph: 'retry', label: '继续整理总结', available: !this.account.summariesBusy,
                  onInvoke: () => { void AccountSync.getInstance().summaryAction('retry'); } })
              }
            }
            if (this.account.summariesPage.canGenerate) {
              ActionIcon({ glyph: 'generate', label: this.account.summariesPage.document === null ? '生成总结' : '重新整理总结',
                available: !this.account.summariesBusy,
                controlId: 'summaries-generate',
                onInvoke: () => { void AccountSync.getInstance().summaryAction('generate'); } })
              if (this.account.summariesPage.document !== null) Text('可按主题重新完整整理，原总结记录保留。').fontSize(12).fontColor($r('app.color.yuqu_muted'))
            }
            if (this.account.summariesPage.overview !== null) {
              this.summaryOverview(this.account.summariesPage.overview)
            }
            if (this.account.summariesPage.topicOverview != null) {
              this.summaryTopics(this.account.summariesPage.topicOverview)
            }
            ForEach(this.account.summariesPage.parts, (part: SummaryPart) => {
              this.summaryPart(part)
            }, (part: SummaryPart) => `${part.id}:${part.index}:${part.endMs}`)
              if (this.account.summariesCanPrevious || this.account.summariesPage.nextAfter !== null) {
                Row({ space: 8 }) {
                  ActionIcon({ glyph: 'previous', label: '上一页总结',
                    available: !this.account.summariesBusy && this.account.summariesCanPrevious, wide: true,
                    onInvoke: () => { AccountSync.getInstance().previousSummaries(); } }).layoutWeight(1)
                  ActionIcon({ glyph: 'next', label: '下一页总结',
                    available: !this.account.summariesBusy && this.account.summariesPage?.nextAfter !== null,
                    wide: true,
                    onInvoke: () => { AccountSync.getInstance().nextSummaries(); } }).layoutWeight(1)
                }.width('100%')
              }
            if (!this.account.summariesPage.audioAvailable) Text('音频已清理，总结与冻结依据仍可阅读。').fontSize(12).fontColor($r('app.color.yuqu_muted'))
          }
        }.width('100%').alignItems(HorizontalAlign.Start).padding(10).backgroundColor($r('app.color.yuqu_surface')).borderRadius(10)
      }
      if (this.sentenceSearchOpen) {
        Row({ space: 8 }) {
          TextInput({ text: this.searchText, placeholder: '搜索本集文稿' }).id('transcript-search-input').layoutWeight(1)
            .enterKeyType(EnterKeyType.Search)
            .onChange((value: string) => { this.searchText = value; })
            .onSubmit(() => { this.searchSentences(); })
          ActionIcon({ glyph: 'search', label: this.account.searchBusy ? '搜索中' : '搜索', pending: this.account.searchBusy,
            available: !this.account.searchBusy && this.searchText.trim().length > 0,
            controlId: 'transcript-search',
            onInvoke: () => { this.searchSentences(); } })
        }.width('100%')
      }
      if (this.account.searchError.length > 0) Text(this.account.searchError).fontSize(12).fontColor($r('app.color.yuqu_danger'))
      if (this.account.searchView === 'context') {
        Text(`查看 ${this.formatTime(this.account.searchContextMs)} 附近的上下文`).fontSize(15).fontWeight(FontWeight.Medium)
        Text('这里显示当前文稿，原搜索结果与已固定原文仍保留。').fontSize(12).fontColor($r('app.color.yuqu_muted'))
        ActionIcon({ glyph: 'returning', label: '返回搜索结果',
          controlId: 'search-return',
          onInvoke: () => { this.returnToSearch(); } })
        if (this.account.transcriptLoaded && !this.account.transcriptBusy && this.account.transcriptError.length === 0 &&
          !this.account.transcriptSegments.some((segment: TranscriptSegment) => segment.id === this.account.searchContextId)) {
          Text('当前页未找到原命中片段，可返回搜索结果查看保存时的原文。').fontSize(13).fontColor($r('app.color.yuqu_muted'))
        }
      }
      if (this.account.searchView === 'results') {
        Column({ space: 12 }) {
        Text(`搜索“${this.account.searchQuery}” · 已显示 ${this.account.searchResults.length} 处 · 截至 ${this.formatTime(this.account.searchThroughMs)}`).fontSize(12)
        ActionIcon({ glyph: 'back', label: '返回文稿',
          onInvoke: () => { this.closeSearch(); } })
        if (!this.account.searchBusy && this.account.searchResults.length === 0 && this.account.searchError.length === 0) Text('没有找到匹配片段').fontSize(13)
        ForEach(this.account.searchResults, (result: SearchResult) => {
          Column({ space: 6 }) {
            Text(`${this.formatTime(result.startMs)}–${this.formatTime(result.endMs)}`).fontSize(12)
            Text() {
              ForEach(this.highlighted(result), (piece: TextPiece) => {
                Span(piece.text).fontColor(piece.marked ? $r('app.color.yuqu_accent_ink') : $r('app.color.yuqu_ink'))
                  .fontWeight(piece.marked ? FontWeight.Bold : FontWeight.Normal)
              })
            }.fontSize(14).width('100%')
            Row({ space: 6 }) {
              ActionIcon({ glyph: 'context', label: '上下文', wide: true,
                onInvoke: () => { this.openSearchContext(result); } }).layoutWeight(1)
              ActionIcon({ glyph: 'chat', label: '问这段', wide: true,
                onInvoke: () => { AccountSync.getInstance().askSearchResult(result); this.showChat(); } }).layoutWeight(1)
              ActionIcon({ glyph: 'saved', label: '收藏', available: !this.account.savedBusy, wide: true,
                onInvoke: () => { void AccountSync.getInstance().saveSearchResult(result); } }).layoutWeight(1)
            }.width('100%')
            ActionIcon({ glyph: 'play', label: '回听这一段', available: !this.account.busy && !this.account.readingArchived,
              onInvoke: () => { void AccountSync.getInstance().playExcerpt(this.account.readingMediaVersionId || this.account.mediaVersionId, result.startMs, result.endMs); } })
          }.padding(10).width('100%').backgroundColor($r('app.color.yuqu_subtle')).borderRadius(8)
        }, (result: SearchResult) => `${result.id}:${result.text}`)
        if (this.account.searchCanNext) ActionIcon({ glyph: 'collapse', label: '更多搜索结果', available: !this.account.searchBusy, wide: true,
          onInvoke: () => { void AccountSync.getInstance().searchTranscript(this.account.searchQuery, true); } })
        }.width('100%').alignItems(HorizontalAlign.Start).onAreaChange(() => {
          if (this.restoreSearchScroll && this.account.searchView === 'results') {
            this.restoreSearchScroll = false;
            this.readerScroller.scrollTo({ xOffset: 0, yOffset: this.searchScrollOffset, animation: false });
          }
        })
      }
      if (this.account.searchView !== 'results') {
      if (this.account.savedError.length > 0) Text(this.account.savedError).fontSize(12).fontColor($r('app.color.yuqu_danger'))
      if (this.account.transcriptSegments.length > 0) {
        Text(this.readingAudioAvailable() ? '点句播放 · 长按后上下拖动可多选' : '长按一句，上下拖动可多选')
          .fontSize(12).fontColor($r('app.color.yuqu_muted'))
        TranscriptSentences({
          segments: this.account.transcriptSegments, selectedIds: this.account.selectedSegmentIds, activeId: this.activeSentenceId,
          searchId: this.account.searchContextId, chapterId: this.account.chapterContext?.startSegmentId ?? '',
          contextRevision: this.account.searchContextRevision + this.account.chapterContextRevision,
          canPlay: !this.account.busy && this.readingAudioAvailable(),
          onPlay: (id: string) => { void this.playSentence(id); },
          onSelect: (anchor: string, end: string) => { this.selectSentenceRange(anchor, end); },
          onToggle: (id: string) => { this.tapSelectedSentence(id); },
          onDrag: (active: boolean) => { this.draggingSelection = active; },
          onRowArea: (id: string, area: Area) => { this.recordSentenceArea(id, area); },
          viewportTop: () => this.scrollWindowY, viewportHeight: () => this.scrollWindowHeight,
          scrollOffset: () => this.readerScroller.offset()?.yOffset ?? 0,
          onEdgeScroll: (dy: number) => { this.readerScroller.scrollBy(0, dy); }
        })
      }
      if (this.account.transcriptLoaded && this.account.transcriptJob !== null && this.account.transcriptSegments.length === 0) {
        Text(this.account.transcriptJob.status === 'ready' ||
          this.account.transcriptJob.completedMs > (this.account.transcriptPageCursor + 1) * 30000 ?
          '这一页暂无独立文稿片段，可查看前后文。' : '这一段还没有文稿，转写完成后会自动更新。')
          .fontSize(13).fontColor($r('app.color.yuqu_muted'))
      }
      if (this.account.transcriptJob !== null) {
        Row({ space: 8 }) {
          if (this.account.readingMediaVersionId && this.account.readingMediaVersionId !== this.account.mediaVersionId &&
            this.account.transcriptCanPrevious) {
            ActionIcon({ glyph: 'earlier', label: '从头查看', available: !this.account.transcriptBusy,
              controlId: 'transcript-current',
              onInvoke: () => { AccountSync.getInstance().transcriptNearCurrent(); } })
          }
          ActionIcon({ glyph: 'previous', label: '上一段',
            available: !this.account.transcriptBusy && this.account.transcriptCanPrevious, wide: true,
            controlId: 'transcript-previous',
            onInvoke: () => { this.pauseTranscriptFollow(); AccountSync.getInstance().previousTranscriptPage(); } }).layoutWeight(1)
          ActionIcon({ glyph: 'next', label: '下一段',
            available: !this.account.transcriptBusy && this.account.transcriptCanNext, wide: true,
            controlId: 'transcript-next',
            onInvoke: () => { this.pauseTranscriptFollow(); AccountSync.getInstance().nextTranscriptPage(); } }).layoutWeight(1)
        }.width('100%')
        Text(`从 ${this.formatTime(Math.max(0, this.account.transcriptPageCursor + 1) * 30000)} 开始${this.account.transcriptBusy ? ' · 更新中' : ''}`)
          .fontSize(12).fontColor($r('app.color.yuqu_muted'))
      }
      }
    }.width('100%').alignItems(HorizontalAlign.Start)
  }

  @Builder
  private savedList() {
    Column({ space: 12 }) {
      Row({ space: 8 }) {
        ActionIcon({ glyph: 'collection', label: '全部收藏', active: !this.account.savedThisEpisode,
          available: this.editingSaved.length === 0, wide: true,
          onInvoke: () => { AccountSync.getInstance().setSavedOpen(true, false); } }).layoutWeight(1)
        ActionIcon({ glyph: 'saved', label: '本集收藏', active: this.account.savedThisEpisode,
          available: this.editingSaved.length === 0, wide: true,
          onInvoke: () => { AccountSync.getInstance().setSavedOpen(true, true); } }).layoutWeight(1)
        ActionIcon({ glyph: 'refresh', label: '刷新', available: !this.account.savedBusy && this.editingSaved.length === 0,
          wide: true,
          onInvoke: () => { void AccountSync.getInstance().refreshSaved(false, true); } }).layoutWeight(1)
      }.width('100%')
      if (this.account.savedError.length > 0) Text(this.account.savedError).fontColor($r('app.color.yuqu_danger')).fontSize(13)
      if (this.account.savedBusy) Text('正在更新收藏…').fontSize(13)
      if (!this.account.savedBusy && !this.account.savedError && this.account.savedItems.length === 0) Text('听到喜欢的内容，可以收藏刚才的片段。').fontSize(14)
      if (this.editingSaved.length > 0 && !this.hasEditingSavedItem()) {
        this.savedNoteEditor()
      }
      ForEach(this.account.savedItems, (item: SavedItem) => {
        Column({ space: 8 }) {
          Text(`${item.source.kind === 'playback-moment' ? '记下刚才' : item.kind === 'answer' ? '回答' : '文稿片段'} · ${item.mediaTitle}`).fontSize(15).fontWeight(FontWeight.Medium)
          if (item.source.kind === 'playback-moment') {
            Text(`${this.formatTime(item.source.positionMs ?? 0)}${item.content.segments.length === 0 ? ' · 仅时间标记' : ''}`)
              .fontSize(14).fontColor($r('app.color.yuqu_accent_ink'))
          }
          if (item.content.question !== undefined) Text(item.content.question).fontSize(14).fontColor($r('app.color.yuqu_muted'))
          if (item.content.text.length > 0) Text(item.content.text).fontSize(16).lineHeight('26fp').fontColor($r('app.color.yuqu_ink')).width('100%')
          if (item.note.length > 0) Text(`我的备注：${item.note}`).fontSize(13).fontColor($r('app.color.yuqu_muted'))
          if (this.editingSaved === item.id) {
            this.savedNoteEditor()
          }
          ActionIcon({ glyph: 'edit', label: (item.note.length > 0 ? '编辑备注' : '添加备注') + '，' + item.mediaTitle,
            available: !this.account.savedBusy && this.editingSaved.length === 0,
            onInvoke: () => { this.beginNote(item); } })
          if (item.source.kind === 'playback-moment' && item.audioAvailable && (item.source.positionMs ?? 0) > 0) {
            ActionIcon({ glyph: 'play', label: ('回听刚才') + '，' + item.mediaTitle, available: !this.account.busy,
              onInvoke: () => { void AccountSync.getInstance().replaySavedMoment(item); } })
          }
          Row({ space: 8 }) {
            ActionIcon({ glyph: 'locate', label: (this.locatingSaved === item.id ? '正在定位…' : '回到来源') + '，' + item.mediaTitle,
              pending: this.locatingSaved === item.id, available: !this.locatingSaved && !this.account.savedBusy,
              wide: true,
              onInvoke: () => { void this.openSaved(item); } }).layoutWeight(1)
            ActionIcon({ glyph: 'delete', label: ('删除收藏') + '，' + item.mediaTitle, available: !this.account.savedBusy,
              wide: true,
              onInvoke: () => { this.confirmSavedRemoval(item); } }).layoutWeight(1)
          }.width('100%')
          if (!item.audioAvailable) Text('音频已清理，收藏与备注仍可阅读').fontSize(12).fontColor($r('app.color.yuqu_muted'))
        }.padding({ top: 8, bottom: 12 }).width('100%').alignItems(HorizontalAlign.Start)
          .border({ width: { bottom: 0.5 }, color: $r('app.color.yuqu_line') })
      }, (item: SavedItem) => `${item.id}:${item.updatedAt}:${item.audioAvailable}:${this.editingSaved === item.id}:${this.account.savedBusy}`)
      if (this.account.savedCanNext) ActionIcon({ glyph: 'collapse', label: '更多收藏', available: !this.account.savedBusy, wide: true,
          onInvoke: () => { void AccountSync.getInstance().refreshSaved(true); } })
    }.width('100%').alignItems(HorizontalAlign.Start)
  }

  @Builder
  private rememberMomentButton() {
    ActionIcon({ glyph: this.account.momentButtonLabel === '重试记下' ? 'retry' : 'moment', label: this.account.momentButtonLabel + '，' + (this.account.momentButtonLabel === '重试记下' ?
        this.account.momentFeedback : this.account.title + '，' + this.formatTime(this.account.positionMs)),
      available: this.account.canRememberMoment && !this.dragging,
      controlId: 'remember-moment',
      onInvoke: () => { void AccountSync.getInstance().rememberMoment(this.account.mediaVersionId, this.account.momentButtonLabel === '重试记下'); } })
  }

  @Builder
  private miniPlayer() {
    Column({ space: 2 }) {
      if (this.account.replayReturnLabel.length > 0) this.replayActions()
      Row({ space: 10 }) {
        Column({ space: 2 }) {
          Text(this.account.title).fontSize(13).maxLines(1).textOverflow({ overflow: TextOverflow.Ellipsis })
          Text(`${this.formatTime(this.account.positionMs)} / ${this.formatTime(this.account.durationMs)} · ${this.account.loggedIn && !this.account.owner ? '跟随 · 本机静音' : '本机播放'}`).fontSize(12).fontColor($r('app.color.yuqu_muted'))
        }.layoutWeight(1).alignItems(HorizontalAlign.Start)
        this.rememberMomentButton()
        if (this.account.loggedIn && !this.account.owner) {
          ActionIcon({ glyph: 'device', label: '本机播放',
            available: !this.account.busy && this.account.audioAvailable && !!this.account.mediaVersionId,
            controlId: 'mini-takeover',
            onInvoke: () => { void AccountSync.getInstance().takeover(); } })
        } else {
          ActionIcon({ glyph: this.viewState.recovering ? 'close' : this.canRetryPlayback() ? 'retry' : this.viewState.playerState === 'playing' ? 'pause' : 'play', label: this.playbackActionLabel(),
            available: this.viewState.recovering || this.canControl() || this.canRetryPlayback(),
            controlId: 'mini-play-toggle',
            onInvoke: () => { this.togglePlayback(); } })
        }
      }.width('100%')
      if (this.account.momentFeedback.length > 0) Text(this.account.momentFeedback).fontSize(12)
        .fontColor($r('app.color.yuqu_muted')).width('100%')
    }.padding({ left: 16, right: 16, top: 4, bottom: 4 }).width('100%').backgroundColor($r('app.color.yuqu_surface'))
  }

  @Builder
  private replayActions() {
    Row({ space: 8 }) {
      Text(this.account.replayReturnLabel.replace('在本机返回 ', '')).fontSize(14).fontColor($r('app.color.yuqu_muted'))
      ActionIcon({ glyph: 'returning', label: this.account.replayReturnLabel, available: !this.account.busy,
        wide: true,
        controlId: 'replay-return',
        onInvoke: () => { void AccountSync.getInstance().returnFromReplay(); } }).layoutWeight(1)
      ActionIcon({ glyph: 'continuous', label: '继续听', available: this.canControl(),
        controlId: 'replay-continue',
        onInvoke: () => { void AccountSync.getInstance().continueReplay(); } })
    }.width('100%')
  }

  @Builder
  private chatHistory() {
    Column({ space: 14 }) {
      Text(this.account.readingMediaVersionId.length > 0 ? `阅读《${this.account.readingTitle}》 · ${this.formatTime(this.account.contentDurationMs)}` :
        `${this.formatTime(this.account.contentPositionMs)} / ${this.formatTime(this.account.contentDurationMs)} · ${this.account.playing ? '正在收听' : '已暂停'}`)
        .id('chat-playback-position').fontSize(13).fontColor($r('app.color.yuqu_muted'))
      Text(!this.account.chatLoaded ? (this.account.chatError ? '对话未载入' : '正在读取对话…') : this.account.chatBridgeOnline ?
        'AI 已连接' : 'AI 暂未连接，问题会排队等待').id('chat-connection').fontSize(13).fontColor($r('app.color.yuqu_muted'))
      if (this.account.chatCanEarlier || !this.account.chatIsLatest) {
        Row({ space: 8 }) {
          ActionIcon({ glyph: 'earlier', label: '更早记录', available: !this.account.chatBusy && this.account.chatCanEarlier,
            wide: true,
            controlId: 'chat-earlier',
            onInvoke: () => { this.chatScrollTarget = 'earlier'; AccountSync.getInstance().earlierChat(); } }).layoutWeight(1)
          ActionIcon({ glyph: 'latest', label: '最新记录', available: !this.account.chatBusy && !this.account.chatIsLatest,
            wide: true,
            controlId: 'chat-latest',
            onInvoke: () => { this.chatScrollTarget = 'latest'; AccountSync.getInstance().latestChat(); } }).layoutWeight(1)
        }.width('100%')
      }
      if (this.account.chatLoaded && this.account.chatTurns.length === 0) {
        Text(this.account.readingMediaVersionId ? '选中文稿片段或检索整期文稿后提问。' : '回答会参考提问时的播放位置和已有文稿。').fontSize(14).fontColor($r('app.color.yuqu_muted'))
      }
      ForEach(this.account.chatTurns, (turn: ChatTurn) => {
        Column({ space: 10 }) {
          Column({ space: 5 }) {
            Text(turn.scope === 'retrieval' ? `你 · ${this.chatScope(turn.scope)}` : `你 · ${this.formatTime(turn.positionMs)} · ${this.chatScope(turn.scope)}`).fontSize(12).fontColor($r('app.color.yuqu_muted'))
            if (turn.scope === 'retrieval' && turn.retrieval !== undefined && turn.retrieval !== null) {
              Text(this.chatRetrievalMeta(turn)).fontSize(12).fontColor($r('app.color.yuqu_muted'))
            }
            Text(turn.question).copyOption(CopyOptions.InApp).fontColor($r('app.color.yuqu_ink')).fontSize(16).lineHeight('25fp').width('100%')
          }.padding(14).width('100%').alignItems(HorizontalAlign.Start).backgroundColor($r('app.color.yuqu_accent_soft')).borderRadius(10)
          Text(`AI · ${this.chatStatus(turn.status)}`).fontSize(12).fontColor($r('app.color.yuqu_muted'))
          if (turn.answer.length > 0) {
            Text() {
              ForEach(this.answerPieces(turn), (piece: TextPiece) => {
                Span(piece.text).fontColor(piece.marked ? $r('app.color.yuqu_accent_ink') : $r('app.color.yuqu_ink'))
                  .onClick(() => { if (piece.marked) this.showCitations(turn, piece.text); })
              })
            }.copyOption(CopyOptions.InApp).lineHeight('27fp').id(`chat-answer-${turn.id}`).fontSize(16).width('100%')
          } else if (turn.status === 'queued' || turn.status === 'running') {
            Text(turn.status === 'queued' ? '问题已保存，等待开始回答。' : '正在根据文稿整理回答…').fontSize(13).fontColor($r('app.color.yuqu_muted'))
          }
          if (turn.status === 'complete') {
            Row({ space: 8 }) {
              if (!this.chatRetrievalNoEvidence(turn)) {
                ActionIcon({ glyph: 'chat', label: '继续问这个话题', available: !this.account.chatBusy && !this.account.chatUnconfirmed,
                  wide: true,
                  onInvoke: () => { AccountSync.getInstance().followTurn(turn.id); } }).layoutWeight(1)
              } else {
                ActionIcon({ glyph: 'search', label: '重新检索整期文稿',
                  available: !this.account.chatBusy && !this.account.chatUnconfirmed, wide: true,
                  onInvoke: () => { AccountSync.getInstance().askRetrieval(); } }).layoutWeight(1)
              }
              ActionIcon({ glyph: 'saved', label: '收藏回答', available: !this.account.savedBusy, wide: true,
                onInvoke: () => { void AccountSync.getInstance().saveAnswer(turn.id); } }).layoutWeight(1)
            }.width('100%')
          }
          if (turn.error !== null) Text(turn.error).fontSize(13).fontColor($r('app.color.yuqu_danger'))
          if (turn.citations.length > 0) {
            ActionIcon({ glyph: 'quote', label: this.expandedChatTurn === turn.id ? '收起引用' : `查看引用原文（${turn.citations.length}）`,
              active: this.expandedChatTurn === turn.id,
              controlId: `chat-citations-${turn.id}`,
              onInvoke: () => {
                if (turn.citations.length > 2 || turn.citations.some((item: ChatCitation) => item.text.length > 160)) {
                  this.showCitations(turn);
                } else { this.expandedChatTurn = this.expandedChatTurn === turn.id ? '' : turn.id; }
              } })
            if (this.expandedChatTurn === turn.id) {
              ForEach(turn.citations, (citation: ChatCitation) => {
                this.citationCard(turn, citation)
              }, (citation: ChatCitation) => citation.id)
            }
          }
          if (turn.status === 'queued' || turn.status === 'running') {
            ActionIcon({ glyph: 'stop', label: '取消回答', available: !this.account.chatBusy,
              controlId: `chat-cancel-${turn.id}`,
              onInvoke: () => { void AccountSync.getInstance().cancelChat(turn.id); } })
          }
          if (turn.status === 'failed') {
            ActionIcon({ glyph: 'retry', label: '重试回答',
              available: !this.account.chatBusy && !this.account.chatActive && this.account.chatIsLatest,
              controlId: `chat-retry-${turn.id}`,
              onInvoke: () => { void AccountSync.getInstance().retryChat(turn.id); } })
          }
        }.width('100%').alignItems(HorizontalAlign.Start).padding({ top: 8, bottom: 8 })
      }, (turn: ChatTurn) => `${turn.id}:${turn.status}:${turn.scope}:${turn.answer.length}:${turn.citations.length}:${turn.error ?? ''}:${turn.retrieval?.status ?? ''}:${turn.retrieval?.selectedSegments ?? 0}:${turn.retrieval?.totalSegments ?? 0}:${turn.retrieval?.snapshot.throughMs ?? 0}:${this.expandedChatTurn === turn.id}:${this.account.chatBusy}:${this.account.chatActive}:${this.account.chatIsLatest}:${this.account.busy}:${this.account.chatAudioAvailable}`)
      if (this.account.chatError.length > 0) {
        if (!this.account.chatLoaded) {
          ActionIcon({ glyph: 'refresh', label: '重新读取对话',
            controlId: 'chat-reload',
            onInvoke: () => { void AccountSync.getInstance().refreshChat(); } })
        }
        Text(this.account.chatError).id('chat-error').fontSize(13).fontColor($r('app.color.yuqu_danger'))
      }
      if (!this.account.chatIsLatest) {
        Text('正在查看更早记录，回到最新记录后可继续提问。').fontSize(12).fontColor($r('app.color.yuqu_muted'))
      }
      if (this.account.savedError.length > 0) Text(this.account.savedError).fontSize(12).fontColor($r('app.color.yuqu_danger'))
    }.padding(16).width('100%').alignItems(HorizontalAlign.Start)
      .onAreaChange(() => {
        if (this.chatScrollTarget.length > 0 && this.account.chatLoaded && this.account.chatTurns.length > 0) {
          const end: boolean = this.chatScrollTarget === 'latest';
          this.chatScrollTarget = ''; this.chatScroller.scrollEdge(end ? Edge.Bottom : Edge.Top);
        }
      })
  }

  @Builder
  private citationSheet() {
    Scroll() {
      Column({ space: 12 }) {
        ForEach(this.account.chatTurns.filter((turn: ChatTurn) => turn.id === this.citationTurnId), (turn: ChatTurn) => {
          ForEach(turn.citations.filter((citation: ChatCitation) => this.citationFilter.length === 0 ||
            this.citationFilter.includes(citation.id)), (citation: ChatCitation) => {
            this.citationCard(turn, citation)
          }, (citation: ChatCitation) => citation.id)
          if (this.citationFilter.length > 0 && this.citationFilter.length < turn.citations.length) {
            ActionIcon({ glyph: 'quote', label: '查看全部引用',
              onInvoke: () => { this.citationFilter = []; } })
          }
        }, (turn: ChatTurn) => turn.id)
      }.padding(16).width('100%').alignItems(HorizontalAlign.Start)
    }.align(Alignment.TopStart).width('100%').height('100%')
  }

  @Builder
  private citationCard(turn: ChatTurn, citation: ChatCitation) {
    Column({ space: 4 }) {
      Text(`[${citation.id}] ${this.formatTime(citation.startMs)}–${this.formatTime(citation.endMs)}`)
        .fontSize(12).fontColor($r('app.color.yuqu_muted'))
      Text(citation.text).copyOption(CopyOptions.InApp).lineHeight(22).fontSize(14).width('100%')
      Row({ space: 6 }) {
        ActionIcon({ glyph: 'context', label: '查看上下文', wide: true,
          onInvoke: () => { void AccountSync.getInstance().showContext(citation.startMs); this.showTranscript(); } }).layoutWeight(1)
        ActionIcon({ glyph: 'chat', label: '问这段', available: !this.account.chatBusy && !this.account.chatUnconfirmed,
          wide: true,
          onInvoke: () => { this.citationSheetOpen = false; AccountSync.getInstance().askCitation(turn.id, citation.id); } }).layoutWeight(1)
      }.width('100%')
      ActionIcon({ glyph: 'play', label: '回听这一段', available: !this.account.busy && this.account.chatAudioAvailable,
        controlId: `chat-replay-${turn.id}-${citation.id}`,
        onInvoke: () => { this.citationSheetOpen = false; void AccountSync.getInstance().playCitation(turn.id, citation.id); } })
      if (!this.account.chatAudioAvailable) {
        Text('音频已清理或状态未确认，仍可查看原文').fontSize(12).fontColor($r('app.color.yuqu_muted'))
      }
    }.padding(10).width('100%').alignItems(HorizontalAlign.Start).backgroundColor($r('app.color.yuqu_accent_soft')).border({ width: { left: 2 }, color: $r('app.color.yuqu_accent') }).borderRadius(8)
  }

  @Builder
  private chatOptions() {
    Scroll() {
      Column({ space: 12 }) {
        if (this.account.readingMediaVersionId.length > 0) {
          ActionIcon({ glyph: 'returning', label: '回到当前播放节目提问', available: !this.account.chatBusy,
            onInvoke: () => { this.chatOptionsOpen = false; AccountSync.getInstance().askNow(); } })
        } else {
          if (this.account.chatDraft.length > 0) {
            Text('已保留输入内容。清空后可填入快捷问题。').fontSize(13).fontColor($r('app.color.yuqu_muted'))
          }
          Text('范围 · ' + this.chatScope(this.account.chatScope)).fontSize(13).fontColor($r('app.color.yuqu_muted'))
          Row({ space: 6 }) {
            ForEach(['near', 'until', 'all'], (scope: string) => {
              ActionIcon({ glyph: scope === 'near' ? 'context' : scope === 'until' ? 'until' : 'all', label: this.chatScope(scope),
                active: this.account.chatScope === scope, available: !this.account.chatBusy, wide: true,
                controlId: `chat-scope-${scope}`,
                onInvoke: () => { this.chatOptionsOpen = false; AccountSync.getInstance().setChatScope(scope); } }).layoutWeight(1)
            }, (scope: string) => `${scope}:${this.account.chatScope}:${this.account.chatBusy}`)
          }.width('100%')
          Row({ space: 6 }) {
            ActionIcon({ glyph: 'explain', label: '解释刚才',
              available: !this.account.chatBusy && !this.account.chatDraft.length, wide: true,
              onInvoke: () => { this.chatOptionsOpen = false; AccountSync.getInstance().askNow('刚才这段是什么意思？'); } }).layoutWeight(1)
            ActionIcon({ glyph: 'summary', label: '概括刚才',
              available: !this.account.chatBusy && !this.account.chatDraft.length, wide: true,
              onInvoke: () => { this.chatOptionsOpen = false; AccountSync.getInstance().askNow('请概括刚才这段的要点。'); } }).layoutWeight(1)
            ActionIcon({ glyph: 'moment', label: '问现在听到的', available: !this.account.chatBusy, wide: true,
              onInvoke: () => { this.chatOptionsOpen = false; AccountSync.getInstance().askNow(); } }).layoutWeight(1)
          }.width('100%')
        }
        ActionIcon({ glyph: 'search', label: '检索整期文稿', available: !this.account.chatBusy, wide: true,
          controlId: 'chat-retrieval',
          onInvoke: () => { this.chatOptionsOpen = false; AccountSync.getInstance().askRetrieval(); } })
        if (!this.account.chatRetrievalOnline) {
          Text('整期检索 AI 暂未连接，有相关原文的问题会排队等待。').fontSize(12).fontColor($r('app.color.yuqu_muted')).width('100%')
        }
      }.alignItems(HorizontalAlign.Start).padding(18).width('100%')
    }.align(Alignment.TopStart).width('100%')
  }

  @Builder
  private chatComposer() {
    Column({ space: 4 }) {
      Row({ space: 8 }) {
        Text(this.account.chatAnchorLabel.length > 0 ? this.account.chatAnchorLabel :
          this.account.readingMediaVersionId.length > 0 ? '独立阅读：选择片段或检索整期文稿后提问' : '开始输入时固定当前位置').id('chat-anchor').fontSize(13).fontColor($r('app.color.yuqu_muted')).layoutWeight(1)
        ActionIcon({ glyph: 'settings', label: '提问方式', active: this.chatOptionsOpen,
          available: !this.account.chatBusy && !this.account.chatUnconfirmed,
          controlId: 'chat-options',
          onInvoke: () => { this.chatOptionsOpen = true; } })
          .bindSheet($$this.chatOptionsOpen, this.chatOptions(), { height: SheetSize.MEDIUM, dragBar: true,
            showClose: true, title: { title: '提问方式' }, backgroundColor: $r('app.color.yuqu_surface') })
      }.width('100%')
      Row({ space: 8 }) {
        TextArea({ text: this.account.chatDraft, placeholder: '刚才这段是什么意思？' }).id('chat-question')
          .maxLength(2000).maxLines(3).constraintSize({ minHeight: 44, maxHeight: 88 }).layoutWeight(1)
          .backgroundColor($r('app.color.yuqu_subtle')).borderRadius(14).padding({ left: 12, right: 12, top: 10, bottom: 10 })
          .border({ width: 1, color: this.inputFocused ? $r('app.color.yuqu_accent') : $r('app.color.yuqu_line') })
          .onFocus(() => { this.followComposerResize = this.chatScroller.isAtEnd(); this.inputFocused = true; })
          .onBlur(() => { this.inputFocused = false; this.followComposerResize = false; })
          .enabled(!this.account.chatBusy && this.account.chatIsLatest && !this.account.chatUnconfirmed)
          .onChange((value: string) => { AccountSync.getInstance().setChatDraft(value); })
        ActionIcon({ glyph: this.account.chatUnconfirmed ? 'retry' : 'send', label: this.account.chatBusy ? '提交中…' : this.account.chatUnconfirmed ? '重新确认发送' : '发送',
          primary: true, pending: this.account.chatBusy, available: this.account.chatCanSend,
          controlId: 'chat-send',
          onInvoke: () => { void AccountSync.getInstance().sendChat(); } })
      }.width('100%')
      if (this.account.chatUnconfirmed) {
        Row({ space: 6 }) {
          Text('上次发送未确认。重试沿用原问题和范围，改写后将作为新问题发送。')
            .fontSize(12).fontColor($r('app.color.yuqu_muted')).layoutWeight(1)
          ActionIcon({ glyph: 'edit', label: '改写问题', available: !this.account.chatBusy && this.account.chatIsLatest,
            controlId: 'chat-edit-unconfirmed',
            onInvoke: () => { AccountSync.getInstance().editUnconfirmed(); } })
        }.width('100%')
      } else if (this.account.chatActive) {
        Text('当前回答完成或取消后，可以继续提问。').fontSize(12).fontColor($r('app.color.yuqu_muted'))
      }
    }.padding({ left: 14, right: 14, top: 4, bottom: 8 }).width('100%').alignItems(HorizontalAlign.Start)
      .backgroundColor($r('app.color.yuqu_surface')).border({ width: { top: 0.5 }, color: $r('app.color.yuqu_line') })
  }

  @Builder
  private libraryTab(section: string, title: string, id: string) {
    ActionIcon({ glyph: section === 'library' ? 'episodes' : section === 'books' ? 'book' : 'saved', label: title,
      active: this.section === section, wide: true,
      controlId: id,
      onInvoke: () => { if (this.section !== section) this.switchSection(section); } }).layoutWeight(1)
  }

  @Builder
  private libraryTabs() {
    Row() {
      this.libraryTab('library', '节目', 'library-episodes')
      this.libraryTab('books', '书籍', 'library-books')
      this.libraryTab('saved', '收藏', 'library-saved')
    }.width('100%').padding({ left: 16, right: 16, top: 2, bottom: 6 })
      .accessibilityRole(AccessibilityRoleType.TAB_BAR)
  }

  @Builder
  private libraryList() {
    Column({ space: 18 }) {
      Row({ space: 12 }) {
        if (this.account.libraryUsage !== null) {
          Column({ space: 5 }) {
            Text(`已用 ${this.formatBytes(this.account.libraryUsage.usedBytes)} / ${this.formatBytes(this.account.libraryUsage.limitBytes)} · ${this.account.libraryUsage.itemCount}/${this.account.libraryUsage.itemLimit} 期资料`)
              .id('library-usage').fontSize(12).fontColor($r('app.color.yuqu_muted'))
            if (this.account.libraryUsage.reservedBytes > 0 || this.account.libraryUsage.reclaimingBytes > 0) {
              Text(`下载预留 ${this.formatBytes(this.account.libraryUsage.reservedBytes)} · 待回收 ${this.formatBytes(this.account.libraryUsage.reclaimingBytes)}`)
                .id('library-reclaiming').fontSize(12).fontColor($r('app.color.yuqu_muted'))
            }
          }.layoutWeight(1).alignItems(HorizontalAlign.Start)
        } else {
          Blank().layoutWeight(1)
        }
        ActionIcon({ glyph: 'add', label: '添加音频、播客、B 站或抖音资料',
          primary: true,
          controlId: 'library-toggle',
          onInvoke: () => {
            this.importOpen = true;
          } })
          .bindSheet($$this.importOpen, this.libraryImportSheet(), {
            height: SheetSize.LARGE,
            dragBar: true,
            showClose: true,
            backgroundColor: $r('app.color.yuqu_surface'),
            title: { title: '添加资料', subtitle: '音频、播客、B 站与抖音' }
          })
      }.width('100%')

      if (!this.importOpen) {
        if (this.account.libraryBusy) {
          Text('正在更新资料…').fontSize(13).fontColor($r('app.color.yuqu_muted'))
        }
        if (this.account.libraryError.length > 0) {
          Text(this.account.libraryError).id('library-error').fontSize(13).fontColor($r('app.color.yuqu_danger'))
        }
      }

      if (this.account.libraryItems.length === 0 && this.account.libraryError && !this.importOpen) {
        ActionIcon({ glyph: 'retry', label: '重新读取节目', available: !this.account.libraryBusy,
          onInvoke: () => { void AccountSync.getInstance().refreshLibrary(); } })
      } else if (this.account.libraryItems.length === 0 && !this.account.libraryBusy) {
        Column({ space: 8 }) {
          Text('从一段想听的内容开始').fontSize(17).fontWeight(FontWeight.Medium).fontColor($r('app.color.yuqu_ink'))
          Text('可以粘贴节目链接。音频就绪后可以收听，转写的文稿可用于提问。')
            .fontSize(14).lineHeight(23).fontColor($r('app.color.yuqu_muted')).textAlign(TextAlign.Center)
        }.width('100%').padding({ top: 36, bottom: 36, left: 20, right: 20 })
          .backgroundColor($r('app.color.yuqu_surface')).borderRadius(16)
      }

      ForEach(this.account.libraryItems, (item: LibraryItem) => {
        Column({ space: 12 }) {
          Row({ space: 8 }) {
            Text(item.title).fontSize(19).fontWeight(FontWeight.Medium).lineHeight('26fp')
              .fontColor($r('app.color.yuqu_ink')).layoutWeight(1)
            if (item.deletable === true) {
              ActionIcon({ glyph: 'more', label: `管理 ${item.title}`, active: this.menuMedia === item.mediaVersionId,
                available: !this.account.libraryBusy,
                controlId: `library-manage-${item.mediaVersionId}`,
                onInvoke: () => { this.menuMedia = this.menuMedia === item.mediaVersionId ? '' : item.mediaVersionId; } })
            }
          }.width('100%').alignItems(VerticalAlign.Top)
          if (item.deletable === true && this.menuMedia === item.mediaVersionId) this.libraryItemMenu(item)
          Text(`${this.formatTime(item.durationMs)} · ${item.audioAvailable === false ? '音频已清理' : this.formatBytes(item.byteSize ?? 0)}`)
            .fontSize(12).fontColor($r('app.color.yuqu_muted'))
          if (this.libraryTranscriptLabel(item).length > 0) {
            Text(this.libraryTranscriptLabel(item)).fontSize(12).lineHeight(19)
              .fontColor($r('app.color.yuqu_muted'))
          }
          Row({ space: 10 }) {
            ActionIcon({ glyph: 'document', label: '查看文稿' + item.title, wide: true,
              controlId: `library-read-${item.mediaVersionId}`,
              onInvoke: () => { this.openEpisode(item.mediaVersionId); } }).layoutWeight(1)
            ActionIcon({ glyph: 'device', label: (item.audioAvailable === false ? '音频已清理' : '在本机播放') + item.title,
              available: !this.account.busy && !this.account.libraryBusy && item.audioAvailable !== false,
              wide: true,
              controlId: `library-play-${item.mediaVersionId}`,
              onInvoke: () => { void AccountSync.getInstance().takeover(item.mediaVersionId); } }).layoutWeight(1)
          }.width('100%')
        }.width('100%').padding({ bottom: 16 }).alignItems(HorizontalAlign.Start)
          .border({ width: { bottom: 0.5 }, color: $r('app.color.yuqu_line') })
      }, (item: LibraryItem) => `${item.mediaVersionId}:${item.title}:${item.audioAvailable}:${item.byteSize}:${item.deletable}:${this.libraryTranscriptLabel(item)}:${this.account.libraryBusy}:${this.account.busy}`)

      if (!this.importOpen && this.account.importJobs.length > 0) {
        this.libraryImportTasks()
      }
    }.width('100%').alignItems(HorizontalAlign.Start)
  }

  @Builder
  private libraryItemMenu(item: LibraryItem) {
    Row({ space: 10 }) {
      if (item.audioAvailable !== false) {
        ActionIcon({ glyph: 'muted', label: '清理云端音频' + '，' + item.title, available: !this.account.libraryBusy,
          wide: true,
          controlId: `library-remove-audio-${item.mediaVersionId}`,
          onInvoke: () => { this.menuMedia = ''; this.confirmRemoval(item, 'audio'); } }).layoutWeight(1)
      }
      ActionIcon({ glyph: 'delete', label: '删除云端整期' + '，' + item.title, available: !this.account.libraryBusy,
        wide: true,
        controlId: `library-remove-all-${item.mediaVersionId}`,
        onInvoke: () => { this.menuMedia = ''; this.confirmRemoval(item, 'all'); } }).layoutWeight(1)
    }.width('100%')
  }

  @Builder
  private libraryImportSheet() {
    Scroll() {
      Column({ space: 18 }) {
        Column({ space: 9 }) {
          Text('粘贴链接').fontSize(15).fontWeight(FontWeight.Medium).fontColor($r('app.color.yuqu_ink'))
          TextInput({ text: this.importUrl, placeholder: '音频、RSS、BV 号或抖音、B 站分享文本' }).id('library-import-url')
            .maxLength(2048).height(48).fontSize(15).borderRadius(12)
            .backgroundColor($r('app.color.yuqu_subtle')).fontColor($r('app.color.yuqu_ink'))
            .placeholderColor($r('app.color.yuqu_muted')).enabled(!this.account.libraryBusy)
            .onChange((value: string) => { this.editImportUrl(value); })
            .onSubmit(() => { void AccountSync.getInstance().previewFeed(this.importUrl); })
          ActionIcon({ glyph: 'upload', label: this.account.libraryBusy ? '正在处理…' : '预览链接',
            primary: true, pending: this.account.libraryBusy,
            available: !this.account.libraryBusy && this.importUrl.trim().length > 0, wide: true,
            controlId: 'library-import-audio',
            onInvoke: () => { void AccountSync.getInstance().previewFeed(this.importUrl); } })
          Text('抖音和 B 站可粘贴整段分享文本，预览后导入公开视频的独立音轨。每集最多 1 GiB、12 小时。')
            .fontSize(13).lineHeight(21).fontColor($r('app.color.yuqu_muted'))
        }.width('100%').alignItems(HorizontalAlign.Start)

        if (this.account.libraryError.length > 0) {
          Text(this.account.libraryError).id('library-import-error').fontSize(13).lineHeight(21)
            .fontColor($r('app.color.yuqu_danger')).width('100%')
        }

        if (this.account.feedEpisodes.length > 0) {
          Column({ space: 12 }) {
            Text(this.account.feedTitle.length > 0 ? this.account.feedTitle : '选择要导入的内容')
              .fontSize(17).fontWeight(FontWeight.Medium).fontColor($r('app.color.yuqu_ink'))
            ForEach(this.account.feedEpisodes, (episode: FeedEpisode) => {
              Row({ space: 12 }) {
                Text(episode.title).fontSize(15).lineHeight(23).fontColor($r('app.color.yuqu_ink')).layoutWeight(1)
                ActionIcon({ glyph: 'add', label: `导入 ${episode.title}`, available: !this.account.libraryBusy,
                  onInvoke: () => { void AccountSync.getInstance().importAudio(episode.url, episode.title); } })
              }.width('100%').padding({ top: 8, bottom: 8 })
            }, (episode: FeedEpisode) => `${episode.url}:${episode.title}:${this.account.libraryBusy}`)
          }.width('100%').alignItems(HorizontalAlign.Start)
        }

        if (this.account.importJobs.length > 0) {
          this.libraryImportTasks()
        }
        Text('音频下载完成后可播放，文稿会自动转写，已转写的内容可用于提问。')
          .fontSize(13).lineHeight(22).fontColor($r('app.color.yuqu_muted'))
      }.width('100%').padding({ left: 20, right: 20, top: 12, bottom: 28 }).alignItems(HorizontalAlign.Start)
    }.width('100%').height('100%')
  }

  @Builder
  private libraryImportTasks() {
    Column({ space: 12 }) {
      Text('导入进度').fontSize(17).fontWeight(FontWeight.Medium).fontColor($r('app.color.yuqu_ink'))
      ForEach(this.account.importJobs, (job: ImportJob) => {
        Column({ space: 9 }) {
          Text(job.title).fontSize(15).lineHeight(23).fontColor($r('app.color.yuqu_ink'))
          Text(this.importStatus(job.status)).fontSize(12)
            .fontColor(job.status === 'failed' ? $r('app.color.yuqu_danger') : $r('app.color.yuqu_muted'))
          if (job.error !== null) {
            Text(job.error).fontSize(13).lineHeight(21).fontColor($r('app.color.yuqu_danger'))
          }
          if (job.status === 'queued' || job.status === 'failed') {
            Row({ space: 8 }) {
              if (job.status === 'failed' && job.attempts < 3) {
                ActionIcon({ glyph: 'retry', label: '重试导入' + '，' + job.title, available: !this.account.libraryBusy,
                  onInvoke: () => { void AccountSync.getInstance().retryImport(job.id); } })
              }
              if (job.status === 'queued' || job.status === 'failed') {
                ActionIcon({ glyph: 'delete', label: '移除任务' + '，' + job.title, available: !this.account.libraryBusy,
                  controlId: `library-remove-import-${job.id}`,
                  onInvoke: () => { this.confirmImportRemoval(job); } })
              }
            }.width('100%')
          }
        }.width('100%').padding(14).alignItems(HorizontalAlign.Start)
          .backgroundColor($r('app.color.yuqu_subtle')).borderRadius(14)
      }, (job: ImportJob) => `${job.id}:${job.status}:${job.title}:${job.attempts}:${job.error ?? ''}:${this.account.libraryBusy}`)
    }.width('100%').alignItems(HorizontalAlign.Start)
  }

  @Builder
  private summaryPoint(nodeId: string, point: SummaryPoint, pointIndex: number) {
    Column({ space: 5 }) {
      Row({ space: 8 }) {
        Text(String(point.evidenceCount) + ' 条依据').layoutWeight(1).fontSize(13).fontColor($r('app.color.yuqu_muted'))
        ActionIcon({ glyph: 'quote', label: `${this.summaryPointExpanded(nodeId, pointIndex) ? '收起依据' : '查看依据'} · ${point.evidenceCount} 条`,
        active: this.summaryPointExpanded(nodeId, pointIndex),
        onInvoke: () => { void AccountSync.getInstance().toggleSummaryPoint(nodeId, pointIndex); } })
      }.width('100%')
      Text(point.text).fontSize(14).width('100%')
      if (this.summaryPointExpanded(nodeId, pointIndex) && this.account.summaryEvidenceBusy) Text('正在读取冻结依据…').fontSize(12).fontColor($r('app.color.yuqu_muted'))
      if (this.summaryPointExpanded(nodeId, pointIndex) && this.account.summaryEvidenceError.length > 0) Text(this.account.summaryEvidenceError).fontSize(12).fontColor($r('app.color.yuqu_danger'))
      if (this.summaryPointExpanded(nodeId, pointIndex) && this.account.summaryEvidence !== null) {
        ForEach(this.account.summaryEvidence.segments, (segment: TranscriptSegment) => {
          Column({ space: 4 }) {
            Text(`${this.formatTime(segment.startMs)}–${this.formatTime(segment.endMs)}`).fontSize(12).fontColor($r('app.color.yuqu_muted'))
            Text(segment.text).fontSize(13).width('100%')
            ActionIcon({ glyph: 'play', label: segment.endMs > segment.startMs ? '回听依据' : '无可播放时长',
              available: segment.endMs > segment.startMs && this.account.summaryEvidence?.audioAvailable === true && !this.account.readingArchived,
              onInvoke: () => { if (this.account.summaryEvidence !== null) this.playSummaryEvidence(this.account.summaryEvidence, segment); } })
          }.padding(8).width('100%').backgroundColor($r('app.color.yuqu_subtle')).borderRadius(6).alignItems(HorizontalAlign.Start)
        }, (segment: TranscriptSegment) => `${segment.id}:${segment.startMs}:${segment.endMs}`)
      }
    }.width('100%').alignItems(HorizontalAlign.Start)
  }

  @Builder
  private summaryTopics(overview: SummaryTopicOverview) {
    Column({ space: 8 }) {
      Text('整期总结').fontSize(15).fontWeight(FontWeight.Medium)
      Text(overview.title).fontSize(14).width('100%')
      Text('按主题阅读全部要点，展开依据可查看冻结原文。').fontSize(12).fontColor($r('app.color.yuqu_muted'))
      ForEach(overview.topics, (topic: SummaryTopic) => {
        Row({ space: 8 }) {
          Text(topic.title + ' · ' + topic.pointCount + ' 条要点').layoutWeight(1).fontSize(14).fontColor($r('app.color.yuqu_ink'))
          ActionIcon({ glyph: this.account.summaryTopicIndex === topic.index ? 'collapse' : 'expand', label: `${this.account.summaryTopicIndex === topic.index ? '收起' : '展开'} · ${topic.title} · ${topic.pointCount} 条要点`,
          onInvoke: () => { this.openSummaryTopic(topic.index); } })
        }.width('100%')
      }, (topic: SummaryTopic) => `${overview.id}:${topic.index}`)
      if (this.account.summaryTopicIndex >= 0) {
        Column({ space: 8 }) {
          Text(overview.topics[this.account.summaryTopicIndex]?.title ?? '').fontSize(14).fontWeight(FontWeight.Medium).width('100%')
          if (this.account.summaryTopicBusy) Text('正在读取主题要点…').fontSize(12).fontColor($r('app.color.yuqu_muted'))
          if (this.account.summaryTopicError.length > 0) {
            Text(this.account.summaryTopicError).fontSize(12).fontColor($r('app.color.yuqu_danger'))
            ActionIcon({ glyph: 'retry', label: '重试读取主题',
              onInvoke: () => { this.retrySummaryTopic(); } })
            if (this.account.summaryTopicCanPrevious) {
              ActionIcon({ glyph: 'previous', label: '上一页要点',
                onInvoke: () => { this.turnSummaryTopic(false); } })
            }
          }
          if (this.account.summaryTopicPage !== null) {
            ForEach(this.account.summaryTopicPage.points, (point: SummaryTopicPoint) => {
              Column({ space: 4 }) {
                Text(`${this.formatTime(point.startMs)}–${this.formatTime(point.endMs)}`).fontSize(12).fontColor($r('app.color.yuqu_muted'))
                this.summaryPoint(point.nodeId, point, point.pointIndex)
              }.width('100%').alignItems(HorizontalAlign.Start)
            }, (point: SummaryTopicPoint) => `${point.nodeId}:${point.pointIndex}`)
            Text(`${this.account.summaryTopicPage.after + 1}–${this.account.summaryTopicPage.after + this.account.summaryTopicPage.points.length} / ${this.account.summaryTopicPage.totalPoints} 条要点`).fontSize(12)
            Row({ space: 8 }) {
              ActionIcon({ glyph: 'previous', label: '上一页要点',
                available: !this.account.summaryTopicBusy && this.account.summaryTopicCanPrevious, wide: true,
                onInvoke: () => { this.turnSummaryTopic(false); } }).layoutWeight(1)
              ActionIcon({ glyph: 'next', label: '下一页要点',
                available: !this.account.summaryTopicBusy && this.account.summaryTopicPage?.nextAfter !== null,
                wide: true,
                onInvoke: () => { this.turnSummaryTopic(true); } }).layoutWeight(1)
            }.width('100%')
          }
        }.width('100%').alignItems(HorizontalAlign.Start).onAreaChange((_old: Area, area: Area) => { this.alignSummaryTopic(area); })
      }
    }.width('100%').padding(10).backgroundColor($r('app.color.yuqu_subtle')).borderRadius(8).alignItems(HorizontalAlign.Start)
  }

  @Builder
  private summaryOverview(result: SummaryResult) {
    Column({ space: 6 }) {
      Text('整期概览').fontSize(15).fontWeight(FontWeight.Medium)
      Text(result.title).fontSize(14)
      ForEach(result.points, (point: SummaryPoint, pointIndex: number) => {
        this.summaryPoint(result.id, point, pointIndex)
      }, (point: SummaryPoint, pointIndex: number) => `${this.summaryResultNode(result)}:${pointIndex}:${point.text}`)
    }.width('100%').padding(10).backgroundColor($r('app.color.yuqu_subtle')).borderRadius(8).alignItems(HorizontalAlign.Start)
  }

  @Builder
  private summaryPart(part: SummaryPart) {
    Column({ space: 6 }) {
      Text(`第 ${part.index + 1} 段 · ${part.title}`).fontSize(15).fontWeight(FontWeight.Medium).width('100%')
      Text(`${this.formatTime(part.startMs)}–${this.formatTime(part.endMs)}`).fontSize(12).fontColor($r('app.color.yuqu_muted'))
      ForEach(part.points, (point: SummaryPoint, pointIndex: number) => {
        this.summaryPoint(part.id, point, pointIndex)
      }, (point: SummaryPoint, pointIndex: number) => `${this.summaryResultNode(part)}:${pointIndex}:${point.text}`)
    }.width('100%').padding(10).backgroundColor($r('app.color.yuqu_subtle')).borderRadius(8).alignItems(HorizontalAlign.Start)
  }

  @Builder
  private savedNoteEditor() {
    Column({ space: 8 }) {
      Text(`正在编辑备注 · ${this.editingSavedTitle}`).fontSize(14).fontColor($r('app.color.yuqu_ink'))
      TextArea({ text: this.noteDraft, placeholder: '写下自己的备注' }).height(90).maxLength(4000).enabled(!this.account.savedBusy)
        .onChange((value: string) => { this.noteDraft = value; })
      Row({ space: 8 }) {
        ActionIcon({ glyph: 'check', label: '保存备注', available: !this.account.savedBusy,
          onInvoke: () => { void this.commitNote(this.editingSaved); } })
        ActionIcon({ glyph: 'close', label: '取消', available: !this.account.savedBusy,
          onInvoke: () => { this.cancelNote(); } })
      }
    }.padding(12).width('100%').backgroundColor($r('app.color.yuqu_subtle')).borderRadius(10)
  }
}

@Extend(Button) function quietAction() {
  .fontSize(14)
  .fontColor($r('app.color.yuqu_accent_ink'))
  .backgroundColor(Color.Transparent)
  .constraintSize({ minHeight: 44 })
  .padding({ left: 9, right: 9 })
  .borderRadius(10)
}
