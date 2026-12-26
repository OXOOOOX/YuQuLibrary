// Bound the in-memory Blob independently of the server's import limit.
const maxBytes = 100 * 1024 * 1024;

export async function downloadEpisodeAudio(path: string, signal: AbortSignal, progress: (percent: number) => void): Promise<Blob> {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal });
  const length = Number(response.headers.get('content-length'));
  const type = response.headers.get('content-type') ?? '';
  if (response.status !== 200 || !response.body || !type.startsWith('audio/') ||
      !Number.isSafeInteger(length) || length <= 0) {
    await response.body?.cancel();
    throw new Error('无法缓存本期音频。');
  }
  if (length > maxBytes) {
    await response.body.cancel();
    throw new DOMException('本期音频超过 100 MiB，仅支持在线播放。', 'QuotaExceededError');
  }
  let received = 0, lastPercent = 0;
  const checked = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength;
      if (received > length) throw new Error('音频长度已变化。');
      const percent = Math.floor(received * 100 / length);
      if (percent !== lastPercent) { lastPercent = percent; progress(percent); }
      controller.enqueue(chunk);
    },
    flush() {
      if (received !== length) throw new Error('音频尚未完整下载。');
    }
  }));
  return new Response(checked, { headers: { 'Content-Type': type } }).blob();
}
