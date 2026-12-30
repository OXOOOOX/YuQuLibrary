'use client';

import { Icon } from './artwork';

import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import type { Chapter, ChapterDocument, ChaptersPage } from '@yuqu/contracts';
import { knowledgeApi, time } from './knowledge-ui';

function statusLabel(status: ChapterDocument['status']): string {
  return ({ queued: '等待整理', running: '正在整理', complete: '章节已完成', failed: '整理失败', cancelled: '已停止' } as const)[status];
}

export interface ChapterNavigation {
  locate(atMs: number): void;
  find(): void;
}

export interface ChaptersPanelProps {
  mediaVersionId: string;
  audioAvailable: boolean;
  positionMs: number | null;
  playing: boolean;
  navigationRef: Ref<ChapterNavigation>;
  onLocate: () => void;
  playbackBusy: boolean;
  onPlayFrom: (chapter: Chapter) => void;
  contextOpen: boolean;
  onViewChapter: (chapter: Chapter) => void;
  onPlayChapter: (chapter: Chapter) => void;
}

interface ChapterView { after: number; query: string; atMs?: number }

export function ChaptersPanel({ mediaVersionId, audioAvailable, positionMs, playing, navigationRef, onLocate, playbackBusy, onPlayFrom, contextOpen, onViewChapter, onPlayChapter }: ChaptersPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState<ChaptersPage | null>(null);
  const [input, setInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const requested = useRef<ChapterView>({ after: 0, query: '' });
  const unfilteredStart = useRef(0);
  const pageStart = page?.pageStart ?? 0;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const [requestId, setRequestId] = useState<string | null>(null);
  const scope = useRef(0);
  const request = useRef<AbortController | null>(null);
  const action = useRef<AbortController | null>(null);
  const list = useRef<HTMLOListElement | null>(null);
  const returnPosition = useRef<{ id: string; top: number } | null>(null);
  const restorePosition = useRef(false);
  const panel = useRef<HTMLElement | null>(null);
  const searchInput = useRef<HTMLInputElement | null>(null);
  const focusSearch = useRef(false);
  const focusPending = useRef(false);
  const focusPage = useRef(false);

  function navigate(view: ChapterView, find = false) {
    if (action.current) return;
    request.current?.abort();
    requested.current = view;
    focusSearch.current = find;
    focusPending.current = true;
    restorePosition.current = false;
    setExpanded(true); setNotice(''); setError(''); setRevision(value => value + 1);
  }

  useImperativeHandle(navigationRef, () => ({
    locate(atMs) {
      if (!audioAvailable || positionMs === null || action.current) return;
      onLocate();
      setInput('');
      navigate({ after: 0, query: '', atMs });
    },
    find() {
      if (action.current) return;
      onLocate();
      if (searchInput.current && panel.current) {
        panel.current.scrollIntoView({ block: 'start' });
        searchInput.current.focus({ preventScroll: true });
      } else navigate({ after: pageStart, query: appliedQuery }, true);
    },
  }));

  useEffect(() => {
    if (!expanded || !panel.current || !focusPage.current) return;
    focusPage.current = false;
    const match = !error && page?.locatedChapterId
      ? Array.from(list.current?.children ?? []).find(row => (row as HTMLElement).dataset.chapterId === page.locatedChapterId) as HTMLElement | undefined
      : undefined;
    const target = match ?? panel.current;
    target.scrollIntoView({ block: match ? 'center' : 'start' });
    (focusSearch.current && searchInput.current ? searchInput.current : target).focus({ preventScroll: true });
    focusSearch.current = false;
  }, [page, expanded, error]);

  useEffect(() => {
    if (contextOpen || !restorePosition.current || !returnPosition.current) return;
    const saved = returnPosition.current;
    const target = Array.from(list.current?.children ?? []).find(element => (element as HTMLElement).dataset.chapterId === saved.id) as HTMLElement | undefined;
    if (target) { restorePosition.current = false; window.scrollBy(0, target.getBoundingClientRect().top - saved.top); target.focus({ preventScroll: true }); }
  }, [contextOpen, page]);

  useEffect(() => {
    requested.current = { after: 0, query: '' }; unfilteredStart.current = 0;
    setPage(null); setAppliedQuery(''); setInput(''); setError(''); setNotice(''); setRequestId(null);
  }, [mediaVersionId]);

  useEffect(() => {
    if (!expanded || contextOpen) return;
    const current = ++scope.current;
    let showingRequestedPage = page !== null && !focusPending.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (document.hidden || action.current || (showingRequestedPage && navigator.onLine === false)) return;
      request.current?.abort(); const controller = new AbortController(); request.current = controller;
      setBusy(!showingRequestedPage);
      try {
        const { after, query, atMs } = requested.current;
        const params = new URLSearchParams();
        if (page?.document?.id) params.set('documentId', page.document.id);
        if (after > 0) params.set('after', String(after));
        if (query) params.set('q', query);
        if (atMs !== undefined) params.set('at', String(atMs));
        const result = await knowledgeApi<ChaptersPage>(`/api/media/${encodeURIComponent(mediaVersionId)}/chapters${params.size ? `?${params}` : ''}`, { signal: controller.signal });
        if (scope.current !== current || controller.signal.aborted || request.current !== controller) return;
        if (result.mediaVersionId !== mediaVersionId || !Array.isArray(result.chapters) ||
          (page?.document && result.document?.id !== page.document.id) || !Number.isSafeInteger(result.pageStart)) {
          throw new Error('章节响应无效，请重试。');
        }
        // Pin a locate to its resolved page. Polls must not repeat the jump as playback advances.
        requested.current = { after: result.pageStart, query };
        if (!query) unfilteredStart.current = result.pageStart;
        setAppliedQuery(query);
        if (atMs !== undefined && !result.locatedChapterId && result.document) setNotice('当前进度还没有对应的可播放章节。');
        focusPage.current = focusPending.current; focusPending.current = false;
        showingRequestedPage = true;
        setPage(result); setError('');
        if (result.document?.status === 'complete' || result.document?.status === 'failed' || result.document?.status === 'cancelled') setRequestId(null);
      } catch (failure) {
        if (scope.current === current && !controller.signal.aborted) {
          focusPage.current = focusPending.current;
          if (failure instanceof TypeError) {
            if (!showingRequestedPage) setError('章节需要联网读取，请检查网络后重试。');
          } else setError(failure instanceof Error ? failure.message : '章节读取失败，请重试。');
        }
      } finally {
        if (request.current === controller) {
          request.current = null;
          if (scope.current === current && !action.current) setBusy(false);
        }
      }
    };
    const tick = async () => { await load(); if (scope.current === current) timer = setTimeout(() => { void tick(); }, 5000); };
    const visibility = () => { if (document.hidden) request.current?.abort(); else void load(); };
    document.addEventListener('visibilitychange', visibility);
    void tick();
    return () => { ++scope.current; clearTimeout(timer); request.current?.abort(); request.current = null; document.removeEventListener('visibilitychange', visibility); };
  }, [expanded, contextOpen, mediaVersionId, revision, page?.document?.id, page?.document?.status]);

  useEffect(() => () => { request.current?.abort(); action.current?.abort(); }, []);

  async function mutate(input: Record<string, unknown>): Promise<void> {
    if (action.current) return;
    request.current?.abort(); request.current = null;
    const controller = new AbortController(); action.current = controller; setBusy(true); setError(''); setNotice('');
    try {
      const result = await knowledgeApi<ChaptersPage>(`/api/media/${encodeURIComponent(mediaVersionId)}/chapters`, { method: 'POST', body: input, signal: controller.signal });
      if (controller.signal.aborted || action.current !== controller) return;
      requested.current = { after: 0, query: '' }; unfilteredStart.current = 0;
      setInput(''); setAppliedQuery(''); setPage(result); setExpanded(true); setNotice(input.action === 'cancel' ? '章节整理已停止。' : '章节任务已提交，完成后会自动更新。');
      setRevision(value => value + 1);
      if (result.document) setRequestId(null);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : '章节操作失败，请重试。');
    } finally {
      if (action.current === controller) { action.current = null; if (!controller.signal.aborted) setBusy(false); }
    }
  }
  function generate(): void {
    const id = requestId ?? crypto.randomUUID(); setRequestId(id); void mutate({ action: 'generate', requestId: id });
  }
  function search(value: string): void {
    const query = value.trim();
    setInput(query);
    navigate({ after: query ? 0 : unfilteredStart.current, query });
  }
  function close(): void {
    action.current?.abort(); action.current = null; setBusy(false); setExpanded(false);
  }
  function viewChapter(chapter: Chapter, top: number): void {
    returnPosition.current = { id: chapter.id, top }; restorePosition.current = true; onViewChapter(chapter);
  }
  if (!expanded) {
    return <div className="chapters-collapsed"><button type="button" onClick={() => navigate({ after: pageStart, query: appliedQuery })} data-action="" aria-label="章节目录"><Icon name="tree" /></button><span className="muted">按章号或标题查找</span></div>;
  }
  if (contextOpen) return null;
  const chapterDocument = page?.document ?? null;
  const canRetry = chapterDocument?.status === 'failed' || chapterDocument?.status === 'cancelled';
  const available = audioAvailable && page?.audioAvailable !== false;
  const current = positionMs === null || !page || !available ? null :
    page.chapters.find(chapter => chapter.startMs <= positionMs && positionMs < chapter.endMs);
  const paged = page && (pageStart > 0 || page.nextAfter !== null);
  const range = appliedQuery ? `找到 ${page?.total ?? 0} 章` : !page?.chapters.length ? '' :
    paged ? `第 ${pageStart + 1}–${pageStart + page.chapters.length} 章 · 共 ${page.total} 章`
    : `${chapterDocument?.status === 'complete' ? '共' : '已整理'} ${page.chapters.length} 章`;
  const navigation = paged ? <div className="transcript-navigation">
    <button type="button" disabled={busy || !pageStart} onClick={() => navigate({ after: Math.max(0, pageStart - 40), query: appliedQuery })} data-action="" aria-label="上一页章节"><Icon name="back" /></button>
    {appliedQuery ? <span className="muted">{pageStart + 1}–{pageStart + page.chapters.length}</span> : null}
    <button type="button" disabled={busy || page.nextAfter === null} onClick={() => navigate({ after: page.nextAfter!, query: appliedQuery })} data-action="" aria-label="下一页章节"><Icon name="next" /></button>
  </div> : null;
  return <section ref={panel} className="chapters-panel" aria-label="章节目录" tabIndex={-1}>
    <div className="chapters-heading"><div><h2>章节目录{range ? <span>{range}</span> : null}</h2>
      <p className="muted">{available ? 'AI 按文稿分章。连播会接着听下一章，只听本章会在章末暂停。' : '音频已清理，仍可查看各章文稿。'}</p></div>
      <button type="button" className="text-button" onClick={close} data-action="" aria-label="收起章节"><Icon name="close" /></button></div>
    {error ? <div><p className="error" role="alert">{error}</p><button type="button" disabled={busy} onClick={() => setRevision(value => value + 1)} data-action="" aria-label="重试读取章节"><Icon name="refresh" /></button></div> : null}{notice ? <p className="muted" role="status">{notice}</p> : null}
    {!page ? <p className="muted">正在读取章节状态…</p> : <>
      {chapterDocument && (page.total > 0 || appliedQuery) ? <form className="chapter-search" role="search" aria-label="搜索章节"
        onSubmit={event => { event.preventDefault(); search(input); }}>
        <input ref={searchInput} type="search" maxLength={80} aria-label="章号或标题" placeholder="输入章号或标题" value={input}
          onChange={event => setInput(event.target.value)} />
        <button type="submit" disabled={busy || (!input.trim() && !appliedQuery)} data-action="" aria-label="查找"><Icon name="search" /></button>
        {appliedQuery ? <button type="button" className="text-button" onClick={() => search('')} data-action="" aria-label="清除"><Icon name="close" /></button> : null}
      </form> : null}
      {appliedQuery ? <p className="muted chapter-results" role="status">{page.total ? `“${appliedQuery}” · 保留原章号` : `未找到“${appliedQuery}”，请换个章号或标题。`}</p> : null}
      {chapterDocument && chapterDocument.status !== 'complete' ? <div className="chapters-status"><span>{statusLabel(chapterDocument.status)} · {chapterDocument.completedBatches}/{chapterDocument.totalBatches} 批</span>{chapterDocument.status === 'running' || chapterDocument.status === 'queued' ? <span className="muted">已完成部分可以先查看</span> : null}</div> : null}
      {!chapterDocument && !page.canGenerate ? <p className="muted">整期文稿完成后才能整理章节；当前仍可按片段阅读。</p> : null}
      {page.canGenerate && !chapterDocument ? <button type="button" disabled={busy || !page.bridgeOnline} onClick={generate} data-action="" aria-label={page.bridgeOnline ? '生成章节' : '章节服务暂时离线'}><Icon name="summary" /></button> : null}
      {canRetry ? <div className="source-actions"><button type="button" disabled={busy || !page.bridgeOnline} onClick={() => { if (chapterDocument) void mutate({ action: 'retry', documentId: chapterDocument.id }); }} data-action="" aria-label={page.bridgeOnline ? '重试章节整理' : '章节服务暂时离线'}><Icon name="refresh" /></button>{chapterDocument?.status === 'failed' ? <button type="button" className="text-button" disabled={busy} onClick={() => { if (chapterDocument) void mutate({ action: 'cancel', documentId: chapterDocument.id }); }} data-action="" aria-label="停止"><Icon name="stop" /></button> : null}</div> : null}
      {chapterDocument?.status === 'queued' || chapterDocument?.status === 'running' ? <button type="button" className="text-button" disabled={busy} onClick={() => { if (chapterDocument) void mutate({ action: 'cancel', documentId: chapterDocument.id }); }} data-action="" aria-label="停止整理"><Icon name="stop" /></button> : null}
      {navigation}
      {page.chapters.length ? <ol ref={list} className="chapter-list" start={pageStart + 1}>{page.chapters.map(chapter => {
        const playable = available && chapter.endMs > chapter.startMs;
        return <li key={chapter.id} value={chapter.number} data-chapter-id={chapter.id} tabIndex={-1} className="chapter-item" aria-current={current === chapter ? 'time' : undefined}>
          <div><span className="chapter-meta">第 {chapter.number} 章 · {time(chapter.startMs)}–{time(chapter.endMs)}{current === chapter ? <b>{playing ? '正在播放' : '当前章'}</b> : null}</span>
            <strong>{chapter.title}</strong></div>
          <div className={playable ? 'source-actions' : 'source-actions chapter-read-only'} role="group" aria-label={chapter.title}>
            {playable ? <>
              <button type="button" className="chapter-play" disabled={busy || playbackBusy} onClick={() => onPlayFrom(chapter)} data-action="" aria-label="从本章连播"><Icon name="queue" /></button>
              <button type="button" disabled={busy || playbackBusy} onClick={() => onPlayChapter(chapter)} data-action="" aria-label="只听本章"><Icon name="play" /></button>
            </> : available ? <span className="muted">无可播放时长</span> : null}
            <button type="button" className="text-button" onClick={event => viewChapter(chapter, event.currentTarget.closest('li')!.getBoundingClientRect().top)} data-action="" aria-label="查看文稿"><Icon name="paper" /></button>
          </div>
        </li>;
      })}</ol> : !appliedQuery && chapterDocument?.status === 'complete' ? <p className="muted">暂时没有可显示的章节。</p> : null}
      {page.chapters.length ? navigation : null}
    </>}
  </section>;
}
