'use client';

import { useEffect, useRef, useState } from 'react';
import type { Chapter, ChapterDocument, ChaptersPage } from '@yuqu/contracts';
import { knowledgeApi, time } from './knowledge-ui';

function statusLabel(status: ChapterDocument['status']): string {
  return ({ queued: '等待整理', running: '正在整理', complete: '章节已完成', failed: '整理失败', cancelled: '已停止' } as const)[status];
}

export interface ChaptersPanelProps {
  mediaVersionId: string;
  audioAvailable: boolean;
  positionMs: number | null;
  playbackBusy: boolean;
  onPlayFrom: (chapter: Chapter) => void;
  contextOpen: boolean;
  onViewChapter: (chapter: Chapter) => void;
  onPlayChapter: (chapter: Chapter) => void;
}

export function ChaptersPanel({ mediaVersionId, audioAvailable, positionMs, playbackBusy, onPlayFrom, contextOpen, onViewChapter, onPlayChapter }: ChaptersPanelProps) {
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState<ChaptersPage | null>(null);
  const [after, setAfter] = useState<number | null>(null);
  const [pageStarts, setPageStarts] = useState([0]);
  const pageStart = pageStarts.at(-1) ?? 0;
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
  const focusPage = useRef(false);

  useEffect(() => {
    if (!expanded || !panel.current || !focusPage.current || (!page && !error)) return;
    focusPage.current = false;
    panel.current.scrollIntoView({ block: 'start' });
    panel.current.focus({ preventScroll: true });
  }, [page, expanded, error]);

  useEffect(() => {
    if (contextOpen || !restorePosition.current || !returnPosition.current) return;
    const saved = returnPosition.current;
    const target = Array.from(list.current?.children ?? []).find(element => (element as HTMLElement).dataset.chapterId === saved.id) as HTMLElement | undefined;
    if (target) { restorePosition.current = false; window.scrollBy(0, target.getBoundingClientRect().top - saved.top); target.focus({ preventScroll: true }); }
  }, [contextOpen, page]);

  useEffect(() => {
    setPage(null); setPageStarts([0]); setAfter(null); setError(''); setNotice(''); setRequestId(null);
  }, [mediaVersionId]);

  useEffect(() => {
    if (!expanded || contextOpen) return;
    const current = ++scope.current;
    let showingRequestedPage = page !== null && pageStart === (after ?? 0);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (document.hidden || action.current) return;
      request.current?.abort(); const controller = new AbortController(); request.current = controller;
      setBusy(!showingRequestedPage);
      try {
        const params = new URLSearchParams();
        if (page?.document?.id) params.set('documentId', page.document.id);
        if (after !== null) params.set('after', String(after));
        const result = await knowledgeApi<ChaptersPage>(`/api/media/${encodeURIComponent(mediaVersionId)}/chapters${params.size ? `?${params}` : ''}`, { signal: controller.signal });
        if (scope.current !== current || controller.signal.aborted || request.current !== controller) return;
        if (result.mediaVersionId !== mediaVersionId || !Array.isArray(result.chapters)) throw new Error('章节响应无效，请重试。');
        // A failed or superseded request must leave the visible page and its history intact.
        const start = after ?? 0;
        setPageStarts(starts => {
          const currentStart = starts.at(-1) ?? 0;
          if (start === currentStart) return starts;
          return start < currentStart ? starts.slice(0, -1) : [...starts, start];
        });
        showingRequestedPage = true;
        setPage(result); setError('');
        if (result.document?.status === 'complete' || result.document?.status === 'failed' || result.document?.status === 'cancelled') setRequestId(null);
      } catch (failure) {
        if (scope.current === current && !controller.signal.aborted) setError(failure instanceof Error ? failure.message : '章节读取失败，请重试。');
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
  }, [after, expanded, contextOpen, mediaVersionId, revision, page?.document?.id, page?.document?.status]);

  useEffect(() => () => { request.current?.abort(); action.current?.abort(); }, []);

  async function mutate(input: Record<string, unknown>): Promise<void> {
    if (action.current) return;
    request.current?.abort(); request.current = null;
    const controller = new AbortController(); action.current = controller; setBusy(true); setError(''); setNotice('');
    try {
      const result = await knowledgeApi<ChaptersPage>(`/api/media/${encodeURIComponent(mediaVersionId)}/chapters`, { method: 'POST', body: input, signal: controller.signal });
      if (controller.signal.aborted || action.current !== controller) return;
      setPage(result); setPageStarts([0]); setAfter(null); setExpanded(true); setNotice(input.action === 'cancel' ? '章节整理已停止。' : '章节任务已提交，完成后会自动更新。');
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
  function goToPage(start: number | null | undefined): void {
    if (start == null || !page?.document) return;
    focusPage.current = true;
    if (start === after) setRevision(value => value + 1);
    else setAfter(start);
  }
  function close(): void {
    action.current?.abort(); action.current = null; setBusy(false); setExpanded(false);
  }
  function viewChapter(chapter: Chapter, top: number): void {
    returnPosition.current = { id: chapter.id, top }; restorePosition.current = true; onViewChapter(chapter);
  }
  if (!expanded) {
    return <div className="chapters-collapsed"><button type="button" onClick={() => { focusPage.current = true; setExpanded(true); }}>章节目录</button><span className="muted">跳转收听或查看分章文稿</span></div>;
  }
  if (contextOpen) return null;
  const chapterDocument = page?.document ?? null;
  const canRetry = chapterDocument?.status === 'failed' || chapterDocument?.status === 'cancelled';
  const available = audioAvailable && page?.audioAvailable !== false;
  const current = positionMs === null || !page || !available ? null :
    page.chapters.find(chapter => chapter.startMs <= positionMs && positionMs < chapter.endMs);
  const paged = page && (pageStart > 0 || page.nextAfter !== null);
  const range = !page?.chapters.length ? '' : paged ? `第 ${pageStart + 1}–${pageStart + page.chapters.length} 章`
    : `${chapterDocument?.status === 'complete' ? '共' : '已整理'} ${page.chapters.length} 章`;
  const navigation = paged ? <div className="transcript-navigation">
    <button type="button" disabled={busy || pageStarts.length < 2} onClick={() => goToPage(pageStarts.at(-2))}>上一页章节</button>
    <button type="button" disabled={busy || page.nextAfter === null} onClick={() => goToPage(page.nextAfter)}>下一页章节</button>
  </div> : null;
  return <section ref={panel} className="chapters-panel" aria-label="章节目录" tabIndex={-1}>
    <div className="chapters-heading"><div><h2>章节目录{range ? <span>{range}</span> : null}</h2>
      <p className="muted">{available ? 'AI 按文稿分章。连播会接着听下一章，只听本章会在章末暂停。' : '音频已清理，仍可查看各章文稿。'}</p></div>
      <button type="button" className="text-button" onClick={close}>收起章节</button></div>
    {error ? <div><p className="error" role="alert">{error}</p><button type="button" disabled={busy} onClick={() => setRevision(value => value + 1)}>重试读取章节</button></div> : null}{notice ? <p className="muted" role="status">{notice}</p> : null}
    {!page ? <p className="muted">正在读取章节状态…</p> : <>
      {chapterDocument && chapterDocument.status !== 'complete' ? <div className="chapters-status"><span>{statusLabel(chapterDocument.status)} · {chapterDocument.completedBatches}/{chapterDocument.totalBatches} 批</span>{chapterDocument.status === 'running' || chapterDocument.status === 'queued' ? <span className="muted">已完成部分可以先查看</span> : null}</div> : null}
      {!chapterDocument && !page.canGenerate ? <p className="muted">整期文稿完成后才能整理章节；当前仍可按片段阅读。</p> : null}
      {page.canGenerate && !chapterDocument ? <button type="button" disabled={busy || !page.bridgeOnline} onClick={generate}>{page.bridgeOnline ? '生成章节' : '章节服务暂时离线'}</button> : null}
      {canRetry ? <div className="source-actions"><button type="button" disabled={busy || !page.bridgeOnline} onClick={() => { if (chapterDocument) void mutate({ action: 'retry', documentId: chapterDocument.id }); }}>{page.bridgeOnline ? '重试章节整理' : '章节服务暂时离线'}</button>{chapterDocument?.status === 'failed' ? <button type="button" className="text-button" disabled={busy} onClick={() => { if (chapterDocument) void mutate({ action: 'cancel', documentId: chapterDocument.id }); }}>停止</button> : null}</div> : null}
      {chapterDocument?.status === 'queued' || chapterDocument?.status === 'running' ? <button type="button" className="text-button" disabled={busy} onClick={() => { if (chapterDocument) void mutate({ action: 'cancel', documentId: chapterDocument.id }); }}>停止整理</button> : null}
      {navigation}
      {page.chapters.length ? <ol ref={list} className="chapter-list" start={pageStart + 1}>{page.chapters.map((chapter, index) => {
        const playable = available && chapter.endMs > chapter.startMs;
        return <li key={chapter.id} data-chapter-id={chapter.id} tabIndex={-1} className="chapter-item" aria-current={current === chapter ? 'time' : undefined}>
          <div><span className="chapter-meta">第 {pageStart + index + 1} 章 · {time(chapter.startMs)}–{time(chapter.endMs)}{current === chapter ? <b>正在播放</b> : null}</span>
            <strong>{chapter.title}</strong></div>
          <div className={playable ? 'source-actions' : 'source-actions chapter-read-only'} role="group" aria-label={chapter.title}>
            {playable ? <>
              <button type="button" className="chapter-play" disabled={busy || playbackBusy} onClick={() => onPlayFrom(chapter)}>从本章连播</button>
              <button type="button" disabled={busy || playbackBusy} onClick={() => onPlayChapter(chapter)}>只听本章</button>
            </> : available ? <span className="muted">无可播放时长</span> : null}
            <button type="button" className="text-button" onClick={event => viewChapter(chapter, event.currentTarget.closest('li')!.getBoundingClientRect().top)}>查看文稿</button>
          </div>
        </li>;
      })}</ol> : chapterDocument?.status === 'complete' ? <p className="muted">暂时没有可显示的章节。</p> : null}
      {page.chapters.length ? navigation : null}
    </>}
  </section>;
}
