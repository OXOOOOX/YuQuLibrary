import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addAbortSignal, PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { createReviewVideoSource } from '../workers/transcription/review-video-windows.mjs';
import { createReviewMp4 } from './fixtures/review-mp4.mjs';

const url = 'https://test.bilivideo.com/video.m4s';
const etag = '"window-test"';
const video = createReviewMp4({ count: 8, sampleBytes: 13108 });
const durationMs = video.media.length * 5000;
const offset = i => video.prefix.length + video.media.slice(0, i).reduce((n, part) => n + part.length, 0);
const clipBytes = (first, last) => Buffer.concat([video.init, ...video.media.slice(first, last + 1)]);

function response(stream, size, statusCode, otherHeaders) {
  return Object.assign(stream, { sourceUrl: url, statusCode,
    headers: { etag, 'content-length': String(size), ...otherHeaders } });
}

function partial(range, headers = {}, alter) {
  const end = Math.min(video.total - 1, range.end);
  const bytes = Buffer.from(video.bytes.subarray(range.start, end + 1));
  alter?.(bytes);
  return response(Readable.from([bytes]), bytes.length, 206, {
    'content-range': `bytes ${range.start}-${end}/${video.total}`, ...headers
  });
}

function complete(headers = {}) {
  return response(Readable.from([video.bytes]), video.total, 200, headers);
}

async function source(t, transport, multipart) {
  const directory = await mkdtemp(join(tmpdir(), 'yuqu-window-'));
  const controller = new AbortController();
  const requests = [], diagnostics = [];
  const store = createReviewVideoSource({ durationMs }, directory, controller.signal, {
    resolveVideo: async () => url,
    transport: async (address, signal, options) => {
      assert.equal(address, url);
      assert.equal(options.site, 'bilibili');
      if (options.bilibiliReviewRanges) {
        return multipart ? multipart(options.bilibiliReviewRanges) : response(Readable.from([]), 0, 416);
      }
      const range = options.range;
      requests.push(range ? [range.start, range.end] : null);
      return transport(range, signal);
    },
    onUnavailable: (reason, retryable) => diagnostics.push([reason, retryable])
  });
  t.after(async () => {
    controller.abort();
    try { await store.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  return { store, requests, diagnostics, controller };
}

test('reads only selected GOPs and their successor, reuses overlapping fragments and maps distant frames separately', async t => {
  const { store, requests } = await source(t, range => {
    assert.ok(range);
    return partial(range);
  });
  const first = await store.getVideo([11450, 11100, 11450]);
  assert.deepEqual(first.frames.map(f => f.atMs), [11100, 11450]);
  assert.equal(first.frames[0].path, first.frames[1].path);
  assert.deepEqual(await readFile(first.frames[0].path), clipBytes(2, 3));
  assert.deepEqual(requests, [[0, 65535], [offset(2), offset(4) - 1]]);

  const overlap = await store.getVideo([16100]);
  assert.deepEqual(await readFile(overlap.frames[0].path), clipBytes(3, 4));
  assert.deepEqual(requests.slice(2), [[offset(4), offset(5) - 1]]);

  const distant = await store.getVideo([11100, 31100]);
  assert.notEqual(distant.frames[0].path, distant.frames[1].path);
  assert.deepEqual(await readFile(distant.frames[0].path), clipBytes(2, 3));
  assert.deepEqual(await readFile(distant.frames[1].path), clipBytes(6, 7));
  assert.deepEqual(requests.slice(3), [[offset(6), offset(8) - 1]]);
});

test('a pinned multipart response can serve a changed edge range and all later windows without reading intervening bytes', async t => {
  const pairs = [];
  function multipart({ headerEnd, start, end }) {
    pairs.push([start, end]);
    assert.equal(headerEnd, video.prefix.length - 1);
    const parts = [];
    for (const [a, b] of [[0, headerEnd], [start, end]]) {
      parts.push(Buffer.from(`--yuqu\r\nContent-Type: video/mp4\r\nContent-Range: bytes ${a}-${b}/${video.total}\r\n\r\n`),
        video.bytes.subarray(a, b + 1), Buffer.from('\r\n'));
    }
    parts.push(Buffer.from('--yuqu--\r\n'));
    const body = Buffer.concat(parts);
    return response(Readable.from([body]), body.length, 206, { 'content-type': 'multipart/byteranges; boundary=yuqu' });
  }
  const { store, requests } = await source(t, range => {
    assert.ok(range);
    return partial(range, range.start >= offset(4) ? { etag: '"a-different-tag"' } : {});
  }, multipart);
  const first = await store.getVideo([11100]);
  assert.deepEqual(await readFile(first.frames[0].path), clipBytes(2, 3));
  const second = await store.getVideo([21100]);
  assert.deepEqual(await readFile(second.frames[0].path), clipBytes(4, 5));
  const third = await store.getVideo([31100]);
  assert.deepEqual(await readFile(third.frames[0].path), clipBytes(6, 7));
  assert.deepEqual(requests, [[0, 65535], [offset(2), offset(4) - 1], [offset(4), offset(6) - 1]]);
  assert.deepEqual(pairs, [[offset(4), offset(6) - 1], [offset(6), offset(8) - 1]]);
});

test('a server ignoring Range can supply the first clip while the tail of its one response is withheld', async t => {
  const body = new PassThrough();
  const earlyEnd = offset(2);
  const { store, requests, controller } = await source(t, (range, signal) => {
    assert.deepEqual(range, { start: 0, end: 65535 });
    body.write(video.bytes.subarray(0, earlyEnd));
    return response(addAbortSignal(signal, body), video.total, 200);
  });
  // A full-file wait would deadlock the test. Deliver the tail only after an
  // actual read of the selected clip's last byte has succeeded.
  const guard = setTimeout(() => controller.abort(new Error('waited for the video tail')), 3000);
  try {
    const early = await store.getVideo([1000]);
    assert.deepEqual(await readFile(early.frames[0].path), clipBytes(0, 1));
    assert.equal(body.readableEnded, false);
    body.end(video.bytes.subarray(earlyEnd));
    const late = await store.getVideo([31100]);
    assert.deepEqual(await readFile(late.frames[0].path), clipBytes(6, 7));
    assert.deepEqual(await readFile(await store.getVideo(null)), video.bytes);
    assert.deepEqual(requests, [[0, 65535]]);
  } finally { clearTimeout(guard); }
});

test('a structurally corrupt fragment falls back to the complete pinned representation', async t => {
  const { store, requests, diagnostics } = await source(t, range => {
    if (!range) return complete();
    return partial(range, {}, range.start ? bytes => bytes.write('bad!', 4) : undefined);
  });
  const path = await store.getVideo([11100]);
  assert.deepEqual(await readFile(path), video.bytes);
  assert.equal(await store.getVideo([31100]), path);
  assert.deepEqual(requests, [[0, 65535], [offset(2), offset(4) - 1], null]);
  assert.deepEqual(diagnostics, []);
});

test('before any clip is delivered a refreshed complete representation can replace the failed probe', async t => {
  const replacement = Buffer.from(video.bytes);
  replacement[replacement.length - 1] ^= 1;
  const { store, requests } = await source(t, range => {
    if (!range) return response(Readable.from([replacement]), replacement.length, 200, { etag: '"new-version"' });
    if (range.start === 0 && range.end !== 65535) return response(Readable.from([]), 0, 416);
    return partial(range, range.start ? { etag: '"new-version"' } : {});
  });
  const full = await store.getVideo([11100]);
  assert.deepEqual(await readFile(full), replacement);
  assert.deepEqual(requests, [[0, 65535], [offset(2), offset(4) - 1], [offset(2), offset(3) - 1],
    [0, offset(4) - 1], null]);
});

test('a new entity tag cannot contribute to an existing timeline or replace its already published evidence', async t => {
  const { store, requests, diagnostics } = await source(t, range => {
    if (!range) return complete({ etag: '"new-version"' });
    if (range.start === 0 && range.end !== 65535) {
      return partial(range, { etag: '"new-version"' }, b => { b[offset(3) - 1] ^= 1; });
    }
    return partial(range, range.start >= offset(4) ? { etag: '"new-version"' } : {});
  });
  const before = await store.getVideo([11100]);
  assert.deepEqual(await readFile(before.frames[0].path), clipBytes(2, 3));
  assert.equal(await store.getVideo([16100]), null);
  assert.equal(await store.getVideo(null), null);
  assert.deepEqual(requests, [[0, 65535], [offset(2), offset(4) - 1], [offset(4), offset(5) - 1],
    [offset(4), offset(5) - 1], [0, offset(5) - 1], null]);
  assert.deepEqual(diagnostics, [['video_version_changed', false]]);
});

test('a checked prefix binds a changed validator to the init and every previously used fragment', async t => {
  const { store, requests } = await source(t, range => {
    assert.ok(range);
    return partial(range, range.end >= offset(5) - 1 ? { etag: '"alternate"' } : {});
  });
  await store.getVideo([11100]);
  const result = await store.getVideo([16100]);
  assert.deepEqual(await readFile(result.frames[0].path), clipBytes(3, 4));
  assert.deepEqual(requests.at(-1), [0, offset(5) - 1]);
  const later = await store.getVideo([31100]);
  assert.deepEqual(await readFile(later.frames[0].path), clipBytes(6, 7));
  assert.deepEqual(requests.at(-1), [offset(6), offset(8) - 1]);
});

test('one unavailable scene cannot suppress a later valid window on the same representation', async t => {
  let unavailable = false;
  const { store } = await source(t, range => {
    if (unavailable) throw Object.assign(new Error('HTTP 403'), { code: 'REMOTE_HTTP_STATUS' });
    return partial(range);
  });
  await store.getVideo([11100]);
  unavailable = true;
  assert.equal(await store.getVideo([21100]), null);
  unavailable = false;
  const next = await store.getVideo([31100]);
  assert.deepEqual(await readFile(next.frames[0].path), clipBytes(6, 7));
});

test('aborting a pending window terminates its open response without another transfer', async t => {
  const body = new PassThrough();
  const opened = Promise.withResolvers();
  const { store, controller, requests } = await source(t, (_range, signal) => {
    body.write(video.bytes.subarray(0, 65536));
    opened.resolve();
    return response(addAbortSignal(signal, body), video.total, 200);
  });
  const window = store.getVideo([31100]);
  await opened.promise;
  controller.abort(new Error('test cancellation'));
  await assert.rejects(window, /test cancellation/);
  assert.equal(body.destroyed, true);
  assert.deepEqual(requests, [[0, 65535]]);
});

test('an unversioned complete response is consumed once without borrowing bytes for clips', async t => {
  const { store, requests } = await source(t, () => complete({ etag: 'W/"weak"' }));
  const full = await store.getVideo([11100]);
  assert.deepEqual(await readFile(full), video.bytes);
  assert.equal(await store.getVideo(null), full);
  assert.deepEqual(requests, [[0, 65535]]);
});

test('cancelling complete recovery after a truncated fragment aborts its transfer', async t => {
  const fallback = Promise.withResolvers();
  const body = new PassThrough();
  const { store, controller, requests, diagnostics } = await source(t, (range, signal) => {
    if (range?.start === 0) return partial(range);
    if (range) {
      return response(Readable.from([Buffer.from([0])]), range.end - range.start + 1, 206, {
        'content-range': `bytes ${range.start}-${range.end}/${video.total}`
      });
    }
    body.write(video.prefix);
    fallback.resolve();
    return response(addAbortSignal(signal, body), video.total, 200);
  });
  const window = store.getVideo([11100]);
  await fallback.promise;
  controller.abort(new Error('cancel full recovery'));
  await assert.rejects(window, /cancel full recovery/);
  assert.equal(body.destroyed, true);
  assert.deepEqual(requests, [[0, 65535], [offset(2), offset(4) - 1], [offset(2), offset(4) - 1], null]);
  assert.deepEqual(diagnostics, []);
});

test('validated early frames survive a truncated 200 and later windows resume on the same entity', async t => {
  const { store, requests } = await source(t, range => {
    if (range?.start === 0) {
      return response(Readable.from([video.bytes.subarray(0, offset(2))]), video.total, 200);
    }
    assert.ok(range);
    return partial(range);
  });
  const early = await store.getVideo([1000]);
  assert.deepEqual(await readFile(early.frames[0].path), clipBytes(0, 1));
  const late = await store.getVideo([31100]);
  assert.deepEqual(await readFile(late.frames[0].path), clipBytes(6, 7));
  assert.deepEqual(requests, [[0, 65535], [offset(6), offset(8) - 1]]);
});
