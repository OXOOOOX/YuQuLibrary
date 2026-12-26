import assert from 'node:assert/strict';
import test from 'node:test';
import { EpisodeAudio, maxDownloadBytes, playbackRange } from '../apps/web/app/episode-audio-cache.ts';

const mediaPath = '/api/media/episode', block = 64 * 1024;
const bytes = (start, length) => Uint8Array.from({ length }, (_, i) => (i + start) % 251);
function fakeMedia(t, size, intercept = response => response) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    assert.equal(path, mediaPath);
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    const { start, end } = playbackRange(options.headers.Range, size);
    const sequence = calls.push({ start, end, signal: options.signal }) - 1;
    // No Content-Length, to reproduce the streamed Next.js response.
    const packet = bytes(start, end - start + 1);
    const response = new Response(packet, { status: 206, headers: {
      'Content-Type': 'audio/mpeg', 'Content-Range': 'bytes ' + start + '-' + end + '/' + size
    } });
    return intercept(response, sequence);
  });
  const store = new EpisodeAudio(mediaPath);
  t.after(() => store.dispose());
  return { store, calls, ranges: () => calls.map(({ start, end }) => [start, end]) };
}

test('opening and seeking load only the relevant blocks; explicit download fills holes in order', async t => {
  const size = 19 * block + 77;
  const { store, calls, ranges } = fakeMedia(t, size);
  await store.open();
  assert.equal(store.size, size);
  assert.deepEqual(ranges(), [[0, block - 1]]);
  assert.deepEqual(await store.slice(17 * block + 1, 17 * block + 6), bytes(17 * block + 1, 5));
  await store.slice(17 * block, size);
  assert.deepEqual(ranges(), [[0, block - 1], [17 * block, 18 * block - 1]]);
  const progress = [];
  const blob = await store.download(new AbortController().signal, n => progress.push(n));
  assert.equal(blob.type, 'audio/mpeg');
  assert.deepEqual(await blob.bytes(), bytes(0, size));
  assert.deepEqual(ranges().slice(2), [[block, 17 * block - 1], [18 * block, size - 1]]);
  assert.equal(progress.at(-1), 100);
  assert.equal(calls.reduce((sum, range) => sum + range.end - range.start + 1, 0), size);
  assert.deepEqual(await store.slice(size - 7, size + block), bytes(size - 7, 7));
  assert.equal(calls.length, 4);
});

test('a seek can join an active download, whose cancellation must leave playback alive', async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const { store, calls } = fakeMedia(t, 24 * block, async (reply, i) => {
    if (i === 1) { started.resolve(); await gate.promise; }
    return reply;
  });
  await store.open();
  const controller = new AbortController();
  const downloading = assert.rejects(store.download(controller.signal, () => {}), { name: 'AbortError' });
  await started.promise;
  const playback = store.slice(5 * block, 5 * block + 7);
  controller.abort();
  assert.equal(calls[1].signal.aborted, false);
  gate.resolve();
  assert.deepEqual(await playback, bytes(5 * block, 7));
  await downloading;
  assert.equal(calls.length, 2);
  await store.download(new AbortController().signal, () => {});
  assert.equal(calls[2].start, 17 * block);
});

test('cancel retires the pending transfer immediately; late data cannot poison a retry', async t => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const { store, calls } = fakeMedia(t, 3 * block, async (reply, i) => {
    if (i === 1) { started.resolve(); await gate.promise; }
    return reply;
  });
  await store.open();
  const controller = new AbortController();
  const cancelled = assert.rejects(store.download(controller.signal, () => {}), { name: 'AbortError' });
  await started.promise;
  controller.abort();
  assert.ok(calls[1].signal.aborted);
  const retry = store.download(new AbortController().signal, () => {});
  assert.equal((await retry).size, 3 * block);
  gate.resolve();
  await cancelled;
  assert.equal(calls.length, 3);
});

test('disposing a player stops all outstanding work, including coalesced seeks', async t => {
  const gate = Promise.withResolvers();
  const { store, calls } = fakeMedia(t, block * 2, async (reply, i) => {
    if (i) await gate.promise;
    return reply;
  });
  await store.open();
  const first = assert.rejects(store.slice(block, block + 5));
  const second = assert.rejects(store.slice(block + 20, block + 50));
  store.dispose(); gate.resolve();
  await Promise.all([first, second]);
  assert.ok(calls[1].signal.aborted);
  await assert.rejects(store.slice(0, block));
  assert.equal(calls.length, 2);
});

test('a stalled first response body times out and does not block retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bodyStarted = Promise.withResolvers();
  const { store, calls } = fakeMedia(t, block * 2, (reply, i) => {
    if (i !== 0) return reply;
    const body = new ReadableStream({
      pull(controller) {
        calls[0].signal.addEventListener('abort', () => controller.error(calls[0].signal.reason), { once: true });
        bodyStarted.resolve();
      }
    });
    return new Response(body, { status: 206, headers: reply.headers });
  });
  const first = assert.rejects(store.open(), { name: 'AbortError' });
  await bodyStarted.promise;
  t.mock.timers.tick(15001);
  await first;
  await store.open();
  assert.equal(store.size, 2 * block);
  assert.equal(calls.length, 2);
});

test('over-limit episodes stay playable without extra download requests', async t => {
  const size = maxDownloadBytes + 1;
  const { store, calls } = fakeMedia(t, size);
  await store.open();
  await assert.rejects(store.download(new AbortController().signal, assert.fail), { name: 'QuotaExceededError' });
  assert.equal(calls.length, 1);
  assert.deepEqual(await store.slice(size - 1, size), bytes(size - 1, 1));
});

test('rejects full responses, truncated data, wrong offsets, non-audio and altered totals', async t => {
  const fetch = t.mock.method(globalThis, 'fetch');
  for (const [length, range = 'bytes 0-3/4', type = 'audio/mpeg', status = 206] of [
    [3], [5], [4, 'bytes 1-4/5'], [4, 'bytes 0-3/7'], [4, 'bytes 0-3/0'],
    [4, 'bytes 0-3/1073741825'], [4, ''], [4, undefined, 'text/html'],
    [4, undefined, undefined, 200], [4, undefined, undefined, 401]
  ]) {
    fetch.mock.mockImplementationOnce(async () => new Response(new Uint8Array(length), { status, headers: {
      'content-type': type, 'content-range': range
    } }));
    await assert.rejects(new EpisodeAudio(mediaPath).open());
  }
  for (const field of ['content-type', 'content-range']) {
    const { store } = fakeMedia(t, 2 * block, (response, i) => {
      if (i === 1) response.headers.set(field, field === 'content-type' ? 'audio/wav' : 'bytes 65536-131071/131073');
      return response;
    });
    await store.open();
    await assert.rejects(store.download(new AbortController().signal, () => {}));
  }
});

test('the virtual media source handles open, bounded and suffix ranges and rejects invalid ranges', () => {
  assert.deepEqual(playbackRange(null, 20), { start: 0, end: 19 });
  assert.deepEqual(playbackRange('bytes=5-', 20), { start: 5, end: 19 });
  assert.deepEqual(playbackRange('bytes=0-0', 20), { start: 0, end: 0 });
  assert.deepEqual(playbackRange('bytes=12-22', 20), { start: 12, end: 19 });
  assert.deepEqual(playbackRange('bytes=-7', 20), { start: 13, end: 19 });
  for (const value of ['bytes=20-', 'bytes=-0', 'bytes=1-0', 'bytes=1-2,8-9', 'bytes=-', 'bytes=AAA', 'xxx=0-1']) {
    assert.equal(playbackRange(value, 20), null);
  }
});
