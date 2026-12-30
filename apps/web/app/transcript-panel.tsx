'use client';

import { Icon } from './artwork';
import { useEffect, useRef, useState, type FormEvent, type ReactNode, type Ref } from 'react';
import type { Chapter, TranscriptPage, TranscriptSegment, TranscriptSearchPage, TranscriptSelectionSource } from '@yuqu/contracts';
import { knowledgeApi, time, type QuestionSelection } from './knowledge-ui';
import { ChaptersPanel, type ChapterNavigation } from './chapters-panel';
import { SummariesPanel } from './summaries-panel';
import { TranscriptSentences } from './transcript-sentences';

const labels = { queued: '等待转写', processing: '正在转写', ready: '整期文稿已完成', failed: '转写暂未完成' };
const readingControls = '.search-form, .chapters-collapsed, .chapters-panel, .summaries-collapsed, .summaries-panel, .sentence-action';
interface FrozenSelection { source: TranscriptSelectionSource; segments: TranscriptSegment[]; page: TranscriptPage; first: number; last: number }
function highlight(text: string, ranges: { start: number; end: number }[]): ReactNode[] {
  const result: ReactNode[] = []; let previous = 0;
  for (const range of ranges) {
    if (range.start < previous || range.end <= range.start || range.end > text.length) continue;
    result.push(text.slice(previous, range.start), <mark key={`${range.start}:${range.end}`}>{text.slice(range.start, range.end)}</mark>); previous = range.end;
  }
  result.push(text.slice(previous)); return result;
}

export function TranscriptPanel({ mediaVersionId, positionMs, positionAvailable, location, audioAvailable, playbackBusy, active, playing, ask, play, playFrom, saved, chapterNavigationRef }: {
  chapterNavigationRef: Ref<ChapterNavigation>;
  mediaVersionId: string; positionMs: number; positionAvailable: boolean; location: { segmentId?: string; positionMs: number; nonce: number } | null;
  audioAvailable: boolean; playbackBusy: boolean; active: boolean; playing: boolean; ask: (selection: QuestionSelection) => void;
  playFrom: (mediaId: string, positionMs: number) => Promise<boolean>;
  play: (mediaId: string, startMs: number, endMs: number) => Promise<void>; saved: () => void;
}) {
  const [page, setPage] = useState<TranscriptPage | null>(null);
  const [cursor, setCursor] = useState(-1);
  const [atMs, setAtMs] = useState<number | null>(null);
  const [previous, setPrevious] = useState<number[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selection, setSelection] = useState<FrozenSelection | null>(null);
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState<TranscriptSearchPage | null>(null);
  const [searching, setSearching] = useState(false);
  const [sourceId, setSourceId] = useState('');
  const [sourceMissing, setSourceMissing] = useState(false);
  const sourceIntent = useRef<number | null>(null);
  const beforeJump = useRef<TranscriptPage | null>(null);
  function clearSource() {
    sourceIntent.current = null; beforeJump.current = null; setSourceId(''); setSourceMissing(false);
  }
  const [contextHit, setContextHit] = useState<TranscriptSegment | null>(null);
  const [chapterContext, setChapterContext] = useState<Chapter | null>(null);
  const [navigation, setNavigation] = useState(0);
  const [following, setFollowing] = useState(true);
  const [locatePaused, setLocatePaused] = useState(false);
  const contextList = useRef<HTMLOListElement | null>(null);
  const chapterHeading = useRef<HTMLDivElement | null>(null);
  const resultsList = useRef<HTMLOListElement | null>(null);
  const focusPending = useRef(false);
  const searchReturn = useRef<{ id: string; top: number } | null>(null);
  const restoreResult = useRef(false);
  const scope = useRef(0);
  const activeRequest = useRef<AbortController | null>(null);
  const searchRequest = useRef<AbortController | null>(null);
  const saveRequest = useRef<AbortController | null>(null);
  const saveIds = useRef(new Map<string, string>());
  const loadRef = useRef<(retry?: boolean) => Promise<void>>(async () => {});
  const followIntent = useRef(0);

  function pauseFollow() { followIntent.current++; setFollowing(false); setLocatePaused(false); }
  function resumeFollow() {
    clearSource();
    followIntent.current++;
    searchRequest.current?.abort(); setSearching(false); focusPending.current = false; restoreResult.current = false;
    setFollowing(true); setLocatePaused(true); setSelection(null); setContextHit(null); setChapterContext(null); setSearch(null);
  }
  async function playSentence(ms: number) {
    if (!audioAvailable || playbackBusy) return;
    pauseFollow();
    const intent = followIntent.current;
    if (await playFrom(mediaVersionId, ms) && followIntent.current === intent) resumeFollow();
  }
  function jump(ms: number, hit?: TranscriptSegment, top = 0) {
    clearSource();
    pauseFollow();
    searchRequest.current?.abort(); setSearching(false);
    activeRequest.current?.abort(); activeRequest.current = null;
    setContextHit(hit ?? null); focusPending.current = !!hit;
    setChapterContext(null);
    searchReturn.current = hit ? { id: hit.id, top } : null; restoreResult.current = false;
    if (!hit) setSearch(null);
    setSelection(null); setPrevious([]); setAtMs(Math.max(0, Math.floor(ms))); setPage(null); setError('');
    setNavigation(value => value + 1);
  }
  function returnToSearch() {
    activeRequest.current?.abort(); activeRequest.current = null;
    setSelection(null); setContextHit(null); focusPending.current = false; restoreResult.current = true;
    setAtMs(null); setError(''); setNavigation(value => value + 1);
  }
  function returnToChapters() {
    setChapterContext(null); focusPending.current = false; setSelection(null); setError('');
  }
  function openChapter(chapter: Chapter) {
    clearSource();
    pauseFollow();
    searchRequest.current?.abort(); setSearching(false);
    activeRequest.current?.abort(); activeRequest.current = null;
    setSearch(null); setContextHit(null); searchReturn.current = null; restoreResult.current = false;
    setChapterContext(chapter); focusPending.current = true;
    setSelection(null); setPrevious([]); setAtMs(Math.max(0, Math.floor(chapter.startMs))); setPage(null); setError('');
    setNavigation(value => value + 1);
  }
  useEffect(() => {
    if ((contextHit || chapterContext) && page && focusPending.current) {
      const targetId = contextHit?.id ?? chapterContext?.startSegmentId;
      const target = Array.from(contextList.current?.children ?? []).find(element => (element as HTMLElement).dataset.segmentId === targetId) as HTMLElement | undefined;
      if (target && target.getClientRects().length) {
        focusPending.current = false;
        target.scrollIntoView({ block: 'center' });
        if (chapterHeading.current) {
          const gap = target.getBoundingClientRect().top - chapterHeading.current.getBoundingClientRect().bottom;
          if (gap < 8) window.scrollBy(0, gap - 8);
        }
        target.focus({ preventScroll: true });
      }
    } else if (!contextHit && search && restoreResult.current && searchReturn.current) {
      const saved = searchReturn.current;
      const target = Array.from(resultsList.current?.children ?? []).find(element => (element as HTMLElement).dataset.segmentId === saved.id) as HTMLElement | undefined;
      if (target && target.getClientRects().length) { restoreResult.current = false; window.scrollBy(0, target.getBoundingClientRect().top - saved.top); target.focus({ preventScroll: true }); }
    }
  }, [contextHit, chapterContext, page, search]);
  useEffect(() => {
    if (!location) { clearSource(); return; }
    jump(location.positionMs);
    beforeJump.current = page;
    sourceIntent.current = followIntent.current;
  }, [location?.nonce]);
  useEffect(() => {
    if (!page || page === beforeJump.current || !location || !active || sourceIntent.current === null) return;
    const intent = sourceIntent.current;
    beforeJump.current = null;
    if (intent !== followIntent.current) { sourceIntent.current = null; return; }
    const segment = page.segments.find(row => location.segmentId ? row.id === location.segmentId :
      row.startMs <= location.positionMs && row.endMs > location.positionMs);
    setSourceId(segment?.id ?? ''); setSourceMissing(!segment);
    // Focus once, after React lays out the context label. A manual wheel or
    // a different view invalidates the intent before this frame can scroll.
    const frame = requestAnimationFrame(() => {
      // A cursor refresh can supersede this frame. Consume only the frame
      // that runs, never the one cancelled by an intervening render.
      if (sourceIntent.current !== intent || intent !== followIntent.current) return;
      sourceIntent.current = null;
      const target = segment
        ? Array.from(contextList.current?.children ?? []).find(row => (row as HTMLElement).dataset.segmentId === segment.id) as HTMLElement | undefined
        : document.querySelector<HTMLElement>('.source-missing');
      if (!target?.getClientRects().length) return;
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'center', behavior: 'instant' });
      const bar = document.querySelector('.persistent-player');
      if (bar && getComputedStyle(bar).position === 'sticky' && bar.getBoundingClientRect().left < target.getBoundingClientRect().right) {
        const top = target.getBoundingClientRect().top - bar.getBoundingClientRect().bottom;
        if (top < 8) window.scrollBy(0, top - 8);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [page, active, location?.nonce]);
  useEffect(() => {
    const current = ++scope.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let loaded = false;
    const load = async (retry = false) => {
      if (document.hidden || activeRequest.current || (loaded && !retry && navigator.onLine === false)) return;
      const controller = new AbortController(); activeRequest.current = controller; setBusy(true);
      try {
        const path = `/api/media/${encodeURIComponent(mediaVersionId)}/transcript`;
        const result = await knowledgeApi<TranscriptPage>(retry ? `${path}/retry` : `${path}?${atMs === null ? `after=${cursor}` : `at=${atMs}`}`, { method: retry ? 'POST' : 'GET', signal: controller.signal });
        if (scope.current !== current || controller.signal.aborted) return;
        if (result.mediaVersionId !== mediaVersionId || !Array.isArray(result.segments)) throw new Error('文稿响应无效，请重试。');
        loaded = true;
        setError('');
        if (retry) { setSelection(null); setAtMs(null); setPrevious([]); setCursor(-1); }
        if (atMs !== null) { setCursor(result.pageCursor); setAtMs(null); }
        setPage(result);
      } catch (failure) {
        if (scope.current === current && !controller.signal.aborted) {
          if (failure instanceof TypeError) {
            if (!loaded || retry) setError('文稿需要联网读取，请检查网络后重试。');
          } else setError(failure instanceof Error ? failure.message : '文稿读取失败，请稍后重试。');
        }
      } finally { if (activeRequest.current === controller) activeRequest.current = null; if (scope.current === current) setBusy(false); }
    };
    loadRef.current = load;
    const tick = async () => { await load(); if (scope.current === current) timer = setTimeout(() => { void tick(); }, 5000); };
    const visibility = () => { if (document.hidden) activeRequest.current?.abort(); else void load(); };
    document.addEventListener('visibilitychange', visibility); void tick();
    return () => { ++scope.current; clearTimeout(timer); activeRequest.current?.abort(); activeRequest.current = null; loadRef.current = async () => {}; document.removeEventListener('visibilitychange', visibility); };
  }, [cursor, atMs, mediaVersionId, navigation]);
  useEffect(() => () => { searchRequest.current?.abort(); saveRequest.current?.abort(); }, []);

  function navigate(next: number, history: number[]) {
    clearSource();
    pauseFollow();
    focusPending.current = false;
    setChapterContext(null);
    setSelection(null); setPrevious(history); setAtMs(null); setCursor(next); setPage(null); setError('');
  }
  function selectRange(shown: TranscriptPage, first: number, last: number) {
    pauseFollow();
    if (!shown?.job) return;
    const left = Math.min(first, last), right = Math.max(first, last);
    if (right - left >= 32) { setError('一次最多选择 32 个连续片段，请缩小范围。'); return; }
    const segments = shown.segments.slice(left, right + 1);
    setSelection({ page: shown, first, last, segments, source: {
      kind: 'transcript-selection', transcriptJobId: shown.job.id, throughMs: shown.job.completedMs, segmentIds: segments.map(segment => segment.id)
    } }); setError(''); setNotice('');
  }
  function select(index: number) {
    const shown = selection?.page ?? page;
    if (!shown) return;
    if (selection && selection.first === index && selection.last === index) { setSelection(null); return; }
    selectRange(shown, selection?.first ?? index, index);
  }
  function askSelection(source: TranscriptSelectionSource, segments: TranscriptSegment[]) {
    ask({ anchor: source, label: `已固定原文 ${time(segments[0].startMs)}–${time(segments.at(-1)!.endMs)}`, nonce: Date.now() });
  }
  async function save(source: TranscriptSelectionSource) {
    if (saveRequest.current) return;
    const sourceKey = JSON.stringify(source);
    const requestId = saveIds.current.get(sourceKey) ?? crypto.randomUUID(); saveIds.current.set(sourceKey, requestId);
    const controller = new AbortController(); saveRequest.current = controller;
    const identity = mediaVersionId; setSaving(true); setError('');
    try {
      await knowledgeApi('/api/saved-items', { signal: controller.signal, body: { requestId, mediaVersionId: identity, source } });
      if (controller.signal.aborted) return;
      setNotice('原文片段已收藏。'); saved();
    } catch (failure) { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '收藏失败，请重试。'); }
    finally { if (saveRequest.current === controller) { saveRequest.current = null; if (!controller.signal.aborted) setSaving(false); } }
  }
  async function find(event?: FormEvent, next = false) {
    event?.preventDefault();
    if (searchRequest.current && !searchRequest.current.signal.aborted) return;
    clearSource(); pauseFollow();
    const term = next && search ? search.query : query.trim();
    if (!term) { searchRequest.current?.abort(); setSearching(false); setSearch(null); return; }
    searchRequest.current?.abort(); const controller = new AbortController(); searchRequest.current = controller;
    if (!next) { setContextHit(null); setChapterContext(null); searchReturn.current = null; focusPending.current = false; restoreResult.current = false; }
    setSearching(true); setError('');
    try {
      const params = new URLSearchParams({ q: term }); if (next && search?.nextCursor) params.set('cursor', search.nextCursor);
      const result = await knowledgeApi<TranscriptSearchPage>(`/api/media/${encodeURIComponent(mediaVersionId)}/transcript/search?${params}`, { signal: controller.signal });
      if (!controller.signal.aborted && searchRequest.current === controller) {
        setSelection(null); setSearch(previous => next && previous ? { ...result, results: [...previous.results, ...result.results] } : result);
      }
    } catch (failure) { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '搜索失败，请重试。'); }
    finally { if (searchRequest.current === controller) { searchRequest.current = null; setSearching(false); } }
  }
  const shown = selection?.page ?? page, job = page?.job;
  const currentId = positionAvailable && audioAvailable ? shown?.segments.find(segment => segment.startMs <= positionMs && positionMs < segment.endMs)?.id : undefined;
  const tracking = active && audioAvailable && positionAvailable && following && !selection && !search && !chapterContext && !contextHit;
  const canFollow = tracking && (playing || locatePaused);
  const chunk = Math.floor(positionMs / 30000);
  // Five 30-second chunks per page. A sentence owned by the previous page can continue into the first chunk.
  const missingPage = canFollow && !currentId && page && job && positionMs < job.completedMs && (
    chunk <= page.pageCursor || chunk > page.pageCursor + 5 ||
    (page.pageCursor >= 0 && chunk === page.pageCursor + 1 && (!page.segments.length || positionMs < page.segments[0].startMs))
  ) ? chunk : null;
  const lastPosition = useRef(positionMs);
  useEffect(() => { lastPosition.current = positionMs; }, [positionMs]);
  useEffect(() => { if (!active) followIntent.current++; }, [active]);
  useEffect(() => {
    if (missingPage === null) return;
    const controller = new AbortController();
    const intent = followIntent.current;
    let retry: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const result = await knowledgeApi<TranscriptPage>(`/api/media/${encodeURIComponent(mediaVersionId)}/transcript?at=${lastPosition.current}`, { signal: controller.signal });
        if (controller.signal.aborted || followIntent.current !== intent || result.mediaVersionId !== mediaVersionId) return;
        activeRequest.current?.abort(); activeRequest.current = null;
        setAtMs(null); setCursor(result.pageCursor); setPrevious([]); setPage(result); setError('');
      } catch {
        if (!controller.signal.aborted) retry = setTimeout(() => { void load(); }, 10000);
      }
    }
    void load();
    return () => { controller.abort(); clearTimeout(retry); };
  }, [missingPage, mediaVersionId]);
  useEffect(() => {
    // A paused peer still has a current sentence. Keep it visible on layout
    // changes, without fetching another page or reclaiming a manual scroll.
    const list = contextList.current;
    if (!tracking || !currentId || !list) return;
    const player = document.querySelector('.persistent-player');
    const nav = document.querySelector('.primary-nav');
    const intent = followIntent.current;
    const locate = () => {
      const row = list.querySelector<HTMLElement>('li[aria-current="time"]');
      if (!row || followIntent.current !== intent || player?.querySelector('[aria-expanded=true]')) return;
      const box = list.getBoundingClientRect();
      const item = row.getBoundingClientRect();
      if (list.scrollHeight > list.clientHeight && (item.top < box.top || item.bottom > box.bottom)) {
        list.scrollTop += item.top - box.top - Math.max(0, (box.height - item.height) / 3);
      }
      const rect = row.getBoundingClientRect();
      const top = 8 + (player && getComputedStyle(player).position === 'sticky' && player.getBoundingClientRect().left < rect.right
        ? player.getBoundingClientRect().height : 0);
      const bottom = (nav && getComputedStyle(nav).position === 'fixed' && nav.getBoundingClientRect().right > rect.left
        ? nav.getBoundingClientRect().top : window.innerHeight) - 8;
      // Relayout and the next sentence must not scroll the header away
      // while a keyboard user is navigating its privacy/account controls.
      if (document.activeElement?.matches('.identity-tools :focus-visible')) return;
      if (rect.top < top || rect.bottom > bottom) {
        window.scrollBy(0, rect.top - top - Math.max(0, (bottom - top - rect.height) / 3));
      }
      setLocatePaused(false);
    };
    locate();
    const observer = new ResizeObserver(locate);
    observer.observe(list);
    if (player) observer.observe(player);
    window.addEventListener('resize', locate);
    return () => { observer.disconnect(); window.removeEventListener('resize', locate); };
  }, [tracking, currentId, locatePaused]);
  useEffect(() => {
    if (!active || (!following && !location)) return;
    const key = (event: KeyboardEvent) => {
      if (!(event.target instanceof Element) || event.target.closest('input, textarea, select') ||
        (event.key === ' ' && event.target.closest('button, summary'))) return;
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) pauseFollow();
    };
    const scrollbar = (event: PointerEvent) => {
      const list = contextList.current;
      if (event.clientX >= document.documentElement.clientWidth ||
        (event.target === list && list && event.clientX >= list.getBoundingClientRect().left + list.clientWidth)) pauseFollow();
    };
    window.addEventListener('wheel', pauseFollow, { passive: true });
    window.addEventListener('touchmove', pauseFollow, { passive: true });
    window.addEventListener('keydown', key); window.addEventListener('pointerdown', scrollbar);
    return () => {
      window.removeEventListener('wheel', pauseFollow); window.removeEventListener('touchmove', pauseFollow);
      window.removeEventListener('keydown', key); window.removeEventListener('pointerdown', scrollbar);
    };
  }, [active, following, location]);
  return <section className="transcript-panel" aria-label="文稿与搜索"
    onFocusCapture={event => { if (event.target.closest(readingControls)) pauseFollow(); }}
    onPointerDownCapture={event => { if ((event.target as Element).closest(readingControls)) pauseFollow(); }}>
    <div className="transcript-content">
    <div className="transcript-heading"><p role="status" data-testid="transcript-status">{page ? job ? labels[job.status] : '验证音频不提供文稿' : '正在读取文稿…'}</p>
      <button className="text-button" disabled={!audioAvailable || !positionAvailable} aria-pressed={following && audioAvailable && positionAvailable}
        onClick={() => { if (following) pauseFollow(); else resumeFollow(); }} data-action="" aria-label={!audioAvailable || !positionAvailable ? '当前文稿未连接播放' : following ? '暂停跟读' : '跟随播放'}><Icon name="follow" /></button></div>
    {job ? <p className="muted">{job.status !== 'ready' && <>文稿已到 {time(job.completedMs)} / {time(job.durationMs)} · 整期提问等待转写完成 · </>}{job.sourceLabel ?? '自动转写，内容可能有误'}</p> : null}
    <form className="search-form" onSubmit={event => { void find(event); }}><label className="field"><input aria-label="搜索文稿" value={query} maxLength={100} onChange={event => {
        searchRequest.current?.abort(); setSearching(false); setQuery(event.target.value);
        if (search && !contextHit) { setSearch(null); searchReturn.current = null; }
      }} placeholder="搜索本集文稿" /></label>
      <button type="submit" title="搜索文稿" aria-label={searching ? '搜索中' : '搜索文稿'} disabled={searching || !query.trim() || !job?.completedMs} data-action=""><Icon name="search" /></button>{search && !contextHit ? <button type="button" onClick={() => { searchRequest.current?.abort(); setSearching(false); setSearch(null); searchReturn.current = null; }} data-action="" aria-label="返回文稿"><Icon name="back" /></button> : null}</form>
    {error ? <p className="error" role="alert">{error}</p> : null}{notice ? <p className="muted" role="status">{notice}</p> : null}
    {job?.error ? <p className="error">{job.error}</p> : null}{job?.status === 'failed' ? <button disabled={busy} onClick={() => { void loadRef.current(true); }} data-action="" aria-label="重试转写"><Icon name="refresh" /></button> : null}
    <ChaptersPanel mediaVersionId={mediaVersionId} audioAvailable={audioAvailable} contextOpen={chapterContext !== null}
      positionMs={positionAvailable ? positionMs : null} playing={playing} navigationRef={chapterNavigationRef}
      onLocate={() => { pauseFollow(); focusPending.current = false; setChapterContext(null); }}
      playbackBusy={playbackBusy} onPlayFrom={chapter => { pauseFollow(); void playFrom(mediaVersionId, chapter.startMs); }}
      onViewChapter={openChapter} onPlayChapter={chapter => { void play(mediaVersionId, chapter.startMs, chapter.endMs); }} />
    <SummariesPanel mediaVersionId={mediaVersionId} audioAvailable={audioAvailable} playbackBusy={playbackBusy} active={active}
      transcriptReady={job?.status === 'ready' && job.completedMs === job.durationMs} play={play} />
    {sourceMissing && <p className="source-missing" role="status" tabIndex={-1}>这个位置没有对应的原句。可浏览附近文稿或重新搜索。</p>}
    {contextHit && search ? <div className="search-context-heading"><div><strong>查看 {time(contextHit.startMs)} 附近的上下文</strong><p className="muted">这里显示当前文稿，搜索结果与已固定的原文仍保留。</p></div><button onClick={returnToSearch} data-action="" aria-label="返回搜索结果"><Icon name="back" /></button>
      {page && !busy && !error && !page.segments.some(segment => segment.id === contextHit.id) ? <p role="status">当前页未找到原命中片段，可返回搜索结果查看保存时的原文。</p> : null}</div> : null}
    {chapterContext ? <div ref={chapterHeading} className="chapter-context-heading"><strong title={chapterContext.title}>{chapterContext.title}</strong><button type="button" onClick={returnToChapters} data-action="" aria-label="返回章节目录"><Icon name="tree" /></button>
      {page && !busy && !error && !page.segments.some(segment => segment.id === chapterContext.startSegmentId) ? <p role="status">当前页未找到章节起点，可稍后重试读取文稿。</p> : null}</div> : null}
    {search && !contextHit ? <section aria-label="文稿搜索结果"><p className="muted">“{search.query}” · 已显示 {search.results.length} 处 · 搜索范围截至 {time(search.snapshot.throughMs)}{search.partial ? '，转写仍在继续' : ''}</p>
      {!search.results.length ? <p className="muted">这部分文稿中没有找到关键词。</p> : <ol className="search-results" ref={resultsList}>{search.results.map(segment => {
        const source: TranscriptSelectionSource = { kind: 'transcript-selection', ...search.snapshot, segmentIds: [segment.id] };
        return <li key={segment.id} data-segment-id={segment.id} tabIndex={-1}><span className="transcript-time">{time(segment.startMs)}–{time(segment.endMs)}</span><p>{highlight(segment.text, segment.highlights)}</p>
          <div className="source-actions"><button className="text-button" onClick={event => jump(segment.startMs, segment, event.currentTarget.closest('li')?.getBoundingClientRect().top ?? 0)} data-action="" aria-label="查看上下文"><Icon name="paper" /></button><button className="text-button" onClick={() => askSelection(source, [segment])} data-action="" aria-label="问这段"><Icon name="ask" /></button>
            <button className="text-button" disabled={playbackBusy || !audioAvailable} onClick={() => { void play(mediaVersionId, segment.startMs, segment.endMs); }} data-action="" aria-label="回听"><Icon name="rewind" /></button><button className="text-button" disabled={saving} onClick={() => { void save(source); }} data-action="" aria-label="收藏"><Icon name="save" /></button></div></li>;
      })}</ol>}{search.nextCursor ? <button disabled={searching} onClick={() => { void find(undefined, true); }} data-action="" aria-label="更多结果"><Icon name="down" /></button> : null}</section> : <>
      {shown?.segments.length ? <>
        <TranscriptSentences page={shown} list={contextList} currentId={currentId} sourceId={sourceId} searchId={contextHit?.id} chapterId={chapterContext?.startSegmentId}
          selected={selection?.source.segmentIds ?? []} audioAvailable={audioAvailable} playbackBusy={playbackBusy}
          onRange={selectRange} onSelect={select} onPlay={ms => { void playSentence(ms); }} />
        <details className="gestures"><summary data-action="" aria-label="如何选择文稿？"><Icon name="help" /></summary><p className="muted">{audioAvailable ? '点按句子从这里播放。' : ''}长按并滑动可选多句，键盘可用空格选择、Shift + 方向键扩选。</p></details>
      </> : page && job ? <p className="muted">这一页暂时没有文稿，可查看前后文或等待转写。</p> : null}
      {selection ? <div className="selection-bar"><span>已固定 {selection.segments.length} 个片段 · {time(selection.segments[0].startMs)}–{time(selection.segments.at(-1)!.endMs)}</span>
        <div className="source-actions"><button onClick={() => askSelection(selection.source, selection.segments)} data-action="" aria-label="问这段"><Icon name="ask" /></button><button disabled={saving} onClick={() => { void save(selection.source); }} data-action="" aria-label="收藏片段"><Icon name="save" /></button><button className="text-button" onClick={() => setSelection(null)} data-action="" aria-label="取消选择"><Icon name="close" /></button></div>
        <small>原文已固定，后续转写不会改变此次选择。</small></div> : null}
      {page && job ? <div className="transcript-navigation"><button disabled={busy || (cursor === -1 && !previous.length)} onClick={() => navigate(previous.at(-1) ?? Math.max(-1, cursor - 5), previous.slice(0, -1))} data-action="" aria-label="上一段"><Icon name="back" /></button>
        <span className="muted">从 {time(Math.max(0, cursor + 1) * 30000)} 开始{busy ? ' · 更新中' : ''}</span><button disabled={busy || page.nextCursor === null} onClick={() => { if (page.nextCursor !== null) navigate(page.nextCursor, [...previous, cursor]); }} data-action="" aria-label="下一段"><Icon name="next" /></button></div> : null}
    </>}
    {!audioAvailable ? <p className="muted">音频已清理，文稿、提问和收藏仍可使用。</p> : null}
  </div></section>;
}
