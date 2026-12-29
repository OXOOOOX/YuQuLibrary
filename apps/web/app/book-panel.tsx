'use client';

import { useEffect, useRef, useState } from 'react';
import type { AccountSession, Book, BookInfo, BookPreview, BookProgress } from '@yuqu/contracts';
import { download, forgetCopy, localCopies, openCopy, storageError } from './book-copy';
import { BookDirectory, BookReader } from './book-reader';

type Shelf = { books: Book[] };
type Reader = { book: Book; copy: Awaited<ReturnType<typeof openCopy>> };
const stats = (b: BookInfo) => [b.format.toUpperCase(), b.volumeCount > 0 ? b.volumeCount + ' 卷' : '', b.chapterCount + ' 节',
  b.paragraphCount.toLocaleString('zh-CN') + ' 段'].filter(Boolean).join(' · ');

export function BookPanel({ account }: { account: AccountSession }) {
  const owner = account.user.id;
  const [books, setBooks] = useState<Book[]>([]);
  const [copies, setCopies] = useState(new Set<string>());
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [expired, setExpired] = useState(false);
  const [adding, setAdding] = useState(false);
  const [file, setFile] = useState<File>();
  const [title, setTitle] = useState('');
  const [preview, setPreview] = useState<BookPreview>();
  const [reader, setReader] = useState<Reader>();
  const [busy, setBusy] = useState('');
  const [received, setReceived] = useState(0);
  const task = useRef<AbortController | null>(null);

  function clearForm() {
    setFile(undefined); setTitle(''); setPreview(undefined); setAdding(false);
  }
  function expire() {
    task.current?.abort();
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
    if (response.status === 401) expire();
    if (response.status === 404 && reader) {
      setReader(undefined); setBooks(current => current.filter(b => b.id !== reader.book.id));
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
    setBusy(name); setError(''); setNotice('');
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
      setNotice(result.duplicate ? '这本书已在云端，保留原书名与进度。' : '已保存到个人云端。点击「下载」后可在这里阅读。');
      await refresh(signal);
    });
  }
  function saveLocal(book: Book) {
    setReceived(0);
    void run(book.id, async signal => {
      await download(owner, book, path => request(path, signal), signal, setReceived);
      signal.throwIfAborted();
      setCopies(current => new Set(current).add(book.id));
      setNotice('已下载并加密保存在此浏览器。');
    });
  }
  function remove(book: Book, cloud: boolean) {
    if (!window.confirm(cloud ? '从个人云端永久删除「' + book.title + '」和阅读进度？其他设备将无法再打开，无法撤销。' :
      '只移除此浏览器中的「' + book.title + '」？云端书籍和进度将保留。')) return;
    void run('移除', async signal => {
      if (cloud) await request('/' + book.id + '/remove', signal, {});
      if (copies.has(book.id)) await forgetCopy(owner, book, signal);
      setNotice(cloud ? '已删除云端书籍。' : '已移除本机副本，云端书籍和进度已保留。');
      await refresh(signal);
    });
  }
  function read(book: Book) {
    void run('阅读', async signal => {
      const fresh = (await request<Shelf>('', signal)).books.find(b => b.contentVersion === book.contentVersion);
      if (!fresh) { await refresh(signal); throw new Error('云端书籍已移除。'); }
      const copy = await openCopy(owner, fresh, signal);
      signal.throwIfAborted();
      setReader({ book: fresh, copy });
    });
  }
  useEffect(() => {
    if (!reader) return;
    const controller = new AbortController();
    const validate = async () => {
      if (document.hidden) return;
      try {
        const shelf = await request<Shelf>('', controller.signal);
        if (!shelf.books.some(b => b.contentVersion === reader.book.contentVersion)) {
          setReader(undefined); setBooks(shelf.books); setError('云端书籍已移除。');
        }
      } catch { if (!controller.signal.aborted) { setReader(undefined); setError('无法验证登录，请重新打开书籍。'); } }
    };
    window.addEventListener('focus', validate);
    const timer = setInterval(validate, 30000);
    return () => { controller.abort(); window.removeEventListener('focus', validate); clearInterval(timer); };
  }, [reader]);

  if (expired) return <p role="alert">登录已变化，请重新登录。</p>;
  if (reader) return <BookReader {...reader} close={() => { setReader(undefined); void run('加载', refresh); }}
    persist={async (position, signal) => {
      await request<{ progress: BookProgress }>('/' + reader.book.id + '/progress', signal, position);
    }} />;
  return <section className="library-panel book-panel" aria-label="个人书架">
    <div className="library-heading">
      <div><h2>我的书架</h2><span className="muted">个人云端 · 仅自己可见</span></div>
      {!adding ? <button className="text-button" disabled={!!busy} onClick={() => void run('加载', refresh)}>刷新</button> : null}
      <button className={adding ? '' : 'primary'} disabled={!!busy} onClick={() => {
        setError(''); setNotice(''); if (adding) clearForm(); else setAdding(true);
      }}>{adding ? '取消导入' : '导入书籍'}</button>
    </div>
    <div className="library-content">
      {adding ? <form className="book-form import-form" onSubmit={e => { e.preventDefault(); if (!preview) upload(); }}>
        <label className="field">选择文件<input type="file" accept=".txt,.epub" disabled={!!busy} onChange={e => {
          const selected = e.target.files?.[0]; setFile(selected); setTitle(selected?.name.replace(/\.[^.]+$/u, '').slice(0, 120) ?? '');
          setPreview(undefined); setError('');
        }} /></label>
        <label className="field">书名<input value={title} onChange={e => { setTitle(e.target.value); setPreview(undefined); setError(''); }}
          maxLength={120} required disabled={!!busy} placeholder="输入显示在书架上的名称" /></label>
        <p className="muted">支持 UTF-8 TXT 和无 DRM 的 EPUB，限 12 MiB、3000 节。TXT 用 # 卷名、## 章名、### 节名单独一行。</p>
        {preview ? <div className="book-preview">
          <strong>目录预览</strong><p className="muted">{stats(preview)} · 尚未入库</p>
          <BookDirectory chapters={preview.chapters} />
        </div> : null}
        <p className="book-private">{preview ? '确认后再次上传并加密保存到个人云端，不自动下载。' :
          '预览会将文件上传到鱼趣，确认前不保存。不转写，不发送给第三方。'}</p>
        <button className="primary" type="button" onClick={upload} disabled={!file || !title.trim() || !!busy}>{busy === '上传' ? '处理中…' : preview ? '确认导入' : '上传并预览'}</button>
      </form> : null}
      {error ? <p className="error" role="alert">{error} <button disabled={!!busy} onClick={() => void run('加载', refresh)}>刷新书架</button></p> : null}
      {unsupported ? <p className="error" role="alert">{storageError}</p> : null}
      {notice ? <p role="status" className="muted">{notice}</p> : null}
      {!books.length && !adding ? <div className="book-empty"><strong>{busy ? '正在读取书架…' : '从第一本书开始'}</strong>
        <p className="muted">导入自己的 TXT 或 EPUB。书籍保存在云端，点击下载后才会在这台设备上保存加密副本。</p></div> : null}
      {books.length ? <ul className="library-list">{books.map(book => {
        const local = copies.has(book.id);
        return <li key={book.id}>
          <div className="item-copy"><strong className="item-title">{book.title}</strong>
            <span className="muted">{stats(book)}</span>
            <span className="book-state">{local ? '已下载' : '仅云端'}{book.progress ? ' · 读到第 ' + (book.progress.chapterIndex + 1) + ' 节' : ''}</span>
          </div>
          <div className="library-actions">{busy === book.id ? <>
            <progress aria-label="下载进度" max={book.paragraphCount} value={received} />
            <span className="muted">{Math.floor(received * 100 / book.paragraphCount)}%</span>
            <button onClick={() => task.current?.abort()}>取消下载</button></> :
            <button className="primary" disabled={!!busy || unsupported} onClick={() => local ? read(book) : saveLocal(book)}>
              {local ? book.progress ? '继续阅读' : '开始阅读' : '下载'}</button>}
            <details className="item-manage"><summary>管理</summary><div>
              {local ? <button disabled={!!busy} onClick={() => remove(book, false)}>移除本机副本</button> : null}
              <button className="error" disabled={!!busy} onClick={() => remove(book, true)}>删除云端书籍</button>
            </div></details>
          </div>
        </li>;
      })}</ul> : null}
    </div>
  </section>;
}
