'use client';

import { useDecision } from './action-ui';

import { Icon } from './artwork';

import { useEffect, useRef, useState } from 'react';
import { PLAYBACK_MOMENT_WINDOW_MS, type SavedItem, type SavedItemsPage } from '@yuqu/contracts';
import { knowledgeApi, time, type SourceLocation } from './knowledge-ui';

interface NoteDraft { item: SavedItem; note: string }
interface MutationState { id: string; operation: 'save' | 'delete' }

function SavedCard({ item, playbackBusy, play, locate, editing, note, busy, mutating, error, onEdit, onNoteChange, onSave, onCancel, onDelete }: {
  item: SavedItem; playbackBusy: boolean; play: (mediaId: string, startMs: number, endMs: number) => Promise<void>;
  locate: (source: SourceLocation) => void; editing: boolean; note: string; busy: boolean; mutating: boolean; error: string;
  onEdit: () => void; onNoteChange: (value: string) => void; onSave: () => void; onCancel: () => void; onDelete: () => void;
}) {
  const source = item.content.segments[0] ?? item.content.citations[0];
  const momentMs = item.source.kind === 'playback-moment' ? item.source.positionMs : null;
  const anchorMs = momentMs ?? source?.startMs;
  const replayStart = momentMs !== null ? Math.max(0, momentMs - PLAYBACK_MOMENT_WINDOW_MS) : source?.startMs;
  const replayEnd = momentMs ?? item.content.segments.at(-1)?.endMs ?? source?.endMs;
  const label = momentMs !== null ? '记下刚才' : item.kind === 'answer' ? '回答' : '原文';
  return <article className="saved-card">
    <div className="saved-heading"><strong>{item.mediaTitle}</strong><span className="muted">{label} · {anchorMs !== undefined ? time(anchorMs) : '整期'}</span></div>
    {item.content.question ? <p className="saved-question">{item.content.question}</p> : null}
    {momentMs !== null && !item.content.segments.length ? <p className="muted">已保存时间点，暂无对应文稿。</p> : <p className="saved-text">{item.content.text}</p>}
    {item.content.citations.length ? <details><summary data-action="" aria-label={`查看保存时的引用（${item.content.citations.length}）`}><Icon name="cite" /></summary>
      {item.content.citations.map(citation => <blockquote key={`${item.id}:${citation.id}`}><span className="muted">[{citation.id}] {time(citation.startMs)}–{time(citation.endMs)}</span><p>{citation.text}</p>
        <button className="text-button" disabled={playbackBusy || !item.audioAvailable} onClick={() => { void play(item.mediaVersionId, citation.startMs, citation.endMs); }} data-action="" aria-label="本机回听这一段"><Icon name="rewind" /></button></blockquote>)}</details> : null}
    {editing ? <form className="note-form" onSubmit={event => { event.preventDefault(); onSave(); }}><label className="field"><span>我的备注</span><textarea aria-label={`备注 ${item.mediaTitle}`} value={note} maxLength={4000} onChange={event => onNoteChange(event.target.value)} disabled={busy} rows={3} /></label>
      <div className="source-actions"><button type="submit" disabled={mutating} data-action="" aria-label="保存备注"><Icon name="confirm" /></button><button type="button" className="text-button" disabled={mutating} onClick={onCancel} data-action="" aria-label="取消"><Icon name="close" /></button></div></form> : item.note ? <p className="saved-note">我的备注：{item.note}</p> : null}
    <div className="source-actions"><button className="text-button" onClick={() => locate({ mediaVersionId: item.mediaVersionId, title: item.mediaTitle, positionMs: anchorMs ?? 0, segmentId: momentMs === null ? item.content.segments[0]?.id : undefined, nonce: Date.now(), audioAvailable: item.audioAvailable })} data-action="" aria-label={'查看原文「' + item.mediaTitle + '」'}><Icon name="paper" /></button>
      {item.kind === 'excerpt' && replayStart !== undefined && replayEnd !== undefined && replayStart < replayEnd ? <button className="text-button" disabled={playbackBusy || !item.audioAvailable} onClick={() => { void play(item.mediaVersionId, replayStart, replayEnd); }} data-action="" aria-label={'本机回听「' + item.mediaTitle + '」'}><Icon name="rewind" /></button> : null}
      <button className="text-button" disabled={busy || editing} onClick={onEdit} data-action="" aria-label={editing ? '编辑中' : item.note ? '编辑备注' : '添加备注'}><Icon name="edit" /></button><button className="text-button" disabled={busy} onClick={onDelete} data-action="" aria-label={'删除收藏「' + item.mediaTitle + '」'}><Icon name="bin" /></button></div>
    {!item.audioAvailable ? <p className="muted">音频已清理，保存的内容仍可阅读。</p> : null}{error ? <p className="error" role="alert">{error}</p> : null}
  </article>;
}

export function SavedPanel({ currentMediaId, refreshToken, enabled, playbackBusy, play, locate }: {
  currentMediaId?: string; refreshToken: number; enabled: boolean; playbackBusy: boolean;
  play: (mediaId: string, startMs: number, endMs: number) => Promise<void>; locate: (source: SourceLocation) => void;
}) {
  const { decide, decision } = useDecision();
  const [onlyCurrent, setOnlyCurrent] = useState(false);
  const [page, setPage] = useState<SavedItemsPage | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [previous, setPrevious] = useState<(string | null)[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [draft, setDraft] = useState<NoteDraft | null>(null);
  const [mutation, setMutation] = useState<MutationState | null>(null);
  const [mutationError, setMutationError] = useState<{ id: string; message: string } | null>(null);
  const [notice, setNotice] = useState('');
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const mutationVersion = useRef(0);
  const mediaId = onlyCurrent ? currentMediaId : undefined;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; request.current?.abort(); }; }, []);
  useEffect(() => { setCursor(null); setPrevious([]); setPage(null); }, [mediaId]);
  useEffect(() => {
    if (!enabled) return;
    const epoch = ++generation.current; let request: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (document.hidden) return;
      request?.abort(); const controller = new AbortController(); request = controller; setBusy(true);
      const version = mutationVersion.current;
      try {
        const params = new URLSearchParams({ capabilities: 'playback-moment-v1' }); if (mediaId) params.set('mediaVersionId', mediaId); if (cursor) params.set('cursor', cursor);
        const result = await knowledgeApi<SavedItemsPage>(`/api/saved-items?${params}`, { signal: controller.signal });
        if (epoch === generation.current && version === mutationVersion.current && !controller.signal.aborted) { setPage(result); setError(''); }
      } catch (failure) {
        if (epoch === generation.current && !controller.signal.aborted) setError(failure instanceof Error ? failure.message : '收藏读取失败，请重试。');
      } finally { if (epoch === generation.current) setBusy(false); }
    };
    const tick = async () => { await load(); if (epoch === generation.current) timer = setTimeout(() => { void tick(); }, 5000); };
    void tick();
    return () => { ++generation.current; request?.abort(); clearTimeout(timer); };
  }, [mediaId, cursor, enabled, refreshToken, revision]);
  function beginEdit(item: SavedItem): void {
    if (draft && draft.item.id !== item.id) { setNotice('请先保存或取消当前备注，再编辑另一条收藏。'); return; }
    setNotice(''); setMutationError(null);
    setDraft(current => current?.item.id === item.id ? current : { item, note: item.note });
  }
  function cancelEdit(): void { if (!mutation) { setDraft(null); setMutationError(null); setNotice(''); } }
  async function saveDraft(): Promise<void> {
    const current = draft;
    if (!current || request.current) return;
    const controller = new AbortController(); request.current = controller; setMutation({ id: current.item.id, operation: 'save' }); setMutationError(null); setNotice('');
    mutationVersion.current++;
    try {
      const updated = await knowledgeApi<SavedItem>(`/api/saved-items/${encodeURIComponent(current.item.id)}`, { signal: controller.signal, method: 'PATCH', body: { note: current.note } });
      if (!mounted.current || controller.signal.aborted) return;
      mutationVersion.current++;
      setPage(value => value ? { ...value, items: value.items.map(item => item.id === updated.id ? updated : item) } : value);
      setDraft(null); setMutationError(null); setNotice('备注已保存。'); setRevision(value => value + 1);
    } catch (failure) {
      if (mounted.current && !controller.signal.aborted) setMutationError({ id: current.item.id, message: failure instanceof Error ? failure.message : '收藏更新失败，请重试。' });
    } finally {
      if (request.current === controller) { request.current = null; if (mounted.current) setMutation(null); }
    }
  }
  async function deleteItem(item: SavedItem): Promise<void> {
    if (request.current || !await decide(`删除「${item.mediaTitle}」的这条收藏${item.note || draft?.item.id === item.id ? '和备注' : ''}？原文与聊天记录会保留。`)) return;
    const controller = new AbortController(); request.current = controller; setMutation({ id: item.id, operation: 'delete' }); setMutationError(null); setNotice('');
    mutationVersion.current++;
    try {
      await knowledgeApi(`/api/saved-items/${encodeURIComponent(item.id)}`, { signal: controller.signal, method: 'DELETE' });
      if (!mounted.current || controller.signal.aborted) return;
      mutationVersion.current++;
      setDraft(current => current?.item.id === item.id ? null : current);
      setPage(current => current ? { ...current, items: current.items.filter(value => value.id !== item.id) } : current);
      setMutationError(null); setNotice('收藏已删除，原文与聊天记录仍保留。'); setRevision(value => value + 1);
    } catch (failure) {
      if (mounted.current && !controller.signal.aborted) setMutationError({ id: item.id, message: failure instanceof Error ? failure.message : '收藏删除失败，请重试。' });
    } finally {
      if (request.current === controller) { request.current = null; if (mounted.current) setMutation(null); }
    }
  }
  function renderCard(item: SavedItem) {
    const editing = draft?.item.id === item.id;
    const errorForItem = mutationError?.id === item.id ? mutationError.message : '';
    return <SavedCard key={item.id} item={item} playbackBusy={playbackBusy} play={play} locate={locate} editing={editing} note={editing ? draft!.note : item.note}
      busy={mutation?.id === item.id} mutating={Boolean(mutation)} error={errorForItem} onEdit={() => beginEdit(item)} onNoteChange={value => setDraft(current => current?.item.id === item.id ? { ...current, note: value } : current)}
      onSave={() => { void saveDraft(); }} onCancel={cancelEdit} onDelete={() => { void deleteItem(item); }} />;
  }
  const draftInPage = draft && page?.items.some(item => item.id === draft.item.id);
  return <section className="saved-panel" aria-label="收藏">{decision}<div className="panel-heading"><h2>收藏</h2><div className="section-tabs" aria-label="收藏范围">
    <button aria-pressed={!onlyCurrent} onClick={() => setOnlyCurrent(false)} data-action="" aria-label="全部收藏"><Icon name="list" /></button><button aria-pressed={onlyCurrent} disabled={!currentMediaId} onClick={() => setOnlyCurrent(true)} data-action="" aria-label="本集收藏"><Icon name="saved" /></button></div></div>
    <p className="muted">查看原文不改变播放。本机回听会接管收听，之后可返回原位置。</p>
    {notice ? <p className="muted" role="status">{notice}</p> : null}{error ? <p className="error" role="alert">{error}</p> : null}
    {!page ? error ? <div className="chat-empty"><p>收藏暂时读取失败。</p><button onClick={() => setRevision(value => value + 1)} disabled={busy} data-action="" aria-label="重试读取"><Icon name="refresh" /></button></div> : <p className="muted">正在读取收藏…</p> : !page.items.length ? <div className="chat-empty"><strong>{previous.length ? '这一页已经没有收藏' : '把有用的内容留下来'}</strong><p>{previous.length ? '可以返回上一页继续查看。' : '收听时点“记下刚才”，也可以在文稿和回答中收藏。'}</p>{previous.length ? <button disabled={busy} onClick={() => { setCursor(previous.at(-1) ?? null); setPrevious(previous.slice(0, -1)); }} data-action="" aria-label="返回上一页"><Icon name="back" /></button> : null}</div> : page.items.map(renderCard)}
    {draft && !draftInPage ? <div className="saved-card"><div className="saved-heading"><strong>正在编辑：{draft.item.mediaTitle}</strong><span className="muted">这条收藏当前不在本页</span></div>
      <form className="note-form" onSubmit={event => { event.preventDefault(); void saveDraft(); }}><label className="field"><span>我的备注</span><textarea aria-label={`备注 ${draft.item.mediaTitle}`} value={draft.note} maxLength={4000} onChange={event => setDraft(current => current ? { ...current, note: event.target.value } : current)} disabled={mutation?.id === draft.item.id} rows={3} /></label>
        <div className="source-actions"><button type="submit" disabled={Boolean(mutation)} data-action="" aria-label="保存备注"><Icon name="confirm" /></button><button type="button" className="text-button" disabled={Boolean(mutation)} onClick={cancelEdit} data-action="" aria-label="取消"><Icon name="close" /></button></div></form>
      {mutationError?.id === draft.item.id ? <p className="error" role="alert">{mutationError.message}</p> : null}</div> : null}
    {page && page.items.length > 0 && (previous.length > 0 || page.nextCursor) ? <div className="transcript-navigation"><button disabled={busy || !previous.length} onClick={() => { setCursor(previous.at(-1) ?? null); setPrevious(previous.slice(0, -1)); }} data-action="" aria-label="上一页"><Icon name="back" /></button>
      <button disabled={busy || !page.nextCursor} onClick={() => { setPrevious([...previous, cursor]); setCursor(page.nextCursor); }} data-action="" aria-label="下一页"><Icon name="next" /></button></div> : null}
  </section>;
}
