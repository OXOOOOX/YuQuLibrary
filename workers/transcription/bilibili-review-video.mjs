import { randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { resolveBilibiliVideo } from '../../packages/domain/src/bilibili.ts';
import { openRemote } from '../../packages/domain/src/remote.ts';

const MAX_BYTES = 100 * 1024 * 1024;
const PART_BYTES = 1024 * 1024;
const transient = new Set(['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENETRESET',
  'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'REMOTE_IDLE_TIMEOUT', 'REMOTE_HEADERS_TIMEOUT']);

const fail = code => Object.assign(new Error(code), { code });
function invalidResponse() { return fail('video_response_inconsistent'); }
function unavailable(error, timedOut) {
  if (timedOut || error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR') return ['video_timeout', true];
  const code = error?.code;
  if (code === 'REMOTE_HEADERS_TIMEOUT') return ['video_headers_timeout', true];
  if (code === 'REMOTE_IDLE_TIMEOUT') return ['video_idle_timeout', true];
  if (transient.has(code)) return ['video_connection_interrupted', true];
  if (code === 'ENOTFOUND') return ['video_dns_unavailable', true];
  if (code === 'REMOTE_HTTP_STATUS') {
    const status = Number(/\bHTTP (\d{3})\b/u.exec(String(error.message))?.[1]);
    return ['video_http_error', status === 408 || (status >= 500 && status < 600)];
  }
  if (code === 'BILIBILI_VIDEO_TOO_LARGE' || code === 'video_too_large') return ['video_too_large', false];
  if (code === 'BILIBILI_PAGE_CHANGED' || code === 'BILIBILI_DURATION_MISMATCH') return ['video_part_changed', false];
  if (code === 'BILIBILI_SOURCE_RESTRICTED' || code === 'IMPORT_SOURCE_INVALID') return ['video_source_restricted', false];
  if (typeof code === 'string' && code.startsWith('BILIBILI_')) return ['video_source_unavailable', false];
  if (code === 'video_response_inconsistent' || code === 'video_version_changed' || code === 'video_storage') return [code, false];
  return ['video_unavailable', true];
}
function contentLength(response) {
  const raw = response.headers['content-length'];
  if (raw === undefined) return null;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) throw invalidResponse();
  const bytes = Number(raw);
  if (bytes > MAX_BYTES) throw fail('video_too_large');
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw invalidResponse();
  return bytes;
}
function strongEtag(tag) {
  return typeof tag === 'string' && tag.length <= 512 && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(tag);
}

async function readPart(url, start, end, total, etag, signal, transport) {
  const expected = end - start + 1;
  const response = await transport(url, signal, { site: 'bilibili', range: { start, end, etag } });
  // If-Range legitimately returns a complete replacement representation. Never append it.
  if (response.statusCode === 200 && response.sourceUrl === url) return { replacement: response };
  try {
    if (response.sourceUrl !== url || response.headers.etag !== etag) throw fail('video_version_changed');
    if (response.statusCode !== 206 ||
        response.headers['content-range'] !== `bytes ${start}-${end}/${total}` || contentLength(response) !== expected) {
      throw invalidResponse();
    }
    const parts = [];
    let received = 0;
    for await (const chunk of response) {
      received += chunk.length;
      if (received > expected) throw invalidResponse();
      parts.push(chunk);
    }
    if (received !== expected) throw Object.assign(new Error('video_range_truncated'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
    return { bytes: Buffer.concat(parts, received) };
  } finally { response.destroy(); }
}

/** The destination is private to the current ASR lease. Return a complete, seekable MP4 or no visual evidence. */
export async function fetchReviewVideo(source, workDirectory, signal, {
  resolveVideo = resolveBilibiliVideo, transport = openRemote, onUnavailable
} = {}) {
  const cancel = new AbortController();
  const bounded = AbortSignal.any([signal, cancel.signal, AbortSignal.timeout(300_000)]);
  let file, response, complete = false;
  const path = join(workDirectory, `review-${randomUUID()}.mp4`);
  try {
    // A temporary failure before the first byte should not cost the first
    // disputed sentence its only opportunity for review.
    for (let attempt = 0; ; attempt++) {
      try {
        const url = await resolveVideo(source, bounded);
        response = await transport(url, bounded, { site: 'bilibili' });
        break;
      } catch (error) {
        bounded.throwIfAborted();
        if (attempt || !unavailable(error, false)[1]) throw error;
        await wait(1000, undefined, { signal: bounded });
      }
    }
    if (response.statusCode !== 200) throw invalidResponse();
    let total = contentLength(response);
    const finalUrl = response.sourceUrl;
    file = await open(path, 'wx', 0o600).catch(() => { throw fail('video_storage'); });
    let offset = 0, retries = 4, restarts = 0;
    async function write(bytes) {
      let n = 0;
      while (n < bytes.length) {
        const { bytesWritten } = await file.write(bytes, n, bytes.length - n, offset + n).catch(() => { throw fail('video_storage'); });
        if (bytesWritten <= 0) throw fail('video_storage');
        n += bytesWritten;
      }
      offset += n;
    }
    for (;;) {
      const etag = response.headers.etag;
      const permitsRanges = total !== null && strongEtag(etag) && response.headers['accept-ranges'] === 'bytes';
      try {
        for await (const bytes of response) {
          if (offset + bytes.length > MAX_BYTES) throw fail('video_too_large');
          if (total !== null && offset + bytes.length > total) throw invalidResponse();
          await write(bytes);
        }
        if (!offset) throw invalidResponse();
        if (total !== null && offset !== total) throw Object.assign(new Error('video_truncated'), {code: 'ERR_STREAM_PREMATURE_CLOSE'});
        break;
      } catch (error) {
        bounded.throwIfAborted();
        if (!transient.has(error.code)) throw error;
      } finally { response.destroy(); }
      let replacement;
      if (permitsRanges && offset < total) {
        while (offset < total) {
          let part;
          try {
            part = await readPart(finalUrl, offset, Math.min(total, offset + PART_BYTES) - 1, total, etag, bounded, transport);
          } catch (error) {
            bounded.throwIfAborted();
            if (!transient.has(error.code) || retries-- <= 0) throw error;
            continue;
          }
          if (part.replacement) { replacement = part.replacement; break; }
          await write(part.bytes);
        }
        if (offset === total) break;
      }
      if (restarts++ >= 1) {
        replacement?.destroy();
        throw fail(replacement ? 'video_version_changed' : 'ERR_STREAM_PREMATURE_CLOSE');
      }
      response = replacement ?? await transport(finalUrl, bounded, { site: 'bilibili' });
      if (response.sourceUrl !== finalUrl || response.statusCode !== 200) throw invalidResponse();
      const newTotal = contentLength(response);
      if (total !== null && newTotal !== total) throw fail('video_version_changed');
      total = newTotal;
      await file.truncate(0).catch(() => { throw fail('video_storage'); });
      offset = 0;
    }
    bounded.throwIfAborted();
    await file.close().catch(() => { throw fail('video_storage'); });
    complete = true;
    return path;
  } catch (error) {
    signal.throwIfAborted();
    onUnavailable?.(...unavailable(error, bounded.aborted));
    return null;
  } finally {
    cancel.abort();
    response?.destroy();
    if (file && !complete) {
      await file.close().catch(() => {});
      await unlink(path).catch(() => {});
    }
  }
}
