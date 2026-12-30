'use client';

import { ActionHints } from './action-ui';

import { Artwork, Icon } from './artwork';
import { useMemo, useEffect, useRef, useState, type FormEvent, type TouchEvent } from 'react';
import { ConnectionProbe } from './connection-probe';
import { RequestError, usePlaybackSession } from './use-playback-session';
import { BookPanel } from './book-panel';
import { LibraryPanel } from './library-panel';
import { TranscriptPanel } from './transcript-panel';
import type { ChapterNavigation } from './chapters-panel';
import { ChatPanel, type ChatDraft } from './chat-panel';
import { SavedPanel } from './saved-panel';
import { RememberMoment } from './remember-moment';
import { time, type QuestionSelection, type SourceLocation } from './knowledge-ui';

function formatTime(seconds: number) {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  if (safe >= 3600) return time(safe * 1000);
  return `${Math.floor(safe / 60).toString().padStart(2, '0')}:${(safe % 60).toString().padStart(2, '0')}`;
}

function Skip15Icon({ forward = false }: { forward?: boolean }) {
  return <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
    <g transform={forward ? 'translate(32 0) scale(-1 1)' : undefined}
      fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4.9 20.6a12 12 0 1 1 3.8 4.9" />
      <path d="m3.7 16.5 1.2 4.1 2.7-3.2" />
    </g>
    <text x="16" y="20.5" textAnchor="middle" fill="currentColor" fontSize="13" fontWeight="650">15</text>
  </svg>;
}

type PlaybackSession = ReturnType<typeof usePlaybackSession>;
function EmailLogin({ session }: { session: PlaybackSession }) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [challenge, setChallenge] = useState('');
  const [captcha, setCaptcha] = useState<{ captchaId: string; prompt: string; expiresAt: number } | null>(null);
  const [captchaAnswer, setCaptchaAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const [now, setNow] = useState(0);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [localDelivery, setLocalDelivery] = useState(false);
  const answerInput = useRef<HTMLInputElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const remaining = Math.max(0, Math.ceil((retryAt - now) / 1000));
  const captchaReady = captcha !== null && now < captcha.expiresAt;
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!busy && captchaReady) answerInput.current?.focus();
    else if (!busy && challenge) codeInput.current?.focus();
  }, [busy, captchaReady, challenge]);

  async function loadCaptcha() {
    setCaptcha(null); setCaptchaAnswer('');
    const result = await session.requestSendCaptcha(email.trim().toLowerCase());
    setNow(Date.now());
    setCaptcha({ captchaId: result.captchaId, prompt: result.prompt, expiresAt: Date.now() + result.expiresIn * 1000 });
  }
  async function refreshCaptcha() {
    if (submitting.current) return;
    submitting.current = true; setBusy(true); setError('');
    try { await loadCaptcha(); }
    catch (error) { setError(error instanceof RequestError ? error.message : '简易验证码加载失败，请重试。'); }
    finally { submitting.current = false; setBusy(false); }
  }
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || Date.now() < retryAt || !email.trim() || (captchaReady && !captchaAnswer)) return;
    submitting.current = true; setBusy(true); setError('');
    try {
      if (!captcha || Date.now() >= captcha.expiresAt) { await loadCaptcha(); return; }
      const captchaId = captcha.captchaId;
      setCaptcha(null); setCaptchaAnswer('');
      const result = await session.requestCode(email.trim().toLowerCase(), captchaId, captchaAnswer.trim());
      setChallenge(result.challengeId); setCode(''); setNow(Date.now()); setRetryAt(Date.now() + result.retryAfter * 1000);
      setLocalDelivery(result.delivery === 'local');
      setNotice(result.delivery === 'local' ? '本地测试邮件已生成，可在本机测试收件箱查看。' : '验证码已发送，请查看邮箱。');
    } catch (error) {
      setError(error instanceof RequestError ? error.message : '邮件发送未完成，请稍后重试。');
    } finally { submitting.current = false; setBusy(false); }
  }
  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current || !challenge || code.length !== 6) return;
    submitting.current = true; setBusy(true); setError('');
    try { await session.verifyCode(email.trim().toLowerCase(), challenge, code.trim()); }
    catch (error) { setError(error instanceof RequestError ? error.message : '登录未完成，请稍后重试。'); }
    finally { submitting.current = false; setBusy(false); }
  }

  return <section className="account-panel"><h1>邮箱登录</h1><p>与手机同步收听和阅读进度</p>
    <div className="account-content">
      <form className="login-row" onSubmit={send}>
        <label className="field"><span>邮箱</span><input type="email" autoComplete="email" required maxLength={254}
          aria-label="登录邮箱" placeholder="你的邮箱" value={email} disabled={busy}
          onChange={event => { setEmail(event.target.value); setChallenge(''); setCode(''); setCaptcha(null); setCaptchaAnswer(''); setNotice(''); setError(''); }} /></label>
        {captchaReady ? <label className="field"><span>简易验证：{captcha.prompt}</span><input ref={answerInput} aria-label="简易验证码答案" inputMode="numeric"
          autoComplete="off" pattern="[0-9]{1,2}" maxLength={2} required placeholder="输入计算结果" value={captchaAnswer} disabled={busy}
          onChange={event => setCaptchaAnswer(event.target.value.replace(/\D/g, '').slice(0, 2))} /></label> : null}
        {captchaReady ? <button type="button" className="text-button" disabled={busy} onClick={() => { void refreshCaptcha(); }} data-action="" aria-label="换一题"><Icon name="refresh" /></button> : null}
        <button type="submit" disabled={busy || remaining > 0 || !email.trim() || (captchaReady && !captchaAnswer)} data-action="" aria-label={busy ? '处理中…' : remaining > 0 ? `${remaining} 秒后重发` : captchaReady ? '验证并发送' : '获取邮箱验证码'}><Icon name={busy ? 'spin' : 'mail'} /></button>
      </form>
      {captchaReady ? <p className="muted">先完成上面的简易验证，再发送邮箱验证码。题目 5 分钟内有效。</p> : null}
      {challenge ? <form className="login-row" onSubmit={verify}>
        <label className="field"><span>验证码</span><input ref={codeInput} aria-label="邮箱验证码" inputMode="numeric" autoComplete="one-time-code"
          pattern="[0-9]{6}" maxLength={6} required placeholder="6 位验证码" value={code} disabled={busy}
          onChange={event => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))} /></label>
        <button className="primary" type="submit" disabled={busy || code.length !== 6} data-action="" aria-label="登录"><Icon name="enter" /></button>
      </form> : null}
      {notice ? <p className="muted" role="status">{notice}{remaining > 0 && ` ${remaining} 秒后可重发。`}</p> : null}
      {localDelivery && challenge ? <p className="muted">本地开发：在项目目录运行 <code>npm run mail:inbox</code> 查看测试邮件。</p> : null}
      {error ? <p className="error" role="alert">{error}</p> : null}
      <p className="muted">邮箱用于登录。资料、播放进度和对话将保存到云端。你提问时，开发者部署的大模型服务会调用外部模型处理你的问题和相关文稿，生成回答。<a href="/privacy" target="_blank" rel="noopener noreferrer" data-action="" aria-label="查看隐私说明"><Icon name="privacy" /></a></p>
    </div>
  </section>;
}

export function PlaybackCheck() {
  const player = useRef<HTMLAudioElement>(null);
  const chapterNavigation = useRef<ChapterNavigation | null>(null);
  const navigation = useRef(0);
  const settingsToggle = useRef<HTMLButtonElement>(null);
  const playerBar = useRef<HTMLElement>(null);
  useEffect(() => {
    const bar = playerBar.current;
    if (!bar) return;
    const measure = () => bar.parentElement?.style.setProperty('--player-height', bar.offsetHeight + 'px');
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);
  const session = usePlaybackSession(player);
  const { view } = session;
  // Keep ephemeral choices inside this login, independent of panel lifetimes.
  const workspace = useMemo(() => ({ drafts: new Map<string, ChatDraft>(), size: 18 }), [session.account?.session.id]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [reader, setReader] = useState<{ id: string; title: string; sessionId: string; audioAvailable: boolean } | null>(null);
  const [section, setSection] = useState<'library' | 'listen' | 'chat'>('listen');
  const [libraryView, setLibraryView] = useState<'items' | 'saved' | 'books'>('items');
  useEffect(() => {
    setSettingsOpen(false);
  }, [section, libraryView, session.account?.session.id]);
  useEffect(() => {
    if (!settingsOpen) return;
    const close = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setSettingsOpen(false);
      settingsToggle.current?.focus({ preventScroll: true });
    };
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [settingsOpen]);
  const [selection, setSelection] = useState<{ mediaVersionId: string; sessionId: string; value: QuestionSelection } | null>(null);
  useEffect(() => {
    if (selection) setSelection(null);
  }, [selection]);
  const [location, setLocation] = useState<SourceLocation | null>(null);
  const [savedRevision, setSavedRevision] = useState(0);
  const backSwipe = useRef<{ id: number; x: number; y: number; started: number; moving: boolean } | null>(null);
  useEffect(() => {
    const outside = (event: Event) => {
      if (event.target instanceof Element && event.target.closest('dialog')) return;
      document.querySelectorAll<HTMLDetailsElement>('details.account-identity[open],details.item-manage[open]').forEach(menu => {
        if (!menu.contains(event.target as Node)) menu.open = false;
      });
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, []);
  useEffect(() => { navigation.current++; setReader(null); setSelection(null); setLocation(null); setSection('listen'); setLibraryView('items'); }, [session.account?.session.id]);
  const reading = reader?.sessionId === session.account?.session.id ? reader : null;
  const documentId = reading?.id ?? session.snapshot?.mediaVersionId;
  const sameMedia = documentId === session.snapshot?.mediaVersionId;
  const documentPosition = sameMedia ? Math.round(view.position * 1000) : 0;
  const positionAvailable = sameMedia && !session.stale && !session.busy && !!session.snapshot;
  const documentAudio = reading?.audioAvailable ?? true;
  const openSection = (next: typeof section) => {
    backSwipe.current = null;
    navigation.current++;
    setSection(next);
    window.scrollTo(0, 0);
  };
  function startBackSwipe(event: TouchEvent<HTMLElement>) {
    backSwipe.current = null;
    if (!session.account || section !== 'listen' || settingsOpen || event.touches.length !== 1 ||
      !window.matchMedia('(max-width: 600px)').matches) return;
    const target = event.target as Element;
    if (target.closest('nav, form, input, select, textarea, label, a, summary, button:not(.sentence-action), [contenteditable="true"]') ||
      event.currentTarget.querySelector('.transcript-segments .selected-segment')) return;
    const touch = event.touches[0];
    backSwipe.current = { id: touch.identifier, x: touch.clientX, y: touch.clientY, started: event.timeStamp, moving: false };
  }
  function trackBackSwipe(event: TouchEvent<HTMLElement>, ended = false) {
    const start = backSwipe.current;
    if (!start || event.timeStamp < start.started) return;
    const touch = event.changedTouches[0];
    const left = start.x - touch.clientX, vertical = Math.abs(start.y - touch.clientY);
    // Yield to vertical reading, multitouch and the sentence's 430 ms long press.
    if (touch.identifier !== start.id || event.touches.length > (ended ? 0 : 1) ||
      (!start.moving && event.timeStamp - start.started >= 430) || left < -12 || (vertical > 10 && vertical >= Math.abs(left))) {
      backSwipe.current = null; return;
    }
    if (!ended) { if (left > 12) start.moving = true; return; }
    backSwipe.current = null;
    if (left >= 64 && left > vertical * 1.4) { setLibraryView('items'); openSection('library'); }
  }
  const pinDocument = () => {
    if (!documentId || !session.account) return;
    setReader(previous => previous?.id === documentId && previous.sessionId === session.account!.session.id ? previous : {
      id: documentId, title: session.snapshot?.title || '当前节目', sessionId: session.account!.session.id, audioAvailable: true
    });
  };
  const locate = (source: SourceLocation) => {
    if (!session.account) return;
    setReader({ id: source.mediaVersionId, title: source.title || reading?.title || session.snapshot?.title || '文稿', sessionId: session.account.session.id, audioAvailable: source.audioAvailable ?? documentAudio });
    setLocation(source); openSection('listen');
  };
  const primaryLabel = session.following ? '在此设备播放' : view.playing ? '暂停' : '播放';

  return <main className={session.account ? 'with-primary-nav' : 'welcome'} data-section={section}
    onKeyDown={event => {
      const menu = (event.target as Element).closest<HTMLDetailsElement>('details.item-manage[open],details.account-identity[open]');
      if (menu && event.key === 'Escape') {
        event.preventDefault();
        menu.open = false;
        menu.querySelector('summary')?.focus({ preventScroll: true });
      }
    }}
    onTouchStart={startBackSwipe} onTouchMove={event => trackBackSwipe(event)}
    onTouchEnd={event => trackBackSwipe(event, true)} onTouchCancel={() => { backSwipe.current = null; }}>
    <ActionHints />
    <header><span className="brand"><img width="34" height="34" src="/icon.svg" alt="" />鱼趣知识库</span>
      {session.account ? <div className="identity-tools"><a href="/privacy" target="_blank" rel="noopener noreferrer" data-action="" aria-label="隐私说明与数据管理"><Icon name="privacy" /></a><details className="account-identity"><summary data-action="" aria-label="账户"><Icon name="user" /></summary><div><span title={session.account.user.email}>{session.account.user.email}</span>
        <button className="text-button" onClick={() => { void session.logout(); }} disabled={session.busy} data-action="" aria-label="退出登录"><Icon name="exit" /></button>
        {session.error && session.connection === '已停止同步' && <p className="error" role="alert">{session.error}</p>}</div></details></div> : <span className="muted">{session.loading ? '正在恢复登录…' : '本地试听'}</span>}
    </header>
    {!session.account && !session.loading ? <EmailLogin session={session} /> : null}
    {session.account ? <nav className="section-tabs primary-nav" aria-label="主导航">{([['library', '资料库'], ['listen', '收听'], ['chat', '对话']] as const).map(([id, title]) =>
      <button key={id} aria-current={section === id ? 'page' : undefined} onClick={() => { if (section !== id) openSection(id); }} data-action="" aria-label={title}><Icon name={id} /></button>)}</nav> : null}
    <section hidden={section === 'library' && libraryView === 'books' && !view.playing} ref={playerBar} className="player persistent-player" aria-label="播放器">
      <Artwork seed={session.snapshot?.mediaVersionId || 'sea'} />
      <h1>{session.snapshot?.title || (session.account ? '正在同步节目…' : '两分钟试听音 · 每秒一声')}</h1>
      <audio ref={player} src="/audio/playback-check.wav" preload="metadata" loop
        onLoadedMetadata={() => session.mediaChanged()} onTimeUpdate={() => session.mediaChanged()}
        onPlay={() => session.mediaChanged(true)} onPlaying={() => session.mediaChanged(true)}
        onPause={() => session.mediaChanged(true)} onEnded={() => session.mediaChanged(true)}
        onSeeked={() => session.mediaChanged(true)} onRateChange={() => session.mediaChanged(true)}
        onWaiting={() => session.mediaChanged(true)}
        onError={session.mediaError} />
      <input className="progress" type="range" min="0" max={view.duration} step="0.1" value={view.position}
        disabled={!session.canControl || session.busy} aria-label="播放进度" onChange={event => session.seek(Number(event.target.value))} />
      <div className="time"><span data-testid="playback-time">{formatTime(view.position)} / {formatTime(view.duration)}</span>
        <span>{session.following ? (session.stale ? '跟随状态待确认' : '静音跟随 · 仅同步进度') : view.playing ? '本机播放中' : '本机已暂停'}</span></div>
      <div className="controls" role="group" aria-label="播放控制">
        <button onClick={() => session.seek(view.position - 15)} disabled={!session.canControl || session.busy}
          aria-label="后退十五秒" title="后退 15 秒" data-action=""><Skip15Icon /></button>
        <button className="primary" data-following={session.following} aria-label={primaryLabel} title={primaryLabel} onClick={() => { void session.playHere(); }} disabled={session.loading || session.busy || (!!session.account && !session.snapshot)} data-action=""><Icon name={session.following ? 'device' : view.playing ? 'pause' : 'play'} /></button>
        <button onClick={() => session.seek(view.position + 15)} disabled={!session.canControl || session.busy}
          aria-label="前进十五秒" title="前进 15 秒" data-action=""><Skip15Icon forward /></button>
        <button ref={settingsToggle} title="倍速与循环" onClick={() => setSettingsOpen(open => !open)} aria-expanded={settingsOpen} aria-controls="playback-settings"
          aria-label={`播放设置，${view.speed} 倍速，循环${view.looping ? '开启' : '关闭'}`} data-action=""><Icon name="tune" />{view.speed}×{view.looping && <Icon name="loop" />}</button>
      </div>
      <div className="playback-settings" id="playback-settings" hidden={!settingsOpen}>
        <label>倍速 <select aria-label="播放速度" value={view.speed} disabled={!session.canControl || session.busy} onChange={event => session.setSpeed(Number(event.target.value))}>
          {[1, 1.25, 1.5, 2].map(rate => <option key={rate} value={rate}>{rate}×</option>)}
        </select></label>
        <button type="button" role="switch" aria-checked={view.looping} aria-label="循环播放" data-action="" className="loop"
          disabled={!session.canControl || session.busy} title={session.following ? '在此设备播放后可调整' : undefined}
          onClick={() => session.setLooping(!view.looping)}><Icon name="loop" /></button>
        {session.account && session.snapshot?.mediaVersionId !== 'fixture-pcm-v1' ? <div className="episode-download">
          {session.cacheBytes > 0 ? <>
            <span>{session.cacheBytes >= 1024 ** 2 ? `${(session.cacheBytes / 1024 ** 2).toFixed(1)} MiB`
              : `${Math.ceil(session.cacheBytes / 1024)} KiB`}</span>
            {session.cachePhase === 'oversize' ? <span>超过 100 MiB，仅支持在线收听</span>
              : session.cachePhase === 'ready' ? <span>已下载</span>
              : session.cachePhase === 'downloading' ?
                <><span role="status">下载中</span><button type="button" disabled={session.busy} onClick={session.cancelEpisodeDownload} data-action="" aria-label="取消下载"><Icon name="close" /></button></>
                : <button type="button" disabled={session.busy || !session.own} onClick={() => void session.downloadEpisode()} data-action="" aria-label={session.cachePhase === 'failed' ? '重试下载' : '下载本期'}><Icon name={session.cachePhase === 'failed' ? 'refresh' : 'cloud'} /></button>}
          </> : <span>在此设备播放后，可下载本期供离线收听。</span>}
        </div> : null}
        {session.cachePhase === 'idle' && session.cacheBytes > 0 ?
          <div className="download-note">按需在线播放。下载后本次可离线听，换集或关闭此页后释放。</div> : null}
      </div>
      {session.account && session.cacheStatus ? <div className="sync-status" role="status">
        {session.cacheStatus}
      </div> : null}
      {session.account ? <div className="player-shortcuts">
        <RememberMoment key={JSON.stringify([session.account.session.id, session.snapshot?.mediaVersionId])}
          target={!sameMedia && session.snapshot ? `记录${session.own ? '本机播放' : '跟随'}的「${session.snapshot.title}」${time(Math.round(view.position * 1000))}` : ''} capture={session.captureMoment}
          available={!!session.snapshot && (session.own || !session.stale)} busy={session.busy}
          onSaved={() => setSavedRevision(value => value + 1)} />
        {section === 'listen' && sameMedia && documentAudio && documentId && documentId !== 'fixture-pcm-v1' ?
          <button type="button" aria-label="定位当前章" title="定位当前章" disabled={!positionAvailable}
            onClick={() => chapterNavigation.current?.locate(session.own && player.current ? Math.round(player.current.currentTime * 1000) : documentPosition)} data-action=""><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><circle cx="10" cy="10" r="6.5" /><circle cx="10" cy="10" r="1.8" fill="currentColor" /><path d="M10 0v4m0 12v4M0 10h4m12 0h4" /></svg></button> : null}
        {section === 'listen' && documentId && documentId !== 'fixture-pcm-v1' ?
          <button type="button" className="find-chapter" aria-label="查找章节" title="按章号或标题查找" onClick={() => chapterNavigation.current?.find()} data-action=""><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><circle cx="8" cy="8" r="6" /><path d="m12.5 12.5 5.5 5.5" /></svg></button> : null}
      </div> : null}
      <div className="sync-status" data-quiet={!settingsOpen && !session.stale && !session.error && session.connection === '进度已连接'}><span role="status" data-testid="sync-status">{session.connection}{session.stale ? ' · 进度已过期，等待设备更新' : ''}</span>
        {session.account && (session.stale || /中断|无法|离线|请重新连接|已停止/.test(session.connection)) ? <button className="text-button" onClick={session.reconnect} disabled={session.busy} data-action="" aria-label="重新连接"><Icon name="refresh" /></button> : null}
      </div>
      {session.following ? <p className="muted">当前只同步进度。在此设备播放会接管收听。</p> : null}
      {session.error ? <p role="alert" className="error">{session.error}</p> : null}
      {session.returnPoint ? <div className="return-point"><span>回听后可返回「{session.returnPoint.title}」{time(session.returnPoint.positionMs)}</span>
        <div className="source-actions"><button disabled={session.busy} onClick={() => { void session.restorePlayback(); }} data-action="" aria-label="在本机返回原位置"><Icon name="rewind" /></button>
          <button disabled={session.busy || !session.own} onClick={() => { void session.continuePlayback(); }} data-action="" aria-label="继续听"><Icon name="play" /></button><button className="text-button" onClick={session.clearReturnPoint} data-action="" aria-label="关闭"><Icon name="close" /></button></div></div> : null}
    </section>
    {session.account ? <div hidden={section !== 'library'} className="library-detail">
      <h1 className="page-title">资料库</h1>
      <nav className="section-tabs" aria-label="资料库分类">
        <button aria-pressed={libraryView === 'items'} onClick={() => { navigation.current++; setLibraryView('items'); }} data-action="" aria-label="节目"><Icon name="audio" /></button>
        <button aria-pressed={libraryView === 'books'} onClick={() => { navigation.current++; setLibraryView('books'); }} data-action="" aria-label="书籍"><Icon name="book" /></button>
        <button aria-pressed={libraryView === 'saved'} onClick={() => { navigation.current++; setLibraryView('saved'); }} data-action="" aria-label="收藏"><Icon name="save" /></button>
      </nav>
      {section === 'library' && libraryView === 'books' ? <BookPanel preferences={workspace} key={session.account.session.id} account={session.account} /> : null}
      <div hidden={libraryView !== 'items'}><LibraryPanel key={session.account.session.id} visible={section === 'library' && libraryView === 'items'} currentMediaId={session.snapshot?.mediaVersionId}
      playbackBusy={session.busy || !session.snapshot} play={async id => {
        const intent = ++navigation.current;
        const started = await session.playHere(id);
        if (started && intent === navigation.current) {
          setReader(null); setSelection(null); setLocation(null); openSection('listen');
        }
      }}
      read={item => { setReader({ id: item.mediaVersionId, title: item.title, sessionId: session.account!.session.id, audioAvailable: item.audioAvailable }); openSection('listen'); setLocation(null); }}
      removed={async (id, mode) => {
        session.removeCachedMedia(id); session.clearReturnPoint(); setSavedRevision(value => value + 1);
        setReader(previous => previous?.id !== id ? previous : mode === 'all' ? null : { ...previous, audioAvailable: false });
        await session.refreshPlayback();
      }} /></div>
      <div hidden={libraryView !== 'saved'}><SavedPanel key={session.account.session.id} enabled={section === 'library' && libraryView === 'saved'} currentMediaId={documentId} refreshToken={savedRevision}
        playbackBusy={session.busy || !session.snapshot} play={session.replayCitation} locate={locate} /></div>
    </div> : null}
    {session.account && documentId ? <div hidden={section === 'library'} className="listening-detail">
      <section data-current={sameMedia} className="reading-heading" aria-label="正在查看文稿"><div><span className="overline">{section === 'listen' ? '收听' : '对话'}</span><strong>{reading?.title || session.snapshot?.title || '当前节目'}</strong>
        {!sameMedia && <p className="muted">独立阅读中，当前播放不变。</p>}</div>
        {!sameMedia ? <button onClick={() => { setReader(null); setSelection(null); setLocation(null); }} data-action="" aria-label="返回当前节目"><Icon name="back" /></button> : null}</section>
      <div hidden={section !== 'listen'}><TranscriptPanel key={`transcript:${session.account.session.id}:${documentId}`}
        mediaVersionId={documentId} positionMs={documentPosition} positionAvailable={positionAvailable} chapterNavigationRef={chapterNavigation}
        location={location?.mediaVersionId === documentId ? location : null} audioAvailable={documentAudio} playbackBusy={session.busy || !session.snapshot}
        active={section === 'listen'} playing={view.playing} playFrom={session.playHere}
        play={session.replayCitation} saved={() => setSavedRevision(value => value + 1)} ask={value => {
          setSelection({ mediaVersionId: documentId, sessionId: session.account!.session.id, value }); pinDocument(); openSection('chat');
        }} /></div>
      <div hidden={section !== 'chat'}><ChatPanel drafts={workspace.drafts} visible={section === 'chat'} key={`chat:${session.account.session.id}:${documentId}`}
        mediaVersionId={documentId} positionMs={documentPosition} positionAvailable={positionAvailable} positionSource={session.own ? 'local' : 'synced'}
        selection={selection?.mediaVersionId === documentId && selection.sessionId === session.account.session.id ? selection.value : null}
        playCitation={session.replayCitation} playbackBusy={session.busy || !session.snapshot} playbackError={session.error}
        pinDocument={pinDocument} saved={() => setSavedRevision(value => value + 1)} showContext={positionMs => locate({ mediaVersionId: documentId, positionMs, nonce: Date.now() })}
        askCurrent={(draft, scope) => {
          if (!session.snapshot || session.stale || session.busy) { session.setError('当前进度暂不可用，请等待连接更新。'); return; }
          if (workspace.drafts.has(session.snapshot.mediaVersionId)) {
            session.setError('当前节目已有草稿。请先返回当前节目查看。'); return;
          }
          setReader(null); setSelection({ mediaVersionId: session.snapshot.mediaVersionId, sessionId: session.account!.session.id,
            value: { anchor: { kind: 'position', positionMs: Math.round(view.position * 1000), scope, capturedAt: new Date().toISOString(), positionSource: session.own ? 'local' : 'synced' }, label: '', nonce: Date.now(), question: draft } });
        }} onUnavailable={() => { setReader(null); void session.refreshPlayback(); }} /></div>
    </div> :
      <section hidden={!session.account || section === 'library'} className="empty" aria-label={section === 'chat' ? '对话区' : '收听区'}><div><strong>边听，边理清思路</strong>
        <p>从资料库选择节目，即可查看文稿和对话。</p></div></section>}
    {process.env.NODE_ENV !== 'production' ? <ConnectionProbe /> : null}
  </main>;
}
