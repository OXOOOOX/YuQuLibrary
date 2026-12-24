import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fetchReviewVideo } from '../workers/transcription/bilibili-review-video.mjs';
import { openRemote } from '../packages/domain/src/remote.ts';

const url = 'https://test.bilivideo.com/sample.m4s';
const body = Buffer.alloc(1200 * 1024, 0x51);
const etag = '"part-one"';
const headers = { 'content-length': String(body.length), 'accept-ranges': 'bytes', etag };
function stream(data, headers, statusCode = 200) {
  return Object.assign(Readable.from([data]), { headers, sourceUrl: url, statusCode });
}
test('a nested player timeout retries before the first disputed sentence is published', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'yuqu-video-timeout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let calls = 0;
  const path = await fetchReviewVideo({}, dir, AbortSignal.timeout(5000), {
    resolveVideo: async () => { if (++calls === 1) throw new DOMException('local timeout', 'TimeoutError'); return url; },
    transport: async () => stream(body, headers)
  });
  assert.equal(calls, 2);
  assert.deepEqual(await readFile(path), body);
});
async function run(t, transport) {
  const dir = await mkdtemp(join(tmpdir(), 'yuqu-video-ranges-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const diagnostics = [];
  const path = await fetchReviewVideo({}, dir, AbortSignal.timeout(2000), {
    resolveVideo: async () => url, transport, onUnavailable: (...args) => diagnostics.push(args)
  });
  return { path, dir, diagnostics };
}
test('truncated public video resumes with bounded, verified chunks and discards an interrupted range before retry', async t => {
  const ranges = [];
  const { path } = await run(t, async (address, signal, opts) => {
    assert.equal(address, url); assert.equal(opts.site, 'bilibili');
    if (!opts.range) return stream(body.subarray(0, 100), headers);
    const { start, end } = opts.range;
    ranges.push([start, end]);
    assert.equal(opts.range.etag, etag);
    const h = { etag, 'content-length': String(end - start + 1), 'content-range': `bytes ${start}-${end}/${body.length}` };
    return stream(body.subarray(start, ranges.length === 1 ? start + 15 : end + 1), h, 206);
  });
  assert.deepEqual(ranges, [[100, 100 + 1024 * 1024 - 1], [100, 100 + 1024 * 1024 - 1], [100 + 1024 * 1024, body.length - 1]]);
  assert.deepEqual(await readFile(path), body);
});
test('optional review video reports fixed reasons and classifies transient failures', async t => {
  for (const [code, message, expected] of [
    ['ECONNRESET', 'secret address', ['video_connection_interrupted', true]],
    ['REMOTE_HTTP_STATUS', '来源返回 HTTP 503，私有地址。', ['video_http_error', true]],
    ['REMOTE_HTTP_STATUS', '来源返回 HTTP 403，私有地址。', ['video_http_error', false]],
    ['BILIBILI_VIDEO_TOO_LARGE', 'oversize', ['video_too_large', false]]
  ]) {
    const failed = await run(t, async () => { throw Object.assign(new Error(message), { code }); });
    assert.deepEqual(failed.diagnostics, [expected]);
  }
});
test('an If-Range full replacement starts again at byte zero; changed range/total or weak partial never mix', async t => {
  const next = Buffer.alloc(body.length, 0x52);
  const { path } = await run(t, async (_u, _s, opts) =>
    opts.range ? stream(next, { ...headers, etag: '"different"' }) : stream(body.subarray(0, 110), headers));
  assert.deepEqual(await readFile(path), next);
  for (const override of [{ etag: 'W/"part-one"' }, { 'content-range': 'bytes 120-999/1000' }, { 'content-length': '3' }]) {
    const failed = await run(t, async (_u, _s, opts) => opts.range ?
      stream(body, { ...headers, ...override }, 206) : stream(body.subarray(0, 110), headers));
    assert.equal(failed.path, null); assert.deepEqual(await readdir(failed.dir), []);
  }
  let calls = 0;
  const weak = await run(t, async (_u, _s, opts) => {
    assert.equal(opts.range, undefined);
    return ++calls === 1 ? stream(body.subarray(0, 110), { ...headers, etag: 'W/"weak"' }) : stream(next, headers);
  });
  assert.deepEqual(await readFile(weak.path), next);
});
test('invalid bounded HTTP ranges are rejected before any connection', async () => {
  for (const end of [5, 7.25, Number.MAX_SAFE_INTEGER, 104857600]) {
    await assert.rejects(openRemote(url, AbortSignal.timeout(100), { site: 'bilibili', range: { start: 7, end, etag } }), { code: 'IMPORT_SOURCE_INVALID' });
  }
  for (const options of [{ range: { start: 0, end: 10 } }, { site: 'bilibili', range: { start: 1 } },
    { site: 'bilibili', range: { start: 0, end: 4 * 1024 * 1024 } }]) {
    await assert.rejects(openRemote(url, AbortSignal.timeout(100), options), { code: 'IMPORT_SOURCE_INVALID' });
  }
});
