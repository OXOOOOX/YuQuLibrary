import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addAbortSignal, PassThrough, Readable } from 'node:stream';
import { setImmediate as nextTick, setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { createReviewVideoSource } from '../workers/transcription/review-video-windows.mjs';
import { createReviewMp4 } from './fixtures/review-mp4.mjs';

const url = 'https://test.bilivideo.com/recovery.m4s';
const oldTag = '"original"', newTag = '"other-edge"';
const video = createReviewMp4({ count: 14, sampleBytes: 104858 });
const boundaries = [video.prefix.length];
for (const part of video.media) boundaries.push(boundaries.at(-1) + part.length);
const clip = (first, last) => Buffer.concat([video.init, ...video.media.slice(first, last + 1)]);

function response(stream, statusCode, headers) {
  return Object.assign(stream, { statusCode, sourceUrl: url, headers });
}

function partial(range, etag, body = video.bytes.subarray(range.start, range.end + 1)) {
  return response(Readable.from([body]), 206, { etag, 'content-length': String(range.end - range.start + 1),
    'content-range': `bytes ${range.start}-${range.end}/${video.total}` });
}

function full(stream) {
  return response(stream, 200, { etag: newTag, 'content-length': String(video.total) });
}

async function setup(t, afterChange) {
  const directory = await mkdtemp(join(tmpdir(), 'yuqu-window-recovery-'));
  const controller = new AbortController();
  let changed = false;
  const diagnostics = [];
  const source = createReviewVideoSource({ durationMs: 70000 }, directory, controller.signal, {
    resolveVideo: async () => url,
    transport: async (address, signal, options) => {
      assert.equal(address, url);
      assert.equal(options.site, 'bilibili');
      if (options.bilibiliReviewRanges) return response(Readable.from([]), 416, { etag: oldTag });
      return changed ? afterChange(options.range, signal) : partial(options.range, oldTag);
    },
    onUnavailable: reason => diagnostics.push(reason)
  });
  t.after(async () => {
    controller.abort();
    try { await source.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  return { source, directory, controller, diagnostics, changeVersion() { changed = true; } };
}

test('a new complete response authenticates earlier evidence past the requested window, then releases a clip before its tail', async t => {
  const opened = Promise.withResolvers();
  const body = new PassThrough();
  let completeRequests = 0;
  const run = await setup(t, (range, signal) => {
    if (range) return partial(range, newTag);
    completeRequests++;
    opened.resolve();
    return full(addAbortSignal(signal, body));
  });
  const first = await run.source.getVideo([1100, 51100]); // Witnesses at fragments 0/1 and 10/11.
  assert.deepEqual(await readFile(first.frames[0].path), clip(0, 1));
  assert.deepEqual(await readFile(first.frames[1].path), clip(10, 11));
  run.changeVersion();
  // The complete response must recheck the later witness, even though the
  // requested fragments (8 and 9) are already present below that offset.
  assert.ok(boundaries[8] > 4 * 1024 * 1024);
  let published = false;
  const guard = setTimeout(() => run.controller.abort(new Error('waited for withheld tail')), 5000);
  try {
    const pending = run.source.getVideo([41100]).then(result => { published = true; return result; });
    await Promise.race([opened.promise, pending.then(() => { throw new Error('a new complete response was never requested'); })]);
    body.write(video.bytes.subarray(0, boundaries[10]));
    for (;;) {
      const file = (await readdir(run.directory)).find(name => name.includes('-stream-'));
      if (file && (await stat(join(run.directory, file))).size >= boundaries[10]) break;
      await wait(5, undefined, { signal: run.controller.signal });
    }
    assert.equal(published, false);
    body.write(video.bytes.subarray(boundaries[10], boundaries[12]));
    const result = await pending;
    assert.deepEqual(await readFile(result.frames[0].path), clip(8, 9));
    assert.equal(body.readableEnded, false);
    assert.equal(completeRequests, 1);
    body.end(video.bytes.subarray(boundaries[12]));
    assert.deepEqual(await readFile(await run.source.getVideo(null)), video.bytes);
  } finally { clearTimeout(guard); }
});

test('keeps progressive writes in sequence while recovered windows read earlier positions', async t => {
  const movie = createReviewMp4({ count: 40, sampleBytes: 2048 });
  const tailStart = movie.prefix.length + movie.media.slice(0, 35).reduce((n, part) => n + part.length, 0);
  const expected = i => Buffer.concat([movie.init, movie.media[i], movie.media[i + 1]]);
  const directory = await mkdtemp(join(tmpdir(), 'yuqu-progressive-offset-'));
  const controller = new AbortController();
  const opened = Promise.withResolvers();
  const tail = Promise.withResolvers();
  const body = Readable.from((async function* () {
    for (let pos = 0; pos < tailStart; pos += 512) {
      await nextTick();
      yield movie.bytes.subarray(pos, Math.min(pos + 512, tailStart));
    }
    await tail.promise;
    yield movie.bytes.subarray(tailStart);
  })(), { objectMode: false, highWaterMark: 1 });
  let changed = false, fullResponses = 0, extraRequests = 0;
  const source = createReviewVideoSource({ durationMs: 200000 }, directory, controller.signal, {
    resolveVideo: async () => url,
    transport: async (_address, signal, { range, bilibiliReviewRanges }) => {
      if (fullResponses) { extraRequests++; throw new Error('unexpected second download'); }
      if (bilibiliReviewRanges) return response(Readable.from([]), 416, { etag: oldTag });
      if (changed && !range?.start) {
        fullResponses++;
        opened.resolve();
        return response(addAbortSignal(signal, body), 200, { etag: newTag, 'content-length': String(movie.total) });
      }
      const end = Math.min(range.end, movie.total - 1);
      return response(Readable.from([movie.bytes.subarray(range.start, end + 1)]), 206, {
        etag: changed ? newTag : oldTag, 'content-length': String(end - range.start + 1),
        'content-range': `bytes ${range.start}-${end}/${movie.total}`
      });
    }
  });
  t.after(async () => {
    controller.abort();
    tail.resolve();
    body.destroy();
    try { await source.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const guard = setTimeout(() => {
    controller.abort(new Error('timed out waiting for progressive video'));
    tail.resolve();
  }, 5000);
  try {
    // Record 32 witnesses while all ranges still have the original validator.
    const witnessTimes = Array.from({ length: 16 }, (_, i) => i * 10000 + 1100);
    const before = await source.getVideo(witnessTimes);
    assert.deepEqual(await readFile(before.frames[0].path), Buffer.concat([movie.init, ...movie.media.slice(0, 32)]));
    changed = true;
    const middle = source.getVideo([161100]);
    await Promise.race([opened.promise, middle.then(() => { throw new Error('expected the replacement stream to open'); })]);
    // Each original witness must be read from disk while the following
    // 512-byte packets continue arriving. Withhold the tail until publication.
    const recovered = await middle;
    assert.ok(recovered?.frames, 'the replacement must preserve all earlier witnesses');
    assert.deepEqual(await readFile(recovered.frames[0].path), expected(32));
    assert.equal(body.readableEnded, false);
    tail.resolve();
    const late = await source.getVideo([191100]);
    assert.ok(late?.frames, 'the last window must use the same progressive response');
    assert.deepEqual(await readFile(late.frames[0].path), expected(38));
    assert.deepEqual(await readFile(await source.getVideo(null)), movie.bytes);
    assert.equal(fullResponses, 1);
    assert.equal(extraRequests, 0);
  } finally { clearTimeout(guard); }
});

test('EOF after a complete target and all witnesses allows that recovered window to be used', async t => {
  let fullRequests = 0;
  const run = await setup(t, range => {
    if (range) return partial(range, newTag);
    fullRequests++;
    return full(Readable.from([video.bytes.subarray(0, boundaries[10])]));
  });
  assert.equal((await run.source.getVideo([1100])).frames.length, 1);
  run.changeVersion();
  const target = await run.source.getVideo([41100]);
  assert.deepEqual(await readFile(target.frames[0].path), clip(8, 9));
  assert.equal(fullRequests, 1);
  assert.deepEqual(run.diagnostics, []);
});

test('equal-sized complete responses changing an init, index, or previously decoded fragment cannot replace the prior evidence', async t => {
  const changes = [
    ['initialization bytes', 8], ['index entry outside the new window', video.prefix.length - 1],
    ['early witness media', boundaries[1] - 1], ['later witness media', boundaries[12] - 1],
  ];
  for (const [label, byte] of changes) {
    await t.test(label, async t => {
      const revised = Buffer.from(video.bytes);
      revised[byte] ^= 1;
      const run = await setup(t, range => range ? partial(range, newTag) : full(Readable.from([revised])));
      const before = await run.source.getVideo([1100, 51100]);
      assert.equal(before.frames.length, 2);
      run.changeVersion();
      assert.equal(await run.source.getVideo([41100]), null);
      assert.equal(await run.source.getVideo(null), null);
      assert.deepEqual(run.diagnostics, ['video_version_changed']);
    });
  }
});

test('a transiently short recovery prefix is discarded and retried from byte zero', async t => {
  for (const [label, atMs, firstFragment] of [['bounded 206 prefix', 21100, 4], ['large-offset 200 stream', 41100, 8]]) {
    await t.test(label, async t => {
      const recovery = [];
      const run = await setup(t, range => {
        if (range?.start > 0) return partial(range, newTag);
        recovery.push(range ? [range.start, range.end] : null);
        const validBytes = range ? range.end + 1 : video.total;
        // The first response advertises its original size but reaches EOF
        // after 64 KiB. Leave the header intact so the short body is the only failure.
        const bytes = video.bytes.subarray(0, recovery.length === 1 ? 65536 : validBytes);
        return range ? partial(range, newTag, bytes) : full(Readable.from([bytes]));
      });
      assert.equal((await run.source.getVideo([1100])).frames.length, 1);
      run.changeVersion();
      const result = await run.source.getVideo([atMs]);
      assert.deepEqual(await readFile(result.frames[0].path), clip(firstFragment, firstFragment + 1));
      const expected = boundaries[firstFragment + 2] <= 4 * 1024 * 1024 ? [0, boundaries[firstFragment + 2] - 1] : null;
      assert.deepEqual(recovery, [expected, expected]);
      assert.deepEqual(run.diagnostics, []);
    });
  }
});
