import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addAbortSignal, PassThrough, Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { createReviewVideoSource } from '../workers/transcription/review-video-windows.mjs';
import { createReviewMp4 } from './fixtures/review-mp4.mjs';

const url = 'https://test.bilivideo.com/background.m4s';
const tag = '"original"';
const video = createReviewMp4({ count: 36, sampleBytes: 1536 });
const durationMs = video.media.length * 5000;
const offset = i => video.prefix.length + video.media.slice(0, i).reduce((n, part) => n + part.length, 0);
const clip = i => Buffer.concat([video.init, video.media[i], video.media[i + 1]]);

function full(stream, etag = tag) {
  return Object.assign(stream, { sourceUrl: url, statusCode: 200, headers: { etag, 'content-length': String(video.total) } });
}

async function setup(t, serveFull, serveRange) {
  const directory = await mkdtemp(join(tmpdir(), 'yuqu-review-background-'));
  const controller = new AbortController(), requests = [], diagnostics = [];
  const started = Promise.withResolvers(), complete = Promise.withResolvers(), stopped = Promise.withResolvers();
  let fullCount = 0, clock = 1000;
  const source = createReviewVideoSource({ durationMs }, directory, controller.signal, {
    resolveVideo: async () => url,
    now: () => clock,
    policy: { observeRange() {}, afterPublish() { return { background: true, estimatedComputeMs: 100_000, estimatedSparseWaitMs: 10_000 }; } },
    transport: async (address, signal, options) => {
      assert.equal(address, url);
      assert.equal(options.site, 'bilibili');
      if (!options.range) {
        assert.equal(options.bilibiliReviewRanges, undefined);
        requests.push('full');
        const response = serveFull(++fullCount, signal);
        started.resolve();
        return response;
      }
      const { start, end } = options.range;
      requests.push([start, end]);
      const override = serveRange?.(start, end, signal);
      if (override) return override;
      return Object.assign(Readable.from([video.bytes.subarray(start, end + 1)]), { sourceUrl: url, statusCode: 206,
        headers: { etag: tag, 'content-range': `bytes ${start}-${end}/${video.total}`, 'content-length': String(end - start + 1) } });
    },
    onStrategy(event) {
      if (event.action === 'complete') complete.resolve(event);
      if (event.action === 'stop') stopped.resolve(event);
    },
    onUnavailable(...args) { diagnostics.push(args); }
  });
  // An attempted wait for missing bytes must fail the test even if the CDN never sends more.
  const guard = setTimeout(() => controller.abort(new Error('test blocked on an unfinished background transfer')), 4000);
  t.after(async () => {
    clearTimeout(guard);
    controller.abort();
    try { await source.close(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  return { source, requests, diagnostics, directory, signal: controller.signal, started: started.promise, complete: complete.promise, stopped: stopped.promise,
    publish(index) { source.afterPublish({ startMs: index * 30_000, endMs: (index + 1) * 30_000 }); },
    advance(ms) { clock += ms; } };
}

async function waitForWritten(run, size) {
  for (;;) {
    const name = (await readdir(run.directory)).find(f => f.endsWith('-background.mp4'));
    if (name && (await stat(join(run.directory, name))).size >= size) return;
    await wait(2, undefined, { signal: run.signal });
  }
}

async function expectClip(source, i) {
  const result = await source.getVideo([i * 5000 + 1100]);
  assert.ok(Array.isArray(result?.frames), 'expected a standalone clip');
  assert.deepEqual(await readFile(result.frames[0].path), clip(i));
}

test('publish starts one background GET; a missing window is fetched immediately and a completed whole file is reused', async t => {
  const body = new PassThrough();
  const run = await setup(t, (_, signal) => full(addAbortSignal(signal, body)));
  await expectClip(run.source, 2);
  assert.deepEqual(run.requests, [[0, 65535], [offset(2), offset(4) - 1]]);
  run.publish(0);
  await run.started;
  await expectClip(run.source, 7); // No data has arrived from the background transfer.
  run.publish(1);
  assert.deepEqual(run.requests.slice(2), ['full', [offset(7), offset(9) - 1]]);
  body.end(video.bytes);
  await run.complete;
  const ready = await run.source.getVideo([71_100]);
  assert.deepEqual(await readFile(ready), video.bytes);
  run.publish(2);
  assert.equal(await run.source.getVideo(null), ready);
  assert.equal(run.requests.length, 4);
});

test('a published chunk without any video cannot start a speculative GET', async t => {
  const run = await setup(t, () => full(Readable.from([video.bytes])));
  run.publish(0);
  assert.deepEqual(run.requests, []);
  await expectClip(run.source, 7);
  assert.equal(run.requests.includes('full'), false);
  run.publish(1);
  await run.complete;
  assert.equal(run.requests.filter(request => request === 'full').length, 1);
});

test('verified bytes already present in a growing file can serve a window, but a changed history cannot', async t => {
  for (const changed of [false, true]) {
    await t.test(changed ? 'changed historical media' : 'matching history', async t => {
      const body = new PassThrough();
      const run = await setup(t, (_, signal) => full(addAbortSignal(signal, body)));
      await expectClip(run.source, 2);
      run.publish(0);
      await run.started;
      const bytes = Buffer.from(video.bytes.subarray(0, offset(10)));
      if (changed) bytes[offset(3) - 1] ^= 1;
      body.write(bytes);
      await waitForWritten(run, bytes.length);
      await expectClip(run.source, 7);
      if (changed) {
        assert.deepEqual(run.requests.at(-1), [offset(7), offset(9) - 1]);
        assert.equal((await run.stopped).reason, 'inconsistent_or_unreadable');
      } else {
        assert.equal(run.requests.length, 3);
        assert.equal(body.readableEnded, false);
      }
    });
  }
});

test('a foreground range returning a full 200 stops the background GET before consuming the replacement', async t => {
  const body = new PassThrough();
  let replaced = false;
  const run = await setup(t, (_, signal) => full(addAbortSignal(signal, body)), start => {
    if (start !== offset(7)) return;
    return full(Readable.from((async function* () {
      replaced = body.destroyed;
      yield video.bytes;
    })()));
  });
  await expectClip(run.source, 2);
  run.publish(0);
  await run.started;
  await expectClip(run.source, 7);
  assert.equal(replaced, true);
  assert.equal((await run.stopped).reason, 'range_returned_full_video');
  assert.deepEqual(await readFile(await run.source.getVideo(null)), video.bytes);
  assert.equal(run.requests.length, 4);
});

test('an intervening foreground fetch is a new witness before further borrowing from the same growing file', async t => {
  const body = new PassThrough();
  const run = await setup(t, (_, signal) => full(addAbortSignal(signal, body)));
  await expectClip(run.source, 2);
  run.publish(0);
  await run.started;
  body.write(video.bytes.subarray(0, offset(10)));
  await waitForWritten(run, offset(10));
  await expectClip(run.source, 7); // Authenticated directly against the original witnesses.
  assert.equal(run.requests.length, 3);
  await expectClip(run.source, 14); // The background file has not reached this point.
  assert.deepEqual(run.requests.at(-1), [offset(14), offset(16) - 1]);
  const next = Buffer.from(video.bytes.subarray(offset(10), offset(21)));
  next[offset(15) - 1 - offset(10)] ^= 1;
  body.write(next);
  await waitForWritten(run, offset(21));
  await expectClip(run.source, 18);
  assert.deepEqual(run.requests.at(-1), [offset(18), offset(20) - 1]);
  assert.equal((await run.stopped).reason, 'inconsistent_or_unreadable');
});

test('a full response must authenticate every previous window, including a window published during the download', async t => {
  for (const etag of [tag, '"new-edge"']) {
    await t.test(etag, async t => {
      const changed = Buffer.from(video.bytes);
      changed[offset(8) - 1] ^= 1; // This fragment is first requested while the background GET is pending.
      const body = new PassThrough();
      const run = await setup(t, (_, signal) => full(addAbortSignal(signal, body), etag));
      await expectClip(run.source, 2);
      run.publish(0);
      await run.started;
      await expectClip(run.source, 7);
      body.end(changed);
      await run.complete;
      await expectClip(run.source, 14);
      assert.deepEqual(run.requests.at(-1), [offset(14), offset(16) - 1]);
    });
  }
});

test('a changed strong tag may be adopted when history matches, but a weak tag cannot supply the file', async t => {
  for (const [etag, matches] of [['"new-edge"', true], ['W/"original"', false]]) {
    await t.test(etag, async t => {
      const run = await setup(t, () => full(Readable.from([video.bytes]), etag));
      await expectClip(run.source, 2);
      run.publish(0);
      if (matches) {
        await run.complete;
        assert.deepEqual(await readFile(await run.source.getVideo([41_100])), video.bytes);
      } else {
        await run.stopped;
        await expectClip(run.source, 8);
      }
    });
  }
});

test('a failed or cancelled speculative transfer leaves both normal full-file attempts available', async t => {
  for (const reason of ['short response', 'stalled response']) {
    await t.test(reason, async t => {
      let wallTime = Date.now();
      t.mock.method(Date, 'now', () => wallTime);
      const body = new PassThrough();
      const run = await setup(t, (attempt, signal) => {
        if (attempt === 1) return full(addAbortSignal(signal, body));
        if (attempt === 2) return full(Readable.from((async function* () { throw new Error('failed body'); })()));
        return full(Readable.from([video.bytes]));
      });
      await expectClip(run.source, 2);
      run.publish(0);
      await run.started;
      if (reason === 'short response') body.end(video.prefix);
      else { run.advance(16_000); run.publish(1); }
      const stop = await run.stopped;
      if (reason === 'stalled response') assert.equal(stop.reason, 'behind_playback');
      assert.deepEqual(run.diagnostics, []);
      await expectClip(run.source, 14);
      assert.equal(await run.source.getVideo(null), null);
      assert.deepEqual(run.diagnostics, [['video_unavailable', true, 1]]);
      wallTime += 31_000;
      assert.deepEqual(await readFile(await run.source.getVideo(null)), video.bytes);
      assert.equal(run.requests.filter(r => r === 'full').length, 3);
    });
  }
});
