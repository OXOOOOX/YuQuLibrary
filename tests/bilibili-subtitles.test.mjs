import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createBilibiliProvider } from '../packages/domain/src/bilibili.ts';
import { readBilibiliSubtitles } from '../packages/domain/src/bilibili-subtitles.ts';
import { sentencePage } from '../packages/domain/src/transcript-sentences.ts';

const part = { bvid: 'BV1bK411W797', cid: 42, page: 2, durationMs: 9000 };
const url = '//i0.hdslb.com/bfs/subtitle/sample.json';
const track = { lan: 'zh-Hans', lan_doc: '中文（简体）', subtitle_url: url };
const ai = { lan: 'ai-zh', type: 1, ai_type: 0, subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/test' };
const data = { bvid: part.bvid, cid: part.cid, page_no: 2 };
const body = [{ from: 0.1, to: 4, content: '这里是测试的第一句话。' }, { from: 4.2, to: 8.95, content: '这里是  第二句。' }];
function reply(value, statusCode = 200, headers = {}) {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(value))]), { statusCode, headers });
}
function client(tracks = [track], fields = {}, asset = () => reply({ body }), episode = part) {
  const requests = [];
  const run = (signal = AbortSignal.timeout(2000)) => readBilibiliSubtitles(episode, signal, async (address, _, options) => {
    assert.equal(options.redirect, 'manual');
    const endpoint = new URL(address);
    requests.push(endpoint);
    if (endpoint.host !== 'api.bilibili.com') return asset(endpoint);
    assert.equal(endpoint.searchParams.get('cid'), String(part.cid));
    return reply({ code: 0, data: { ...data, subtitle: { subtitles: tracks }, ...fields } });
  });
  return { requests, run };
}

test('original platform captions take priority, preserve real timings and carry an honest source', async () => {
  const c = client([ai, track]);
  assert.deepEqual(await c.run(), { source: 'bilibili-subtitle', language: 'zh-Hans', segments: [
    { startMs: 100, endMs: 4000, text: body[0].content }, { startMs: 4200, endMs: 8950, text: '这里是 第二句。' }
  ] });
  assert.equal(c.requests.length, 2);
  assert.equal(c.requests[1].href, 'https:' + url);
  assert.equal((await client([ai]).run()).source, 'bilibili-ai-subtitle');
  assert.equal((await client([{ ...ai, ai_type: 1 }], { asr_language: 'zh-Hans' }).run()).source, 'bilibili-ai-subtitle');
  assert.equal((await client([{ ...ai, ai_type: 1, is_original: true }]).run()).source, 'bilibili-ai-subtitle');
});

test('anonymous login gate, mismatched part/language, translations and missing captions fall back to ASR', async () => {
  for (const c of [client([]), client([track], { cid: 99 }), client([track], { bvid: '' }), client([track], { page_no: 1 }),
    client([track], { need_login_subtitle: true }), client([track], { asr_language: 'ja' }), client([{ ...track, lan: 'en' }], { asr_language: 'zh-Hans' }),
    client([{ ...track, lan_doc: '中文（翻译）' }]), client([{ ...ai, ai_type: 1 }]), client([{ ...track, type: 19 }])]) {
    assert.equal(await c.run(), null);
    assert.equal(c.requests.length, 1);
  }
});

test('uses matching non-Chinese source captions and declines an ambiguous multilingual listing', async () => {
  const english = { ...track, lan: 'en-US', lan_doc: 'English', subtitle_url: '//i0.hdslb.com/bfs/subtitle/english.json' };
  const englishBody = [{ from: 0, to: 4, content: 'Our first sentence.' }, { from: 4, to: 9, content: 'Our second sentence.' }];
  const original = client([track, english], { asr_language: 'en' }, () => reply({ body: englishBody }));
  assert.equal((await original.run()).language, 'en-US');
  assert.equal(original.requests.at(-1).pathname, '/bfs/subtitle/english.json');
  assert.equal(await client([track, english]).run(), null);
  assert.equal((await client([track, { ...english, source_lan: 'en' }], {}, () => reply({ body: englishBody })).run()).language, 'en-US');
  assert.equal(await client([{ ...track, source_lan: 'en' }]).run(), null);
});

test('bad subtitle host or redirect never gets contacted, useful lower-priority track can still win', async () => {
  const c = client([{ ...track, subtitle_url: 'https://i0.hdslb.com.example.org/bfs/subtitle/abc' }, track, ai], {}, endpoint =>
    endpoint.host === 'i0.hdslb.com' ? reply({}, 302, { location: 'https://example.org/private' }) : reply({ body }));
  assert.equal((await c.run()).source, 'bilibili-ai-subtitle');
  assert.deepEqual(c.requests.map(e => e.host), ['api.bilibili.com', 'i0.hdslb.com', 'aisubtitle.hdslb.com']);
});

test('sparse, malformed, excessive and mistimed tracks never masquerade as a complete transcript', async () => {
  for (const rows of [[], [body[0]], [{ ...body[0], from: -1 }], [{ ...body[0], to: 10 }], [{ ...body[0], from: 4, to: 3 }],
    [body[1], body[0]], [{ ...body[0], content: '\u0000甲' }, body[1]]]) {
    assert.equal(await client([track], {}, () => reply({ body: rows })).run(), null);
  }
  assert.equal(await client([track], {}, () => reply({ body }, 200, { 'content-length': '9999999' })).run(), null);
  assert.equal(await client([track], {}, () => { throw Error('network outage'); }).run(), null);
  await assert.rejects(client().run(AbortSignal.abort(Error('lease lost'))), /lease lost/);
});

test('subtitle density and encoded text budget keep a five-chunk page readable on Harmony', async () => {
  for (const [count, content] of [[101, '原文'], [6, '字'.repeat(2000)], [9, '\\'.repeat(1999) + '字']]) {
    const body = Array.from({ length: count }, (_, n) => ({ from: 9 * n / count, to: 9 * (n + 1) / count, content }));
    assert.equal(await client([track], {}, () => reply({ body })).run(), null);
  }
  const episode = { ...part, durationMs: 150000 };
  const body = Array.from({ length: 500 }, (_, n) => ({ from: n * 0.3, to: (n + 1) * 0.3, content: '字'.repeat(108) }));
  const result = await client([track], {}, () => reply({ body }), episode).run();
  assert.equal(result.segments.length, 500);
  const chunks = Array.from({ length: 5 }, (_, n) => ({ chunk_index: n, segments: result.segments.slice(n * 100, (n + 1) * 100) }));
  const page = sentencePage('00000000-0000-0000-0000-000000000000', chunks, -1);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 256 * 1024 - 1024);
});

test('review video uses the public full-length stream for the exact imported media identity', async () => {
  const media = { ...part, durationMs: 9000 };
  const view = { code: 0, data: { bvid: part.bvid, title: '测试', state: 0, is_upower_exclusive: false,
    rights: { pay: 0, ugc_pay: 0, ugc_pay_preview: 0, arc_pay: 0, movie: 0 }, pages: [{ page: 2, cid: 42, duration: 9 }] } };
  const video = { mimeType: 'video/mp4', codecs: 'avc1.4d', bandwidth: 120000, height: 480, baseUrl: 'https://cdn.bilivideo.com/video.m4s' };
  const playback = { code: 0, data: { timelength: 9020, dash: { video: [video] } } };
  const provider = createBilibiliProvider({ openTransport: async url => reply(url.includes('/view?') ? view : playback) });
  assert.equal(await provider.resolveBilibiliVideo(media, AbortSignal.timeout(2000)), video.baseUrl);
  await assert.rejects(provider.resolveBilibiliVideo({ ...media, cid: 81 }, AbortSignal.timeout(2000)), { code: 'BILIBILI_PAGE_CHANGED' });
  await assert.rejects(provider.resolveBilibiliVideo({ ...media, durationMs: 64000 }, AbortSignal.timeout(2000)), { code: 'BILIBILI_DURATION_MISMATCH' });
  playback.data.need_login = true;
  await assert.rejects(provider.resolveBilibiliVideo(media, AbortSignal.timeout(2000)), { code: 'BILIBILI_SOURCE_RESTRICTED' });
  playback.data.need_login = false;
  video.baseUrl = 'https://unverified.example.org/video.m4s';
  await assert.rejects(provider.resolveBilibiliVideo(media, AbortSignal.timeout(2000)), { code: 'BILIBILI_VIDEO_UNAVAILABLE' });
  video.baseUrl = 'https://cdn.bilivideo.com/video.m4s';
  video.bandwidth = 200_000_000;
  await assert.rejects(provider.resolveBilibiliVideo(media, AbortSignal.timeout(2000)), { code: 'BILIBILI_VIDEO_TOO_LARGE' });
  view.data.rights.ugc_pay = 1;
  await assert.rejects(provider.resolveBilibiliVideo(media, AbortSignal.timeout(2000)), { code: 'BILIBILI_SOURCE_RESTRICTED' });
});
