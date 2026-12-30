'use client';

import { useDecision } from './action-ui';

import { Artwork, Icon } from './artwork';
import { useEffect, useRef, useState } from 'react';
import type { AccountSession, BookPosition, Book, BookInfo, BookPreview, BookProgress } from '@yuqu/contracts';
import { download, forgetCopy, localCopies, openCopy, storageError } from './book-copy';
import { BookDirectory, BookReader } from './book-reader';

type Shelf = { books: Book[] };
type Reader = { book: Book; copy: Awaited<ReturnType<typeof openCopy>> };
const stats = (b: BookInfo) => [b.format.toUpperCase(), b.volumeCount > 0 ? b.volumeCount + ' 卷' : '', b.chapterCount + ' 节',
  b.paragraphCount.toLocaleString('zh-CN') + ' 段'].filter(Boolean).join(' · ');

export function BookPanel({ account, preferences }: { account: AccountSession; preferences: { size: number } }) {
  const owner = account.user.id;
  const { decide, decision } = useDecision();
  const [books, setBooks] = useState<Book[]>([]);
  const [copies, setCopies] = useState(new Set<string>());
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState('');
  const [retryDownload, setRetryDownload] = useState('');
  const [notice, setNotice] = useState('');
  const [expired, setExpired] = useState(false);
  const [adding, setAdding] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File>();
  const [title, setTitle] = useState('');
  const [preview, setPreview] = useState<BookPreview>();
  const [reader, setReader] = useState<Reader>();
  const [busy, setBusy] = useState('');
  const [received, setReceived] = useState(0);
  const interrupted = useRef<BookPosition | undefined>(undefined);
  const [locked, setLocked] = useState<{ id: string; version: string }>();
  const [resume, setResume] = useState<BookPosition>();
  const returning = useRef<string | null>(null);
  const shelfList = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (reader || busy || !returning.current) return;
    const index = books.findIndex(book => book.id === returning.current);
    returning.current = null;
    const button = shelfList.current?.children[index]?.querySelector<HTMLButtonElement>('.book-cover');
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: 'nearest' });
  }, [reader, books, busy]);
  const task = useRef<AbortController | null>(null);

  function clearForm() {
    setFile(undefined); setTitle(''); setPreview(undefined); setAdding(false);
  }
  function expire() {
    task.current?.abort();
    interrupted.current = undefined; setResume(undefined); setLocked(undefined);
    clearForm(); setReader(undefined); setBooks([]); setExpired(true);
  }
  async function request<T>(path: string, signal: AbortSignal, body?: FormData | object): Promise<T> {
    const form = body instanceof FormData;
    const response = await fetch('/api/books' + path, {
      method: body ? 'POST' : 'GET', cache: 'no-store', credentials: 'same-origin', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
      headers: { 'X-YuQu-Session': account.session.id, ...(body && !form ? { 'Content-Type': 'application/json' } : {}) },
      body: form ? body : body ? JSON.stringify(body) : undefined
    });
    const value = await response.json().catch(() => null);
    signal.throwIfAborted();
    if (response.status === 401 || response.status === 403) expire();
    if (response.status === 404 && reader) {
      interrupted.current = undefined; setResume(undefined); setReader(undefined); setBooks(current => current.filter(b => b.id !== reader.book.id));
      setError('云端书籍已移除。');
    }
    if (response.status === 409) setPreview(undefined);
    if (!response.ok || !value) throw new Error(value?.error?.message || '书籍服务暂不可用，请检查服务版本后重试。');
    return value;
  }
  async function run(name: string, action: (signal: AbortSignal) => Promise<void>) {
    if (task.current) return;
    const controller = new AbortController();
    task.current = controller;
    setBusy(name); setError(''); setNotice(''); setRetryDownload('');
    try { await action(controller.signal); }
    catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error && cause.constructor === Error ?
        cause.message : '操作未完成，请检查连接或存储空间后重试。');
    } finally {
      if (task.current === controller) { task.current = null; setBusy(''); }
    }
  }
  async function refresh(signal: AbortSignal) {
    const shelf = await request<Shelf>('', signal);
    setBooks(shelf.books);
    try {
      const local = await localCopies(owner, signal);
      signal.throwIfAborted();
      setCopies(local); setUnsupported(false);
    } catch { if (!signal.aborted) setUnsupported(true); }
  }
  useEffect(() => {
    void run('加载', refresh);
    const close = () => { task.current?.abort(); setReader(undefined); clearForm(); };
    window.addEventListener('pagehide', close);
    return () => { window.removeEventListener('pagehide', close); task.current?.abort(); task.current = null; };
  }, []);

  function upload() {
    if (!file) return;
    void run('上传', async signal => {
      if (file.size > 12 * 1024 * 1024) throw new Error('文件超过 12 MiB，请拆分后重试。');
      if (!/\.(txt|epub)$/iu.test(file.name)) throw new Error('请选择 TXT 或 EPUB 文件。');
      const data = new FormData();
      data.set('title', title.trim());
      data.set('file', file, /\.epub$/iu.test(file.name) ? 'book.epub' : 'book.txt');
      if (!preview) { setPreview(await request<BookPreview>('/preview', signal, data)); return; }
      data.set('previewToken', preview.previewToken);
      const result = await request<{ book: Book; duplicate: boolean }>('', signal, data);
      clearForm();
      setNotice(result.duplicate ? '这本书已在云端，保留原书名与进度。' : '已保存到个人云端，点云朵图标下载后阅读。');
      await refresh(signal);
    });
  }
  function saveLocal(book: Book) {
    setReceived(0);
    void run(book.id, async signal => {
      // Native storage and WebCrypto promises may outlive cancellation. Release
      // the controls immediately and fence any delayed progress or commit.
      const idle = new AbortController();
      const active = AbortSignal.any([signal, idle.signal]);
      let timer: number | undefined;
      const watch = () => {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => idle.abort(), 75000);
      };
      const stopped = new Promise<never>((_, reject) => {
        active.addEventListener('abort', () => reject(active.reason), { once: true });
      });
      watch();
      try {
        await Promise.race([stopped, download(owner, book, path => {
          active.throwIfAborted();
          return request(path, active);
        }, active, count => {
          active.throwIfAborted();
          watch();
          setReceived(count);
        })]);
        active.throwIfAborted();
      } catch (cause) {
        if (!signal.aborted) setRetryDownload(book.id);
        if (idle.signal.aborted) throw new Error('下载或加密保存超时。请检查连接和浏览器存储权限后重试。');
        throw cause;
      } finally {
        window.clearTimeout(timer);
      }
      signal.throwIfAborted();
      setCopies(current => new Set(current).add(book.id));
      returning.current = book.id;
      setNotice('「' + book.title + '」已加密保存，点封面阅读。');
    });
  }
  async function remove(book: Book, cloud: boolean) {
    if (!await decide(cloud ? '从个人云端永久删除「' + book.title + '」和阅读进度？其他设备将无法再打开，无法撤销。' :
      '只移除此浏览器中的「' + book.title + '」？云端书籍和进度将保留。')) return;
    // A local removal must not leave a live cloud-delete button under the pointer.
    const index = books.findIndex(item => item.id === book.id);
    shelfList.current?.children[index]?.querySelector('details')?.removeAttribute('open');
    returning.current = book.id;
    void run('移除', async signal => {
      if (cloud) await request('/' + book.id + '/remove', signal, {});
      if (copies.has(book.id)) await forgetCopy(owner, book, signal);
      setNotice(cloud ? '已删除云端书籍。' : '已移除本机副本，云端书籍和进度已保留。');
      await refresh(signal);
    });
  }
  function read(book: Pick<Book, 'id' | 'contentVersion'>) {
    void run('阅读', async signal => {
      const shelf = await request<Shelf>('', signal);
      const fresh = shelf.books.find(b => b.id === book.id && b.contentVersion === book.contentVersion);
      if (!fresh) {
        interrupted.current = undefined; setResume(undefined); setLocked(undefined);
        setBooks(shelf.books); throw new Error('云端书籍已移除。');
      }
      const copy = await openCopy(owner, fresh, signal);
      signal.throwIfAborted();
      setResume(locked ? interrupted.current : undefined);
      setLocked(undefined); setReader({ book: fresh, copy });
    });
  }
  useEffect(() => {
    if (!reader) return;
    const controller = new AbortController();
    let checking = false;
    const validate = async () => {
      if (checking || document.hidden || controller.signal.aborted) return;
      checking = true;
      try {
        const shelf = await request<Shelf>('', controller.signal);
        if (!shelf.books.some(b => b.id === reader.book.id && b.contentVersion === reader.book.contentVersion)) {
          interrupted.current = undefined; setResume(undefined);
          setReader(undefined); setBooks(shelf.books); setError('云端书籍已移除。');
        }
      } catch {
        // Drop the decrypted reader. Retain only coordinates, bound to this
        // mounted session and immutable book, until a fresh authorized read.
        if (!controller.signal.aborted) {
          setLocked({ id: reader.book.id, version: reader.book.contentVersion });
          setReader(undefined);
        }
      } finally { checking = false; }
    };
    window.addEventListener('focus', validate);
    const timer = setInterval(validate, 30000);
    return () => { controller.abort(); window.removeEventListener('focus', validate); clearInterval(timer); };
  }, [reader]);

  if (expired) return <p role="alert">登录已变化，请重新登录。</p>;
  if (locked) return <section className="book-reader interrupted">
    {decision}<h2>阅读已暂停</h2>
    <p role="alert">{error || '暂时无法验证登录，已隐藏本机内容。请检查连接后重试。'}</p>
    {interrupted.current && <p>有进度尚未同步。重新验证后可在原位置重试保存。</p>}
    <button className="primary" disabled={!!busy} onClick={() => read({ id: locked.id, contentVersion: locked.version })} data-action="" aria-label={busy ? '正在验证…' : '重新验证并继续'}><Icon name="refresh" /></button>
    <button disabled={!!busy} onClick={async () => {
      if (interrupted.current && !await decide('放弃这本书尚未同步的进度并返回书架？')) return;
      interrupted.current = undefined; setResume(undefined); setLocked(undefined); setBooks([]);
      void run('加载', refresh);
    }} data-action="" aria-label="返回书架"><Icon name="back" /></button>
  </section>;
  if (reader) return <BookReader {...reader} preferences={preferences} interrupted={resume}
    moved={position => { interrupted.current = position; }}
    close={() => {
      returning.current = reader.book.id; interrupted.current = undefined; setResume(undefined);
      setReader(undefined); void run('加载', refresh);
    }}
    persist={async (position, signal) => {
      await request<{ progress: BookProgress }>('/' + reader.book.id + '/progress', signal, position);
      if (interrupted.current === position) interrupted.current = undefined;
    }} />;
  return <section className="library-panel book-panel" aria-label="个人书架">
    {decision}
    <div className="library-heading">
      <div><h2>我的书架</h2><span className="muted">个人云端 · 仅自己可见</span></div>
      {!adding ? <button className="text-button" aria-label="刷新书架" title="刷新书架" disabled={!!busy} onClick={() => void run('加载', refresh)} data-action=""><Icon name="refresh" /></button> : null}
      <button className={adding ? '' : 'primary'} disabled={!!busy} onClick={() => {
        setError(''); setNotice(''); if (adding) clearForm(); else setAdding(true);
      }} data-action="" aria-label={adding ? '取消导入' : '导入书籍'}><Icon name={adding ? 'close' : 'add'} /></button>
    </div>
    <div className="library-content">
      {adding ? <form className="book-form import-form" onSubmit={e => { e.preventDefault(); if (!preview) upload(); }}>
        <div className="field">书籍文件
          <div className="file-picker">
            <button type="button" data-action="" aria-label="选择 TXT 或 EPUB 文件" disabled={!!busy}
              onClick={() => picker.current?.click()}><Icon name="folder" /></button>
            <span aria-live="polite">{file?.name || '尚未选择文件'}</span>
          </div>
          <input type="file" hidden ref={picker} accept=".txt,.epub" disabled={!!busy} onChange={e => {
          const selected = e.target.files?.[0]; setFile(selected); setTitle(selected?.name.replace(/\.[^.]+$/u, '').slice(0, 120) ?? '');
          setPreview(undefined); setError('');
        }} /></div>
        <label className="field">书名<input value={title} onChange={e => { setTitle(e.target.value); setPreview(undefined); setError(''); }}
          maxLength={120} required disabled={!!busy} placeholder="输入显示在书架上的名称" /></label>
        <p className="muted">支持 UTF-8 TXT 和无 DRM 的 EPUB，限 12 MiB、3000 节。TXT 用 # 卷名、## 章名、### 节名单独一行。</p>
        {preview ? <div className="book-preview">
          <strong>目录预览</strong><p className="muted">{stats(preview)} · 尚未入库</p>
          <BookDirectory chapters={preview.chapters} />
        </div> : null}
        <p className="book-private">{preview ? '确认后再次上传并加密保存到个人云端，不自动下载。' :
          '预览会将文件上传到鱼趣，确认前不保存。不转写，不发送给第三方。'}</p>
        <button className="primary" type="button" title={!file ? "请先选择文件" : !title.trim() ? "请填写书名" : undefined} onClick={upload} disabled={!file || !title.trim() || !!busy} data-action="" aria-label={busy === '上传' ? '处理中…' : preview ? '确认导入' : '上传并预览'}><Icon name={busy === '上传' ? 'spin' : preview ? 'confirm' : 'upload'} /></button>
      </form> : null}
      {error && !retryDownload ? <p className="error" role="alert">{error} <button disabled={!!busy} onClick={() => void run('加载', refresh)} data-action="" aria-label="刷新书架"><Icon name="refresh" /></button></p> : null}
      {unsupported ? <p className="error" role="alert">{storageError}</p> : null}
      {notice ? <p role="status" className="muted">{notice}</p> : null}
      {!books.length && !adding ? <div className="book-empty"><strong>{busy ? '正在读取书架…' : '从第一本书开始'}</strong>
        <p className="muted">导入自己的 TXT 或 EPUB。书籍保存在云端，点击下载后才会在这台设备上保存加密副本。</p></div> : null}
      {books.length ? <ul ref={shelfList} className="library-list">{books.map(book => {
        const local = copies.has(book.id);
        const failed = !!error && retryDownload === book.id;
        const label = local ? book.progress ? '继续阅读' : '开始阅读' : failed ? '重试下载' : '下载';
        return <li key={book.id}>
          <button className="book-cover" disabled={!!busy || unsupported}
            aria-label={(local ? label : '定位下载按钮') + '「' + book.title + '」'} title={local ? label : '仅云端，点下载后可阅读'}
            onClick={event => {
              if (local) read(book);
              else {
                event.currentTarget.closest('li')?.querySelector<HTMLButtonElement>('.library-actions .primary')?.focus();
                setNotice('「' + book.title + '」仅在云端，请点下载后阅读。');
              }
            }}><Artwork seed={book.title} book /><strong className="item-title">{book.title}</strong></button>
          <div className="library-actions">{busy === book.id ? <>
            <div className="book-transfer" role="status"><progress aria-label={'下载进度 ' + book.title} max={book.paragraphCount} value={received} />
              <span>{received === book.paragraphCount ? '加密保存中' : Math.floor(received * 100 / book.paragraphCount) + '%'}</span></div>
            <button className="cancel-transfer" aria-label={'取消下载 ' + book.title} title="取消下载" onClick={() => { task.current?.abort(); setNotice('已取消下载「' + book.title + '」，云端书籍保留。'); }} data-action=""><Icon name="close" /></button></> :
            local ? <span className="book-state" data-resume={!!book.progress} title={stats(book)}>
              {book.progress ? '第 ' + (book.progress.chapterIndex + 1) + ' 节' : '已下载'}</span> :
            <button className="primary book-state" title={label + '到本机 · ' + stats(book)} aria-label={label + '「' + book.title + '」到本机'}
              disabled={!!busy || unsupported} onClick={() => saveLocal(book)} data-action=""><Icon name={failed ? 'refresh' : 'cloud'} /></button>}
            <details hidden={busy === book.id} className="item-manage"><summary title="管理书籍" aria-label={`管理 ${book.title}`} data-action=""><Icon name="more" /></summary><div>
              {local ? <button aria-label={'移除本机副本 ' + book.title} disabled={!!busy} onClick={() => remove(book, false)} data-action=""><Icon name="unlink" /></button> : null}
              <button className="error" aria-label={'删除云端书籍 ' + book.title} disabled={!!busy} onClick={() => remove(book, true)} data-action=""><Icon name="eraseCloud" /></button>
            </div></details>
            {failed ? <p role="alert" className="error">{error}</p> : null}
          </div>
        </li>;
      })}</ul> : null}
    </div>
  </section>;
}
