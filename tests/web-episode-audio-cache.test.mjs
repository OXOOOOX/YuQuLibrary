import assert from 'node:assert/strict';
import test from 'node:test';
import { downloadEpisodeAudio } from '../apps/web/app/episode-audio-cache.ts';

const mediaPath = '/api/media/episode';
const audioHeaders = { 'Content-Type': 'audio/mpeg', 'Content-Length': '4' };

test('a complete episode preserves its audio bytes and reports download progress', async t => {
  const signal = new AbortController().signal;
  const chunks = [Uint8Array.of(1), Uint8Array.of(2, 3, 4)];
  const responseBody = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    }
  });
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    assert.equal(path, mediaPath);
    assert.equal(options.signal, signal);
    return new Response(responseBody, { headers: audioHeaders });
  });
  const progress = [];
  const blob = await downloadEpisodeAudio(mediaPath, signal, value => progress.push(value));
  assert.equal(blob.type, 'audio/mpeg');
  assert.deepEqual(await blob.bytes(), Uint8Array.of(1, 2, 3, 4));
  assert.deepEqual(progress, [25, 100]);
});

test('large episodes remain online and the cache reader cancels the extra transfer before buffering audio', async t => {
  let cancelled = false;
  const body = new ReadableStream({ cancel() { cancelled = true; } });
  t.mock.method(globalThis, 'fetch', async () => new Response(body, {
    headers: { ...audioHeaders, 'Content-Length': String(1024 ** 3) }
  }));
  await assert.rejects(() => downloadEpisodeAudio(mediaPath, new AbortController().signal, assert.fail), { name: 'QuotaExceededError' });
  assert.ok(cancelled);
});

test('truncated, partial, oversized and non-audio responses cannot become offline copies', async t => {
  const cases = [
    { size: 3, length: '4' },
    { size: 5, length: '4' },
    { size: 4, length: '4', status: 206 },
    { size: 4, length: '4', type: 'text/html' },
    { size: 4, length: null },
    { size: 4, length: String(100 * 1024 * 1024 + 1) }
  ];
  const mockedFetch = t.mock.method(globalThis, 'fetch');
  for (const { size, length, status = 200, type = 'audio/mpeg' } of cases) {
    const headers = new Headers({ 'Content-Type': type });
    if (length !== null) headers.set('Content-Length', length);
    mockedFetch.mock.mockImplementationOnce(async () => new Response(new Uint8Array(size), { status, headers }));
    await assert.rejects(() => downloadEpisodeAudio(mediaPath, new AbortController().signal, () => {}));
  }
});
