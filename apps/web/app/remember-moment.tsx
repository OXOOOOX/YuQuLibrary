'use client';

import { useEffect, useRef, useState } from 'react';
import type { SavedItem } from '@yuqu/contracts';
import { knowledgeApi, KnowledgeRequestError, time } from './knowledge-ui';

interface Moment { mediaVersionId: string; positionMs: number; title: string }
interface Attempt extends Moment { requestId: string }

export function RememberMoment({ capture, available, busy, onSaved }: {
  capture: () => Moment | null; available: boolean; busy: boolean; onSaved: () => void;
}) {
  const active = useRef<AbortController | null>(null);
  const retry = useRef<Attempt | null>(null);
  const lastSaved = useRef<{ mediaVersionId: string; at: number } | null>(null);
  const [status, setStatus] = useState<'ready' | 'saving' | 'retry'>('ready');
  const [notice, setNotice] = useState('');
  useEffect(() => () => { active.current?.abort(); }, []);

  async function remember() {
    if (busy || active.current) return;
    let attempt = retry.current;
    if (!attempt) {
      const moment = capture();
      if (!moment) { setNotice('播放位置尚未就绪，请稍后再试。'); return; }
      if (lastSaved.current?.mediaVersionId === moment.mediaVersionId && performance.now() - lastSaved.current.at < 600) return;
      attempt = { ...moment, requestId: crypto.randomUUID() };
    }
    const controller = new AbortController();
    active.current = controller;
    const { requestId, mediaVersionId, positionMs, title } = attempt;
    const label = `「${title}」${time(positionMs)}`;
    setStatus('saving'); setNotice('');
    try {
      const item = await knowledgeApi<SavedItem>('/api/saved-items', {
        signal: controller.signal, body: { requestId, mediaVersionId, source: { kind: 'playback-moment', positionMs } }
      });
      if (controller.signal.aborted) return;
      if (item.mediaVersionId !== mediaVersionId || item.source?.kind !== 'playback-moment' || item.source.positionMs !== positionMs) throw new Error();
      retry.current = null;
      lastSaved.current = { mediaVersionId, at: performance.now() };
      setStatus('ready'); setNotice(`已记下${label}`); onSaved();
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof KnowledgeRequestError && failure.status >= 400 && failure.status < 500 && failure.status !== 408 && failure.status !== 429) {
        retry.current = null; setStatus('ready'); setNotice(failure.message);
      } else {
        retry.current = attempt; setStatus('retry'); setNotice(`${label} 的保存结果尚未确认。`);
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  }

  return <div className="remember-moment">
    <button type="button" disabled={busy || status === 'saving' || (!available && status !== 'retry')} onClick={() => { void remember(); }}>
      <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M5 3.5h10v13l-5-3.5-5 3.5z" strokeLinejoin="round" /></svg>
      {status === 'saving' ? '正在记下…' : status === 'retry' ? '重试保存' : '记下刚才'}
    </button>
    <span role="status">{notice}</span>
  </div>;
}
