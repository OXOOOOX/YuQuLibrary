import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveBilibiliVideo } from '../../packages/domain/src/bilibili.ts';
import { openRemote } from '../../packages/domain/src/remote.ts';
import { fetchReviewVideo } from './bilibili-review-video.mjs';
import { parseReviewMp4Index, validateReviewFragment } from './mp4-review-index.mjs';
import { readReviewMultipart } from './review-multipart.mjs';
import { createReviewTransferPolicy } from './review-transfer-policy.mjs';

const LIMIT = 100 * 1024 * 1024;
const PREFIX = 64 * 1024;
const REQUEST = 4 * 1024 * 1024;
const invalid = () => new Error('review_window_invalid');
const versionChanged = () => Object.assign(invalid(), { code: 'video_version_changed' });
const strongTag = tag => typeof tag === 'string' && tag.length <= 512 && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(tag);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const interrupted = new Set(['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
  'ENETRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN', 'REMOTE_IDLE_TIMEOUT', 'REMOTE_HEADERS_TIMEOUT']);

async function retryTransfer(action, signal) {
  try { return await action(); }
  catch (error) {
    signal.throwIfAborted();
    if (!interrupted.has(error.code) && error.name !== 'TimeoutError') throw error;
    return action();
  }
}

function lengthOf(value) {
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value)) throw invalid();
  const n = Number(value);
  if (n < 1 || n > LIMIT) throw invalid();
  return n;
}

async function readBody(response, size) {
  const parts = [];
  let received = 0;
  for await (const bytes of response) {
    received += bytes.length;
    if (received > size) throw invalid();
    parts.push(bytes);
  }
  if (received !== size) throw Object.assign(invalid(), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
  return Buffer.concat(parts, size);
}

// A CDN may ignore Range and send a single complete response. A fully received
// fragment can be decoded while later bytes of that same representation arrive.
async function progressiveFile(response, total, path, signal) {
  const file = await open(path, 'wx+', 0o600);
  const abort = () => response.destroy();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  let written = 0, finished = false, error;
  let changed = Promise.withResolvers();
  function notify() {
    const previous = changed;
    changed = Promise.withResolvers();
    previous.resolve();
  }
  const transfer = (async () => {
    try {
      for await (const bytes of response) {
        if (written + bytes.length > total) throw invalid();
        // Concurrent positional reads can move the shared file cursor on Windows.
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesWritten } = await file.write(bytes, offset, bytes.length - offset, written + offset);
          if (!bytesWritten) throw invalid();
          offset += bytesWritten;
        }
        written += bytes.length;
        notify();
      }
      if (written !== total) throw Object.assign(invalid(), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
    } catch (cause) { error = cause; }
    finally { finished = true; signal.removeEventListener('abort', abort); response.destroy(); notify(); }
  })();
  async function until(end) {
    while (!finished && (written < end || end === total)) await changed.promise;
    if (written < end || (finished && error && end === total)) throw error ?? invalid();
  }
  return {
    path, until,
    get receivedBytes() { return written; },
    get complete() { return finished && !error && written === total; },
    async read(start, end) {
      await until(end + 1);
      const bytes = Buffer.allocUnsafe(end - start + 1);
      let n = 0;
      while (n < bytes.length) {
        const { bytesRead } = await file.read(bytes, n, bytes.length - n, start + n);
        if (!bytesRead) throw invalid();
        n += bytesRead;
      }
      return bytes;
    },
    async close() { response.destroy(); await transfer; await file.close(); }
  };
}

// Include the following GOP: on a frame boundary FFmpeg may select the next
// displayed frame. Adjacent requests share fragments, including across chunks.
function planWindows(index, times) {
  if (!Array.isArray(times) || !times.length || times.length > 64) throw invalid();
  const groups = [];
  for (const atMs of [...new Set(times)].sort((a,b) => a-b)) {
    if (!Number.isSafeInteger(atMs) || atMs < 0) throw invalid();
    const i = index.fragments.findIndex(f => atMs >= f.startMs && atMs < f.endMs);
    if (i < 0) throw invalid();
    const first = i > 0 && atMs - index.fragments[i].startMs < 5 ? i - 1 : i;
    const last = Math.min(i + 1, index.fragments.length - 1);
    const previous = groups.at(-1);
    if (previous && first <= previous.last + 1) {
      previous.last = Math.max(previous.last, last);
      previous.times.push(atMs);
    } else groups.push({ first, last, times: [atMs] });
  }
  return groups;
}

export function createReviewVideoSource(source, workDirectory, signal, {
  resolveVideo = resolveBilibiliVideo, transport = openRemote, onUnavailable, onStrategy,
  policy = createReviewTransferPolicy(source.durationMs), now = () => performance.now()
} = {}) {
  const id = randomUUID();
  const temporary = name => join(workDirectory, `review-${id}-${name}`);
  let url, total, tag, index, header, init, linear, pendingFull, fullPath, fullMode = false;
  let deliveredClips = false, addressHint, preferPair = false, pairUnsupported = false;
  let fullAttempts = 0, nextFull = 0;
  const localFragments = new Map(), witnesses = new Map(), clips = [];
  let background, lastPublished = now(), waitThisChunk = 0, bodyMs = 0;
  let furthestWitness = 0;

  // Speculative I/O has its own request and file. It never owns the foreground
  // retry budget or blocks a normal range read while its bytes are in flight.
  function startBackground(endMs, estimate) {
    const controller = new AbortController();
    const bounded = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(300000)]);
    const address = url;
    const job = { controller, started: now(), stream: null, tag: null, done: false };
    background = job;
    onStrategy?.({ action: 'start', endMs, totalBytes: total, ...estimate });
    job.transfer = (async () => {
      let response;
      try {
        response = await openVideo(address, bounded, { site: 'bilibili' });
        if (response.sourceUrl !== address || response.statusCode !== 200 || !strongTag(response.headers.etag) ||
            lengthOf(response.headers['content-length']) !== total) throw invalid();
        job.tag = response.headers.etag;
        job.stream = await progressiveFile(response, total, temporary('background.mp4'), bounded);
        await job.stream.until(total);
        onStrategy?.({ action: 'complete', bytes: total, elapsedMs: Math.round(now() - job.started) });
      } catch {
        onStrategy?.({ action: 'stop', reason: job.stopReason ?? (bounded.aborted ? 'cancelled_or_timed_out' : 'unavailable'),
          bytes: job.stream?.receivedBytes ?? 0, elapsedMs: Math.round(now() - job.started) });
      } finally { response?.destroy(); job.done = true; }
    })();
  }

  function stopBackground(reason) {
    if (!background || background.done || background.controller.signal.aborted) return;
    background.stopReason = reason;
    background.controller.abort();
  }

  // Adoption happens only on the serial review path: all prior clip witnesses
  // are stable while checking the complete response, including a changed ETag.
  async function useCompletedBackground() {
    if (!background?.stream?.complete || background.rejected) return false;
    try {
      const read = background.stream.read;
      if (!(await read(0, header.length - 1)).equals(header)) throw versionChanged();
      for (const [i, fragment] of index.fragments.entries()) {
        const bytes = await read(fragment.start, fragment.end);
        if (!validateReviewFragment(bytes, fragment, index) || (witnesses.has(i) && sha256(bytes) !== witnesses.get(i))) {
          throw versionChanged();
        }
      }
    }
    catch { signal.throwIfAborted(); background.rejected = true; return false; }
    fullPath = background.stream.path;
    tag = background.tag;
    return true;
  }

  async function readBackground(start, end) {
    const job = background;
    if (!job?.stream || job.rejected || job.tag !== tag || job.stream.receivedBytes <= Math.max(end, furthestWitness)) return null;
    try {
      if (!job.historyVerified) {
        await verifyHistory(job.stream.read);
        job.historyVerified = true;
      }
      return await job.stream.read(start, end);
    } catch {
      signal.throwIfAborted();
      job.rejected = true;
      stopBackground('inconsistent_or_unreadable');
      return null;
    }
  }

  function afterPublish({ startMs, endMs }) {
    const at = now();
    const estimate = policy.afterPublish({ startMs, endMs, elapsedMs: at - lastPublished, rangeWaitMs: waitThisChunk, totalBytes: total });
    lastPublished = at;
    waitThisChunk = 0;
    if (signal.aborted || endMs >= source.durationMs || !index || !deliveredClips || fullPath || linear) return;
    if (!background) {
      if (estimate.background) startBackground(endMs, estimate);
      return;
    }
    const received = background.stream?.receivedBytes ?? 0, elapsed = at - background.started;
    const current = index.fragments.find(f => f.endMs >= endMs);
    const remainingWork = estimate.estimatedComputeMs + estimate.estimatedSparseWaitMs;
    if (!background.done && elapsed >= 15000 && current && received < current.start &&
        (!Number.isFinite(remainingWork) || (total - received) * elapsed / Math.max(received, 1) > remainingWork)) {
      stopBackground('behind_playback');
    }
  }

  async function openVideo(address, s, options) {
    try { return await transport(address, s, { ...options, ...(addressHint ? { bilibiliAddressHint: addressHint } : {}) }); }
    catch (error) {
      if (interrupted.has(error.code)) addressHint = undefined;
      throw error;
    }
  }
  function rememberAddress(response) {
    const address = response.socket?.remoteAddress;
    if (address) addressHint = { hostname: new URL(response.sourceUrl).hostname, address };
  }

  async function getBytes(start, end, requestSignal) {
    if (linear) {
      try { return await linear.read(start, Math.min(end, total - 1)); }
      catch {
        requestSignal.throwIfAborted();
        // A prefix from a truncated 200 may already have supplied valid
        // frames. Recover the missing window from the same pinned version.
        await linear.close();
        await unlink(linear.path);
        linear = undefined;
      }
    }
    const response = await openVideo(url, requestSignal, { site: 'bilibili', range: { start, end } });
    let retained = false;
    try {
      if (tag && response.sourceUrl !== url) throw versionChanged();
      const nextTag = response.headers.etag;
      if (tag && tag !== nextTag) throw versionChanged();
      if (response.statusCode === 200) {
        if (!tag && (!strongTag(nextTag) || response.headers['content-length'] === undefined)) {
          // The ordinary downloader can consume this response, including an
          // unversioned stream, from byte zero without splicing representations.
          pendingFull = response; url = response.sourceUrl; retained = true;
          throw invalid();
        }
        const size = lengthOf(response.headers['content-length']);
        if (total !== undefined && size !== total) throw invalid();
        if (background && !background.done) {
          stopBackground('range_returned_full_video');
          await background.transfer;
        }
        total = size; tag = nextTag; url = response.sourceUrl;
        rememberAddress(response);
        linear = await progressiveFile(response, total, temporary('stream.mp4'), requestSignal);
        retained = true;
        return await linear.read(start, Math.min(end, total - 1));
      }
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers['content-range'] ?? '');
      if (response.statusCode !== 206 || !strongTag(nextTag) || !match) throw invalid();
      const size = lengthOf(match[3]), last = Math.min(end, size - 1);
      if ((total !== undefined && total !== size) || Number(match[1]) !== start || Number(match[2]) !== last ||
          lengthOf(response.headers['content-length']) !== last - start + 1) throw invalid();
      total = size; tag = nextTag; url = response.sourceUrl;
      rememberAddress(response);
      const started = now();
      try { const part = await readBody(response, last - start + 1); bodyMs += now() - started; return part; }
      catch (error) { if (interrupted.has(error.code)) addressHint = undefined; throw error; }
    } finally { if (!retained) response.destroy(); }
  }

  async function getFull(bounded) {
    // A failed fetch for one window does not invalidate the parsed index.
    // Later disputed terms may still be available as verified byte ranges.
    if (!index) fullMode = true;
    if (fullPath) return fullPath;
    if (background) {
      // A whole track is explicitly required here. Reuse an active GET rather
      // than opening a second full transfer; a failed speculative GET is optional.
      await background.transfer;
      signal.throwIfAborted();
      if (await useCompletedBackground()) return fullPath;
    }
    if (linear) {
      try { await linear.until(total); fullPath = linear.path; return fullPath; }
      catch { signal.throwIfAborted(); }
    }
    if (bounded.aborted || fullAttempts >= 2 || Date.now() < nextFull) return null;
    fullAttempts++;
    fullPath = await fetchReviewVideo(source, workDirectory, bounded, {
      resolveVideo: (src, s) => (deliveredClips || pendingFull) && url ? url : resolveVideo(src, s),
      async transport(address, s, options) {
        let r;
        if (pendingFull) { r = pendingFull; pendingFull = undefined; }
        else r = await openVideo(address, s, options);
        // Previously published screenshot evidence pins the representation.
        if (deliveredClips && tag && (r.sourceUrl !== url || r.headers.etag !== tag ||
            (r.statusCode === 200 && Number(r.headers['content-length']) !== total))) {
          r.destroy(); throw versionChanged();
        }
        return r;
      },
      onUnavailable(reason, retryable) {
        nextFull = retryable ? Date.now() + 30000 : Infinity;
        onUnavailable?.(reason, retryable, fullAttempts);
      }
    }).catch(error => {
      signal.throwIfAborted();
      if (!bounded.aborted) throw error;
      nextFull = Date.now() + 30000;
      onUnavailable?.('video_timeout', true, fullAttempts);
      return null;
    });
    return fullPath;
  }

  async function makeClip(group, requestSignal) {
    const path = temporary(`clip-${group.first}-${group.last}.mp4`);
    clips.push(path);
    const file = await open(path, 'wx', 0o600);
    try {
      await file.writeFile(init);
      let i = group.first;
      while (i <= group.last) {
        const f = index.fragments[i];
        if (localFragments.has(i)) {
          await file.writeFile(await readFile(localFragments.get(i++)));
          continue;
        }
        let last = i;
        while (last < group.last && !localFragments.has(last + 1) &&
            index.fragments[last + 1].end - f.start + 1 <= REQUEST) last++;
        if (index.fragments[last].end - f.start + 1 > REQUEST) throw invalid();
        const end = index.fragments[last].end;
        let bytes = await readBackground(f.start, end);
        if (bytes && index.fragments.slice(i, last + 1).some(part =>
          !validateReviewFragment(bytes.subarray(part.start - f.start, part.end - f.start + 1), part, index))) {
          background.rejected = true;
          stopBackground('inconsistent_or_unreadable');
          bytes = null;
        }
        if (!bytes) {
          const started = now();
          bodyMs = 0;
          bytes = await getWindow(i, last, requestSignal);
          if (background) background.historyVerified = false;
          if (!linear && bodyMs > 0) policy.observeRange({ bytes: bytes.length, requestMs: now() - started, bodyMs });
        }
        for (; i <= last; i++) {
          const fragment = index.fragments[i];
          const part = bytes.subarray(fragment.start - f.start, fragment.end - f.start + 1);
          if (!validateReviewFragment(part, fragment, index)) throw invalid();
          witnesses.set(i, sha256(part));
          furthestWitness = Math.max(furthestWitness, fragment.end);
          if (!linear) {
            const cached = temporary(`fragment-${i}.bin`);
            await writeFile(cached, part, { flag: 'wx', mode: 0o600 });
            localFragments.set(i, cached);
          }
          await file.writeFile(part);
        }
      }
    } finally { await file.close(); }
    return group.times.map(atMs => ({ atMs, path }));
  }

  // A new strong validator can describe identical media on another CDN edge.
  // Adopt it only if one representation contains the exact init, entire index
  // and every original byte used to decode earlier clips. Equal lengths, frame
  // times or a matching *current* fragment alone cannot establish this.
  async function verifyHistory(read) {
    if (!(await read(0, header.length - 1)).equals(header)) throw versionChanged();
    for (const [i, hash] of witnesses) {
      const f = index.fragments[i];
      if (sha256(await read(f.start, f.end)) !== hash) throw versionChanged();
    }
  }
  async function recoverWindow(start, end, s) {
    const furthest = Math.max(end, furthestWitness);
    const boundedPrefix = furthest < REQUEST;
    // Version recovery sometimes needs a full stream of its own. Do not leave
    // a speculative full request consuming bandwidth alongside it.
    if (!boundedPrefix && background && !background.done) {
      stopBackground('recovering_version');
      await background.transfer;
    }
    const response = await openVideo(url, s, { site: 'bilibili',
      ...(boundedPrefix ? { range: { start: 0, end: furthest } } : {}) });
    let replacement;
    try {
      if (response.sourceUrl !== url || !strongTag(response.headers.etag)) throw versionChanged();
      let read;
      if (response.statusCode === 206 && boundedPrefix &&
          response.headers['content-range'] === `bytes 0-${furthest}/${total}` &&
          lengthOf(response.headers['content-length']) === furthest + 1) {
        const prefix = await readBody(response, furthest + 1);
        read = (a,b) => prefix.subarray(a,b+1);
      } else if (response.statusCode === 200 && lengthOf(response.headers['content-length']) === total) {
        replacement = await progressiveFile(response, total, temporary(`stream-${randomUUID()}.mp4`), s);
        read = replacement.read;
      } else throw invalid();
      await verifyHistory(read);
      const bytes = await read(start,end);
      tag = response.headers.etag;
      rememberAddress(response);
      if (replacement) { linear = replacement; replacement = undefined; }
      return bytes;
    } finally {
      if (replacement) { await replacement.close(); await unlink(replacement.path); }
      else if (response.statusCode !== 200 || !linear) response.destroy();
    }
  }

  async function getWindow(first, last, s) {
    const start = index.fragments[first].start, end = index.fragments[last].end;
    const read = (a,b) => retryTransfer(() => getBytes(a,b,s), s);
    // Some CDNs attach different validators to single byte ranges. Asking for
    // the original index and the target in one response can retain the original
    // strong validator without reading the intervening minutes of video.
    async function readPair() {
      const ranges = { headerEnd: header.length - 1, start, end };
      const r = await openVideo(url, s, { site: 'bilibili', bilibiliReviewRanges: ranges });
      try {
        if (r.sourceUrl !== url || r.headers.etag !== tag) throw versionChanged();
        if (r.statusCode !== 206 || !/^multipart\/byteranges\s*;/i.test(r.headers['content-type'] ?? '')) {
          pairUnsupported = true;
          throw invalid();
        }
        const started = now();
        const parts = await readReviewMultipart(r, { ...ranges, total }, s);
        bodyMs += now() - started;
        if (!parts.header.equals(header)) throw versionChanged();
        preferPair = true;
        rememberAddress(r);
        return parts.media;
      } finally { r.destroy(); }
    }
    const triedPair = preferPair && !pairUnsupported && !linear;
    if (triedPair) {
      try { return await retryTransfer(readPair, s); }
      catch { s.throwIfAborted(); preferPair = false; }
    }
    try { return await read(start,end); }
    catch (error) {
      s.throwIfAborted();
      if (error.code !== 'video_version_changed') throw error;
    }
    if (!triedPair && !pairUnsupported) {
      try { return await retryTransfer(readPair, s); }
      catch { s.throwIfAborted(); }
    }
    // Reject an inconsistent edge response. Retry at the natural segment
    // boundaries, still requiring the original URL, validator and total.
    try {
      const parts = [];
      for (const f of index.fragments.slice(first, last + 1)) parts.push(await read(f.start, f.end));
      return Buffer.concat(parts);
    } catch (error) {
      s.throwIfAborted();
      if (error.code !== 'video_version_changed') throw error;
    }
    return retryTransfer(() => recoverWindow(start,end,s), s);
  }

  async function getVideo(times) {
    signal.throwIfAborted();
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
    if (fullPath) return fullPath;
    if (await useCompletedBackground()) return fullPath;
    if (!times || fullMode) return getFull(bounded);
    const started = now();
    try {
      for (const path of clips.splice(0)) await unlink(path);
      if (!index) {
        url = await retryTransfer(() => resolveVideo(source, bounded), bounded);
        const prefix = await retryTransfer(() => getBytes(0, PREFIX - 1, bounded), bounded);
        index = parseReviewMp4Index(prefix, total, source.durationMs);
        if (!index) throw invalid();
        header = prefix.subarray(0, index.index.end + 1);
        init = prefix.subarray(index.init.start, index.init.end + 1);
      }
      const frames = [];
      for (const group of planWindows(index, times)) frames.push(...await makeClip(group, bounded));
      deliveredClips = true;
      return { frames };
    } catch {
      signal.throwIfAborted();
      return await getFull(bounded);
    } finally { waitThisChunk += now() - started; }
  }
  return { getVideo, afterPublish, async close() {
    stopBackground('finished');
    pendingFull?.destroy();
    await background?.transfer;
    try { await background?.stream?.close(); } finally { await linear?.close(); }
  } };
}
