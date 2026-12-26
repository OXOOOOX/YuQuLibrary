const blockSize = 64 * 1024;
const downloadSize = 1024 * 1024;
const maxMediaBytes = 1024 * 1024 * 1024;
export const maxDownloadBytes = 100 * 1024 * 1024;
const windowBlocks = 16 * 1024 * 1024 / blockSize;

interface Transfer {
  controller: AbortController;
  playback: boolean;
  done: Promise<void>;
}

async function checkedBody(response: Response, bytes: number) {
  if (!response.body) throw new Error('缺少音频内容。');
  const reader = response.body.getReader(), data = new Uint8Array(bytes);
  let received = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (received + value.byteLength > bytes) throw new Error('音频长度已变化。');
      data.set(value, received);
      received += value.byteLength;
    }
    if (received !== bytes) throw new Error('音频尚未完整下载。');
    return data;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// A single, tab-local store for the current media version. No account data,
// media bytes or URLs are persisted by the service worker.
export class EpisodeAudio {
  readonly path: string;
  size = 0;
  type = '';
  private closed = false;
  private blocks = new Map<number, Blob>();
  private pending = new Map<number, Transfer>();

  constructor(path: string) { this.path = path; }

  async open() { await this.ensure(0, true); }

  dispose() {
    this.closed = true;
    for (const item of new Set(this.pending.values())) item.controller.abort();
    this.pending.clear();
    this.blocks.clear();
  }

  private async fetchBlocks(start: number, end: number, signal: AbortSignal) {
    // Content-Length can be absent after the framework or proxy has streamed
    // the response. Bind the validated 206 to both the offset and total size.
    const response = await fetch(this.path, {
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
      headers: { Range: `bytes=${start}-${end}` }
    });
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
    const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const size = Number(range?.[3]), last = Math.min(size - 1, end);
    if (response.status !== 206 || !range || !type.startsWith('audio/') ||
        !Number.isSafeInteger(size) || size <= start || size > maxMediaBytes ||
        Number(range[1]) !== start || Number(range[2]) !== last ||
        (this.size && (this.size !== size || this.type !== type))) {
      await response.body?.cancel();
      throw new Error('无法读取音频片段。');
    }
    const data = await checkedBody(response, last - start + 1);
    signal.throwIfAborted();
    if (this.closed) throw new Error('本次收听已结束。');
    this.size = size; this.type = type;
    for (let i = 0; i < data.byteLength; i += blockSize) {
      this.blocks.set(start + i, new Blob([data.subarray(i, i + blockSize)]));
    }
    // Larger episodes can still stream without growing to the import limit.
    if (size > maxDownloadBytes && this.blocks.size > windowBlocks) {
      this.blocks.delete(this.blocks.keys().next().value!);
    }
  }

  private async ensure(start: number, playback: boolean) {
    if (this.closed) throw new Error('本次收听已结束。');
    const cached = this.blocks.get(start);
    if (cached) {
      this.blocks.delete(start); this.blocks.set(start, cached);
      return;
    }
    const pending = this.pending.get(start);
    if (pending) {
      if (playback) pending.playback = true;
      return pending.done;
    }
    const limit = Math.min(this.size || blockSize, start + (playback ? blockSize : downloadSize));
    let end = start + blockSize;
    while (end < limit && !this.blocks.has(end) && !this.pending.has(end)) end += blockSize;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), playback ? 15000 : 30000);
    const item = { controller, playback, done: this.fetchBlocks(start, Math.min(end, limit) - 1, controller.signal) };
    for (let i = start; i < end; i += blockSize) this.pending.set(i, item);
    try { await item.done; }
    finally {
      clearTimeout(timeout);
      for (let i = start; i < end; i += blockSize) {
        if (this.pending.get(i) === item) this.pending.delete(i);
      }
    }
  }

  async slice(offset: number, limit: number) {
    if (offset < 0 || offset >= this.size || limit <= offset) throw new Error('无效的播放范围。');
    const start = Math.floor(offset / blockSize) * blockSize;
    await this.ensure(start, true);
    const block = this.blocks.get(start);
    if (!block) throw new Error('本次收听已结束。');
    return new Uint8Array(await block.slice(offset - start, limit - start).arrayBuffer());
  }

  async download(signal: AbortSignal, progress: (percent: number) => void) {
    signal.throwIfAborted();
    if (!this.size) throw new Error('请先打开本期音频。');
    if (this.size > maxDownloadBytes) throw new DOMException('超过 100 MiB，仅支持在线播放。', 'QuotaExceededError');
    const cancel = () => {
      for (const [key, item] of this.pending) {
        if (!item.playback) { this.pending.delete(key); item.controller.abort(); }
      }
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const parts: Blob[] = [];
      let reported = -1;
      for (let i = 0; i < this.size; i += blockSize) {
        signal.throwIfAborted();
        await this.ensure(i, false);
        signal.throwIfAborted();
        const block = this.blocks.get(i);
        if (!block) throw new Error('下载未完成。');
        parts.push(block);
        const percent = Math.floor(this.blocks.size * 100 / Math.ceil(this.size / blockSize));
        if (percent !== reported) { progress(percent); reported = percent; }
      }
      const file = new Blob(parts, { type: this.type });
      if (file.size !== this.size) throw new Error('下载未完成。');
      return file;
    } finally { signal.removeEventListener('abort', cancel); }
  }
}

// The media element still decodes/seeks using real file offsets. Only its
// virtual response is paced. The original authenticated API remains unmodified.
export function playbackRange(value: string | null, size: number) {
  if (!value) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const first = Number(match[1]), last = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
  const start = match[1] ? first : Math.max(0, size - last);
  const end = match[1] && match[2] ? Math.min(size - 1, last) : size - 1;
  return start <= end ? { start, end } : null;
}

function bufferedAhead(audio: HTMLAudioElement) {
  const ranges = audio.buffered;
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= audio.currentTime + 0.25 && ranges.end(i) > audio.currentTime) {
      return ranges.end(i) - audio.currentTime;
    }
  }
  return 0;
}

function pacedStream(store: EpisodeAudio, audio: HTMLAudioElement, durationMs: number,
    start: number, end: number, signal: AbortSignal) {
  let cursor = start, clock = audio.currentTime, elapsed = 0, stopped = false, lastChunk = 0;
  const decoded = () => (audio as HTMLAudioElement & { webkitAudioDecodedByteCount?: number }).webkitAudioDecodedByteCount ?? 0;
  const baseline = decoded();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (!stopped) {
        signal.throwIfAborted();
        const time = audio.currentTime;
        // A large seek is a new byte request, not permission to download
        // all the skipped time on a still-pending previous request.
        if (time > clock && time - clock < 10) elapsed += time - clock;
        clock = time;
        const budget = Math.max(2 * blockSize, (42 + elapsed) * store.size * 1000 / durationMs);
        const ahead = bufferedAhead(audio);
        const indexing = audio.readyState < 1 && store.type === 'audio/mp4' && cursor - start < 16 * 1024 * 1024;
        if ((cursor - start < budget && ahead < 45) || indexing) break;
        // Permit decoder probes, VBR peaks and seeks beyond the buffer. A
        // low measured buffer overrides a conservative byte-rate estimate.
        // A VBR MP4 timeline may claim a large buffer based on file position.
        // Where supported, use actual decoder consumption as an early warning.
        const consumed = decoded() - baseline;
        const low = ahead < 15 || audio.readyState < 3 || (consumed > 0 && cursor - start - consumed < 2 * blockSize);
        const urgent = audio.seeking || audio.readyState < 1 || (!audio.paused && audio.readyState < 3);
        if ((urgent || (low && !audio.paused)) && Date.now() - lastChunk > (urgent ? 350 : 1000)) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (stopped) return;
      const chunk = await store.slice(cursor, end + 1);
      if (stopped) return;
      signal.throwIfAborted();
      controller.enqueue(chunk);
      cursor += chunk.byteLength; lastChunk = Date.now();
      if (cursor > end) controller.close();
    },
    cancel() { stopped = true; }
  });
}

async function installWorker() {
  try {
    if (!globalThis.isSecureContext || !navigator.serviceWorker) return false;
    const url = new URL('/yuqu-audio-sw.js', location.href).href;
    const workers = navigator.serviceWorker;
    if (workers.controller && workers.controller.scriptURL !== url) return false;
    // Older webviews may have service workers without transferable streams.
    const probe = new ReadableStream({ start(controller) { controller.close(); } });
    structuredClone(probe, { transfer: [probe] });
    await workers.register('/yuqu-audio-sw.js', { scope: '/', updateViaCache: 'none' });
    if (!workers.controller) await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer); workers.removeEventListener('controllerchange', finish); resolve();
      };
      const timer = setTimeout(finish, 1600);
      workers.addEventListener('controllerchange', finish);
      if (workers.controller) finish();
    });
    return workers.controller?.scriptURL === url;
  } catch { return false; }
}

export async function openEpisode(store: EpisodeAudio, audio: HTMLAudioElement, durationMs: number, signal: AbortSignal) {
  const [controlled] = await Promise.all([Promise.race([installWorker(),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2500))]), store.open()]);
  signal.throwIfAborted();
  if (!controlled || !(durationMs > 0)) return store.path;
  const path = '/__yuqu_audio/v1/' + crypto.randomUUID();
  const workers = navigator.serviceWorker;
  workers.addEventListener('message', (event: MessageEvent) => {
    const data = event.data, port = event.ports[0];
    if (event.source !== workers.controller || data?.kind !== 'yuqu-audio-v1' || data.path !== path || !port) return;
    const range = playbackRange(data.range, store.size);
    const headers: Record<string, string> = { 'Accept-Ranges': 'bytes', 'Content-Type': store.type, 'Cache-Control': 'private, no-store' };
    if (!range) {
      headers['Content-Range'] = `bytes */${store.size}`;
      port.postMessage({ status: 416, headers });
    } else {
      const { start, end } = range;
      headers['Content-Length'] = String(end - start + 1);
      if (data.range) headers['Content-Range'] = `bytes ${start}-${end}/${store.size}`;
      const stream = data.method === 'HEAD' ? null : pacedStream(store, audio, durationMs, start, end, signal);
      port.postMessage({ status: data.range ? 206 : 200, headers, stream }, stream ? [stream] : []);
    }
    port.close();
  }, { signal });
  return path;
}
