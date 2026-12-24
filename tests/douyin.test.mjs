import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { normalizeImportUrl } from '../packages/domain/src/library.ts';
import { parseDouyinUrl, resolveDouyinSource, resolveDouyinAudio } from '../packages/domain/src/douyin.ts';

const short = 'https://v.douyin.com/N9lfK5XyYXs/';
const itemId = '7718628635150997658';
const canonical = `https://www.douyin.com/video/${itemId}`;
const share = `https://www.iesdouyin.com/share/video/${itemId}/?region=CN&share_sign=private`;
const signal = () => new AbortController().signal;
const track = (bitrate, main_url, backup_url) => ({ audio_meta: { bitrate, media_type: 'audio', format: 'dash',
  size: 4782404, url_list: { main_url, backup_url } } });
const audio = 'https://v11-weba.douyinvod.com/audio?temporary=1';
const backup = 'https://v26-web.douyinvod.com/audio?temporary=2';
const item = () => ({ aweme_id: itemId, aweme_type: 0, pc_need_login: false, item_title: '作品标题', desc: '作品标题 #话题',
  author: { nickname: '作者' }, status: { is_delete: false, is_prohibited: false, private_status: 0, allow_share: true },
  music: { play_url: { url_list: [audio] } }, duration: 609934, video: { duration: 609934,
    bit_rate_audio: [track(32000, backup), track(62731, audio, backup), track(240000, 'https://evil.example/file')] } });
const response = body => Object.assign(Readable.from([JSON.stringify(body)]), { headers: {} });
const resolve = detail => resolveDouyinAudio(canonical, signal(), undefined, async (id, action) => {
  assert.equal(id, itemId);
  return response(action === 'permission' ? { auth_result: true } : { status_code: 0, aweme_detail: detail });
});

test('Douyin paste keeps the exact 19-digit identity, strips tracking and rejects ambiguous text', async () => {
  const text = String.raw`4.69 复制打开抖音，看看【张小笑的作品】如何生产不反抗的人 # 李沧东 # 可能的爱 # ... https\://v.douyin.com/N9lfK5XyYXs/ :8pm 04/29 c@N.wF SYm:/`;
  for (const value of [text, text.replace('\\:', ':'), `分享\n${short}。`]) assert.equal(normalizeImportUrl(value), short);
  assert.throws(() => normalizeImportUrl(`${text} https://b23.tv/demo`), /一次粘贴一个链接/);
  assert.throws(() => normalizeImportUrl('分享 https://v.douyin.com.example/a'));
  for (const url of [canonical, `${canonical}/?from=copy`, share, `https://m.douyin.com/share/video/${itemId}`]) {
    assert.deepEqual(parseDouyinUrl(url), { url: canonical, itemId });
  }
  const calls = [];
  const source = await resolveDouyinSource(short, signal(), async (url, bounded, options) => {
    assert.deepEqual(options, { redirect: 'manual' });
    assert.equal(bounded.aborted, false);
    calls.push(url);
    return { statusCode: 302, headers: { location: calls.length === 1 ? '/second/' : share }, destroy() {} };
  });
  assert.deepEqual(calls, [short, 'https://v.douyin.com/second/']);
  assert.deepEqual(source, { url: canonical, itemId });
});

test('Douyin never connects past an unsafe, unsupported or looping short-link redirect', async () => {
  for (const location of [short, 'http://v.douyin.com/link', 'https://v.douyin.com/one/two', 'https://127.0.0.1/a',
    'https://bad@v.douyin.com/a', 'https://v.douyin.com:8080/a', `https://douyin.com.example/video/${itemId}`,
    `https://live.douyin.com/${itemId}`, `https://www.douyin.com/note/${itemId}`, 'https://www.douyin.com/video/123']) {
    let calls = 0, closed = 0;
    await assert.rejects(resolveDouyinSource(short, signal(), async () => {
      calls++; return { statusCode: 302, headers: { location }, destroy() { closed++; } };
    }));
    assert.equal(calls, 1); assert.equal(closed, 1);
  }
});

test('Douyin chooses the best bounded independent track with its own backup, never music or video', async () => {
  const result = await resolve(item());
  assert.equal(result.title, '作品标题'); assert.equal(result.author, '作者');
  assert.equal(result.audioUrl, audio); assert.equal(result.backupUrl, backup);
  assert.equal(result.byteSize, 4782404); assert.equal(result.durationMs, 609934);
  for (const tracks of [[], [track(100, 'http://v11.douyinvod.com/audio')], [track(100, 'https://v11.douyinvod.com.evil.test/a')],
    [{ audio_meta: { ...track(100, audio).audio_meta, size: 1073741825 } }], [{ audio_meta: { ...track(100, audio).audio_meta, media_type: 'video' } }]]) {
    const detail = item(); detail.video.bit_rate_audio = tracks;
    await assert.rejects(resolve(detail), { code: 'DOUYIN_AUDIO_UNAVAILABLE' });
  }
});

test('Douyin requires public playback permission, matching identity, full access and a consistent duration', async () => {
  const calls = [];
  await assert.rejects(resolveDouyinAudio(canonical, signal(), undefined, async (id, action) => {
    calls.push(action); return response({ auth_result: false });
  }), { code: 'DOUYIN_RESTRICTED' });
  assert.deepEqual(calls, ['permission']);
  for (const patch of [{ aweme_id: '7718628635150997659' }, { pc_need_login: true }, { aweme_type: 68 }, { is_preview: true },
    { series_paid_info: { item_price: 5 } }, { status: { ...item().status, private_status: 1 } }, { duration: 1000 }]) {
    await assert.rejects(resolve({ ...item(), ...patch }));
  }
  await assert.rejects(resolveDouyinAudio(canonical, signal(), undefined, async () => response('x'.repeat(2097152))), { code: 'DOUYIN_UNAVAILABLE' });
  const cancelled = AbortSignal.abort(new Error('stop'));
  await assert.rejects(resolveDouyinAudio(short, cancelled, async () => assert.fail('must not connect')), /stop/);
});
