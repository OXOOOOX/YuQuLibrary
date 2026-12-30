'use client';

import { useDecision } from './action-ui';

import { Icon } from './artwork';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ProgressWrites, ReadingProgress } from './book-progress';
import { readingSlots, readingWindow } from './book-window';
import type { Book, BookChapter, BookNode, BookPosition } from '@yuqu/contracts';
import { invalidCopy, pageSize, type openCopy } from './book-copy';

type Branch = BookNode & { children: Branch[] };
export function BookDirectory({ chapters, current, jump }: {
  chapters: BookChapter[]; current?: number; jump?: (index: number) => void;
}) {
  const roots: Branch[] = [], known = new Map<string, Branch>(), expanded = new Set<string>();
  let volume: BookNode | undefined;
  for (const c of chapters) {
    if (c.volume !== volume?.title) volume = c.volume ? { id: 'v' + c.index, kind: 'volume', title: c.volume, index: c.index } : undefined;
    const path = c.path ?? [...(volume ? [volume] : []), { id: 'c' + c.index, kind: 'chapter' as const, title: c.title, index: c.index }];
    let list = roots;
    for (const node of path) {
      let branch = known.get(node.id);
      if (!branch) { branch = { ...node, children: [] }; list.push(branch); known.set(node.id, branch); }
      if (current === c.index) expanded.add(node.id);
      list = branch.children;
    }
  }
  const [toggled, setToggled] = useState(new Set<string>());
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = container.current, active = box?.querySelector<HTMLElement>('[aria-current="location"]');
    if (box && active) box.scrollTop += active.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 2;
  }, []);
  const render = (nodes: Branch[]) => <ul>{nodes.map(n => {
    const c = chapters[n.index], self = !c.path ? n.kind === 'chapter' : c.path.at(-1)?.id === n.id;
    const label = <>{n.title}{self ? <small>{c.paragraphCount} 段</small> : null}</>;
    const row = jump ? <button type="button" aria-current={self && current === n.index ? 'location' : undefined}
      onClick={event => { event.preventDefault(); jump(n.index); }}>{label}</button> : <span>{label}</span>;
    const open = (current === undefined || expanded.has(n.id)) !== toggled.has(n.id);
    return <li key={n.id}>{n.children.length ? <>
      <div className="book-branch">
        <button type="button" aria-expanded={open} aria-label={(open ? '收起' : '展开') + n.title} onClick={() => setToggled(previous => {
          const next = new Set(previous);
          if (next.has(n.id)) next.delete(n.id); else next.add(n.id);
          return next;
        })} data-action=""><svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d={open ? 'M3 6l5 5 5-5' : 'M6 3l5 5-5 5'} />
          </svg></button>
        {row}
      </div>
      {open ? render(n.children) : null}</> : row}</li>;
  })}</ul>;
  return <div className="book-tree" ref={container}>{render(roots)}</div>;
}

type Slice = { index: number; start: number; number: number; lines: string[] };
type ReaderProps = {
  preferences: { size: number }; interrupted?: BookPosition;
  moved: (at: BookPosition) => void;
  book: Book; copy: Awaited<ReturnType<typeof openCopy>>; close: () => void;
  persist: (position: BookPosition, signal: AbortSignal) => Promise<void>;
};
const locationOf = (node: HTMLElement): BookPosition => ({ chapterIndex: Number(node.dataset.chapter), offset: Number(node.dataset.offset) });
function visible(box: HTMLElement) {
  const top = box.getBoundingClientRect().top + 8;
  return Array.from(box.querySelectorAll<HTMLElement>('[data-offset]')).find(node => node.getBoundingClientRect().bottom > top);
}
export function BookReader({ book, copy, close, persist, preferences, interrupted, moved }: ReaderProps) {
  const { chapters } = copy;
  const initial = interrupted ?? book.progress ?? undefined;
  const slots = useMemo(() => readingSlots(chapters), [chapters]);
  const rendered = useRef<Slice[]>([]);
  const resizing = useRef(false);
  const box = useRef<HTMLDivElement>(null), pending = useRef<AbortController | null>(null);
  const { decide, decision } = useDecision();
  const [slices, setSlices] = useState<Slice[]>([]);
  const [current, setCurrent] = useState(initial?.chapterIndex ?? 0);
  const [directory, setDirectory] = useState(false);
  const directoryButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (directory) {
      const active = box.current?.parentElement?.querySelector<HTMLElement>('[aria-current="location"]');
      active?.focus({ preventScroll: true });
    }
  }, [directory]);
  const [loadError, setLoadError] = useState(false);
  const [saveError, setSaveError] = useState(!!interrupted);
  const [size, setSize] = useState(preferences.size), [speed, setSpeed] = useState(0);
  const [progress] = useState(() => new ReadingProgress(initial));
  const [writes] = useState(() => new ProgressWrites(interrupted));
  const center = useRef(-1), saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const live = useRef(false);
  const session = useRef(new AbortController());
  function save(retry = false) {
    clearTimeout(saveTimer.current);
    return writes.flush(async next => {
      if (live.current) await persist(next, AbortSignal.any([session.current.signal, AbortSignal.timeout(8000)]));
    }, failed => { if (live.current) setSaveError(failed); }, retry);
  }
  async function back() {
    setSpeed(0);
    if (writes.needsRetry) {
      if (await decide('「' + book.title + '」的阅读进度未保存。放弃本次进度并返回书架？取消后可重试。')) close();
      return;
    }
    await save();
    if (live.current && !writes.unsaved) close();
  }
  const pinned = useRef<{ node: HTMLElement; ratio: number; width: number; height: number } | null>(null);
  function restoreLayout() {
    const pin = pinned.current, viewport = box.current;
    if (!pin?.node.isConnected || !viewport) return;
    const rect = pin.node.getBoundingClientRect();
    viewport.scrollTop += rect.top - viewport.getBoundingClientRect().top - pin.ratio * rect.height;
    progress.align(viewport.scrollTop);
    pin.width = viewport.clientWidth; pin.height = viewport.clientHeight;
  }
  function range(number: number) {
    const viewport = box.current!;
    return readingWindow(slots, number, viewport.clientHeight, parseFloat(getComputedStyle(viewport).lineHeight));
  }
  function reflow() {
    const pin = pinned.current;
    if (!box.current || !pin?.node.isConnected) return;
    restoreLayout();
    const number = Number(pin.node.dataset.slice), { start, end } = range(number);
    const pages = rendered.current;
    if (pages[0]?.number === start && pages.at(-1)?.number === end - 1) return;
    if (!pending.current) {
      resizing.current = true;
      void load(number);
    }
  }
  useLayoutEffect(() => {
    reflow();
    const observer = new ResizeObserver(reflow);
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, [size]);
  function beginScroll() { progress.scrolling = true; }
  function observe(source: 'scroll' | 'selection' | 'layout') {
    if (!box.current || resizing.current) return;
    const viewport = box.current, pin = pinned.current;
    if (pin?.node.isConnected && (viewport.clientWidth !== pin.width || viewport.clientHeight !== pin.height)) {
      restoreLayout();
      return;
    }
    const anchor = visible(viewport);
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    pinned.current = { node: anchor, width: viewport.clientWidth, height: viewport.clientHeight,
      ratio: (rect.top - viewport.getBoundingClientRect().top) / rect.height };
    const at = locationOf(anchor), number = Number(anchor.dataset.slice);
    setCurrent(at.chapterIndex);
    if (progress.observe(at, viewport.scrollTop, source)) {
      writes.move(at); moved(at);
      clearTimeout(saveTimer.current); saveTimer.current = setTimeout(save, 350);
    }
    if (Math.abs(center.current - number) >= 2 && !pending.current) void load(number);
  }
  // Preserve the visible line while extending either edge of the decrypted window.
  async function load(number: number, target?: BookPosition, selected = false) {
    pending.current?.abort();
    const controller = new AbortController(); pending.current = controller;
    const signal = controller.signal;
    try {
      const { start, end } = range(number);
      const cache = new Map(rendered.current.map(s => [s.number, s]));
      const next = await Promise.all(slots.slice(start, end).map(async (slot, i) => {
        const existing = cache.get(start + i);
        return existing ?? { ...slot, number: start + i, lines: await copy.page(slot.index, slot.start, signal) };
      }));
      const viewport = box.current;
      if (!viewport || signal.aborted) return;
      const anchor = visible(viewport), top = anchor?.getBoundingClientRect().top;
      // Fast scrolling may have moved the viewport outside the proposed window
      // while IndexedDB was reading. Never discard that visible anchor.
      if (!target && !resizing.current && anchor) {
        const current = Number(anchor.dataset.slice);
        if (current < start || current >= end) { void load(current); return; }
      }
      rendered.current = next;
      center.current = number;
      flushSync(() => { setSlices(next); if (target) setDirectory(false); setLoadError(false); });
      if (target) {
        if (selected || !pinned.current) viewport.focus({ preventScroll: true });
        pinned.current = null;
        const element = viewport.querySelector<HTMLElement>('[data-chapter="' + target.chapterIndex + '"][data-offset="' + target.offset + '"]');
        if (element) viewport.scrollTop += element.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
      } else if (resizing.current) restoreLayout();
      else if (anchor?.isConnected && top !== undefined) viewport.scrollTop += anchor.getBoundingClientRect().top - top;
      resizing.current = false;
      pending.current = null;
      observe(selected ? 'selection' : 'layout');
      // Catch a resize that landed during decryption, without waiting for a scroll.
      const latest = range(number);
      if (latest.start !== start || latest.end !== end) reflow();
    } catch {
      if (!signal.aborted) { setLoadError(true); setSpeed(0); resizing.current = false; pending.current = null; }
    }
  }
  function jump(at: BookPosition, selected = false) {
    const page = slots.findIndex(s => s.index === at.chapterIndex && s.start === Math.floor(at.offset / pageSize) * pageSize);
    if (page >= 0) void load(page, at, selected);
  }
  useEffect(() => {
    session.current = new AbortController();
    live.current = true;
    jump(initial ?? { chapterIndex: 0, offset: 0 });
    const flush = () => { void save(); };
    window.addEventListener('pagehide', flush);
    return () => {
      live.current = false; session.current.abort(); pending.current?.abort(); window.removeEventListener('pagehide', flush); clearTimeout(saveTimer.current);
    };
  }, []);
  useEffect(() => {
    if (!speed || directory) return;
    let previous = performance.now(), remainder = 0, frame: number;
    function tick(now: number) {
      const viewport = box.current;
      if (!viewport) return;
      remainder += Math.min(80, now - previous) * speed / 1000; previous = now;
      if (!pending.current && rendered.current.at(-1)?.number === slots.length - 1 && viewport.scrollHeight - viewport.scrollTop <= viewport.clientHeight + 1) {
        setSpeed(0); return;
      }
      if (remainder >= 1) { beginScroll(); viewport.scrollTop += Math.floor(remainder); remainder %= 1; }
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [speed, directory]);
  const chapter = chapters[current];
  const context = chapter.path?.slice(0, -1).map(n => n.title).join(' / ') || chapter.volume;
  return <section className="book-reader" aria-label="书籍阅读" onKeyDown={event => {
    if (event.key === 'Escape' && directory) {
      setDirectory(false);
      directoryButton.current?.focus();
    }
  }}>
    {decision}
    <div className="book-tools">
      <button aria-label="返回书架" title="返回书架" onClick={() => void back()} data-action=""><Icon name="back" /></button>
      <strong>{book.title}</strong>
      <button ref={directoryButton} title={directory ? '收起目录' : '目录'} aria-label={directory ? '收起目录' : '目录'} aria-expanded={directory} onClick={() => setDirectory(!directory)} aria-controls="book-content" data-action=""><Icon name={directory ? 'close' : 'tree'} /></button>
    </div>
    <div className="book-tools">
      <div className="book-location">
        <span>{context}</span>
        <span>{current + 1} / {chapters.length} · {chapter.title}</span>
      </div>
      <label className="reading-tool" title="字号"><Icon name="font" /><select aria-label="字号" value={size} onChange={e => {
        preferences.size = Number(e.target.value); setSize(preferences.size);
      }}>
        {[16,18,21,24,28].map(v => <option key={v} value={v}>{v}</option>)}</select>
      </label>
      <label className="reading-tool roll-mode" title="滚动速度">
        <span aria-hidden="true"><Icon name={speed ? 'speed' : 'hand'} />{speed || null}<Icon name="down" /></span>
        <select aria-label="滚动速度" value={speed} onChange={e => setSpeed(Number(e.target.value))}>
          <option value="0">手动滚动</option><option value="16">慢速 · 16 像素/秒</option>
          <option value="32">中速 · 32 像素/秒</option><option value="56">快速 · 56 像素/秒</option>
        </select>
      </label>
    </div>
    {loadError ? <p role="alert" className="error">{invalidCopy} <button onClick={() => jump(initial && initial.chapterIndex === current ? initial : { chapterIndex: current, offset: 0 })} data-action="" aria-label="重试读取正文"><Icon name="refresh" /></button></p> : null}
    {saveError ? <p role="alert" className="error">阅读进度未保存。可重试或返回书架时放弃本次进度。 <button onClick={() => void save(true)} data-action="" aria-label="重试保存进度"><Icon name="refresh" /></button></p> : null}
    <div id="book-content" className="book-view">
      {directory ? <BookDirectory chapters={chapters} current={current} jump={chapterIndex => jump({ chapterIndex, offset: 0 }, true)} /> : null}
      <div ref={box} tabIndex={0} aria-label="连续正文" className="book-paper" style={{ fontSize: size }}
        onWheel={beginScroll} onPointerDown={beginScroll} onTouchMove={beginScroll}
        onKeyDown={event => { if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) beginScroll(); }}
        onScroll={() => observe('scroll')} onScrollEnd={() => { progress.scrolling = false; }}>
        {slices.map(s => {
          const item = chapters[s.index];
          const part = item.path?.find(n => n.kind === 'part' && n.index === s.index && n.title === s.lines[0]?.trim());
          return <div key={s.number}>
          {!s.start ? <h2 data-chapter={s.index} data-slice={s.number} data-offset={0}>
            {item.path?.slice(0, -1).filter(n => n.index === s.index && (n.kind !== 'part' || n === part)).map(n =>
              <small key={n.id}>{n === part ? s.lines[0] : n.title}</small>)}
            {item.title}
          </h2> : null}
          {s.lines.map((line, i) => i + s.start === 0 && (part || (book.format === 'epub' && line === item.title)) ? null : <p key={i} data-slice={s.number} data-chapter={s.index} data-offset={s.start + i}>{line}</p>)}
        </div>; })}
        {slices.at(-1)?.number === slots.length - 1 ? <div className="book-end">全书完</div> : null}
      </div>
    </div>
  </section>;
}
