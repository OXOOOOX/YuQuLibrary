import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { openDouyinPlayer, openRemote } from '../packages/domain/src/remote.ts';
import { previewImportSource } from '../packages/domain/src/library.ts';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createBilibiliProvider } from '../packages/domain/src/bilibili.ts';

function transport(t, plans) {
  const calls = [];
  t.mock.method(https, 'get', (url, options, receive) => {
    const request = new EventEmitter(), plan = plans[calls.length] ?? {};
    request.setTimeout = (_ms, callback) => { request.idle = callback; };
    request.destroy = error => { queueMicrotask(() => request.emit('error', error)); };
    const response = new PassThrough();
    Object.assign(response, { statusCode: plan.status ?? 200, headers: plan.headers ?? {} });
    const abort = () => request.destroy(Object.assign(new Error('Aborted'), { code: 'ABORT_ERR' }));
    options.signal.addEventListener('abort', abort, { once: true });
    response.on('close', () => options.signal.removeEventListener('abort', abort));
    calls.push({ url, options, request, response });
    if (!plan.hang) queueMicrotask(() => { receive(response); if (plan.body !== undefined) response.end(plan.body); });
    return request;
  });
  return calls;
}
const signal = () => new AbortController().signal;
const consume = async response => { const chunks = []; for await (const c of response) chunks.push(c); return Buffer.concat(chunks).toString(); };

test('resume request exposes only validated Range and strong If-Range headers', async t => {
  const calls = transport(t, [{ status: 206, headers: { 'content-range': 'bytes 10-12/13' }, body: 'end' }]);
  const result = await openRemote('https://8.8.8.8/audio.mp3', signal(), { range: { start: 10, etag: '"version-1"' } });
  assert.equal(await consume(result), 'end');
  assert.equal(calls[0].options.headers.Range, 'bytes=10-');
  assert.equal(calls[0].options.headers['If-Range'], '"version-1"');
  assert.equal(calls[0].options.headers.Authorization, undefined);
  assert.equal(result.sourceUrl, 'https://8.8.8.8/audio.mp3');
  for (const range of [{ start: -1, etag: '"v"' }, { start: 1, etag: 'W/"v"' }, { start: 1, etag: '"v"\r\nSecret: x' }]) {
    await assert.rejects(openRemote('https://8.8.8.8/a', signal(), { range }));
  }
  assert.equal(calls.length, 1);
});
test('every resume redirect rechecks URL before connecting to a private address', async t => {
  const calls = transport(t, [{ status: 302, headers: { location: 'http://127.0.0.1/private' } }]);
  await assert.rejects(openRemote('https://8.8.8.8/a', signal(), { range: { start: 10, etag: '"v"' } }), /内网/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].response.destroyed, true);
});

test('two fixed Bilibili review ranges use exact inclusive limits and revalidate redirected CDN destinations', async t => {
  const host = 'mirror.bilivideo.com', next = 'next.bilivideo.cn';
  const calls = transport(t, [
    { status: 302, headers: { location: `https://${next}/movie` } }, { status: 206, body: 'parts' },
    { status: 302, headers: { location: 'https://elsewhere.example/movie' } },
    { status: 302, headers: { location: `https://${next}/movie` } },
  ]);
  const answers = [['8.8.8.8'], ['1.1.1.1'], ['8.8.8.8'], ['8.8.8.8'], ['1.1.1.1', '10.2.3.4']];
  const lookups = [];
  t.mock.method(dns, 'lookup', async name => {
    lookups.push(name);
    return answers.shift().map(address => ({ address, family: 4 }));
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const url = `https://${host}/movie`;
  const bilibiliReviewRanges = { headerEnd: 65535, start: 65536, end: 65536 + 4 * 1024 * 1024 - 1 };
  const options = { site: 'bilibili', bilibiliReviewRanges };
  assert.equal(await consume(await openRemote(url, signal(), options)), 'parts');
  for (const { options: request } of calls) {
    assert.equal(request.headers.Range, 'bytes=0-65535,65536-4259839');
    assert.equal(request.headers.Referer, 'https://www.bilibili.com/');
    assert.equal(request.headers['If-Range'], undefined);
  }
  await assert.rejects(openRemote(url, signal(), options), { code: 'IMPORT_SOURCE_INVALID' });
  await assert.rejects(openRemote(url, signal(), options), { code: 'IMPORT_SOURCE_INVALID' });
  assert.deepEqual(lookups, [host, next, host, host, next]);
  for (const changes of [
    { site: undefined }, { range: { start: 0, end: 1 } }, { bilibiliReviewRanges: null },
    ...[{headerEnd:-1},{headerEnd:65536},{start:65535},{end:65535},{end:4259840},
      {start:100*1024*1024,end:100*1024*1024},{end:NaN},{start:'70000'},{end:69000.5}].map(fields =>
      ({ bilibiliReviewRanges: {...bilibiliReviewRanges, ...fields} })),
  ]) await assert.rejects(openRemote(url, signal(), {...options, ...changes}), { code: 'IMPORT_SOURCE_INVALID' });
  assert.equal(calls.length, 4);
});

test('Bilibili address hints only select current public answers for the same CDN hostname', async t => {
  const firstHost = 'first.bilivideo.com', nextHost = 'next.bilivideo.com';
  const firstUrl = `https://${firstHost}/video`, nextUrl = `https://${nextHost}/video`;
  const preferred = '8.8.8.8', alternate = '1.1.1.1';
  const bilibiliAddressHint = Object.freeze({ hostname: firstHost, address: preferred });
  const options = { site: 'bilibili', bilibiliAddressHint };
  const calls = transport(t, [
    { body: 'one' }, { body: 'two' }, { body: 'three' },
    { status: 302, headers: { location: nextUrl } }, { body: 'four' }, { body: 'feed' },
  ]);
  const answers = [
    [preferred, alternate], [alternate, preferred], [alternate], [preferred, '10.0.0.1'],
    [alternate, preferred], [alternate, preferred], [alternate, preferred],
  ];
  const lookups = [];
  t.mock.method(dns, 'lookup', async host => {
    lookups.push(host);
    return answers.shift().map(address => ({ address, family: 4 }));
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await consume(await openRemote(firstUrl, signal(), { site: 'bilibili' }));
  await consume(await openRemote(firstUrl, signal(), options)); // Same address, reordered answers.
  await consume(await openRemote(firstUrl, signal(), options)); // Preferred address dropped.
  await assert.rejects(openRemote(firstUrl, signal(), options), { code: 'IMPORT_SOURCE_INVALID' });
  assert.equal(calls.length, 3);
  await consume(await openRemote(firstUrl, signal(), options)); // Redirect to a different CDN hostname.
  await consume(await openRemote(firstUrl, signal(), { bilibiliAddressHint })); // Ordinary public download.
  assert.deepEqual(lookups, [firstHost, firstHost, firstHost, firstHost, firstHost, nextHost, firstHost]);
  const pinned = [];
  for (const { options } of calls) {
    options.lookup('ignored', {}, (_error, address, family) => {
      assert.equal(family, 4);
      pinned.push(address);
    });
  }
  assert.deepEqual(pinned, [preferred, preferred, alternate, preferred, alternate, alternate]);
  assert.equal(calls.at(-1).options.headers.Referer, undefined);
});

test('manual redirects expose headers without connecting to the target and retain public-address pinning', async t => {
  const calls = transport(t, [{ status: 302, headers: { location: 'http://127.0.0.1/private' } }]);
  const result = await openRemote('https://8.8.8.8/a', signal(), { redirect: 'manual' });
  assert.equal(result.statusCode, 302);
  assert.equal(result.headers.location, 'http://127.0.0.1/private');
  assert.equal(calls.length, 1);
  calls[0].options.lookup('ignored', {}, (_error, address, family) => {
    assert.equal(address, '8.8.8.8'); assert.equal(family, 4);
  });
  result.destroy();
  await assert.rejects(openRemote('https://127.0.0.1/a', signal(), { redirect: 'manual' }), /内网/);
  assert.equal(calls.length, 1);
});

test('manual short-link hops reject mixed public/private DNS and recheck each new connection', async t => {
  const calls=transport(t,[{status:302,headers:{location:'https://b23.tv/second'}}]);
  let resolutions=0;
  t.mock.method(dns,'lookup',async()=>++resolutions===1?[{address:'8.8.8.8',family:4}]:[
    {address:'8.8.8.8',family:4},{address:'10.0.0.1',family:4}]);
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  const provider=createBilibiliProvider();
  await assert.rejects(provider.resolveBilibiliSource('https://b23.tv/first',signal()),/网络地址/);
  assert.equal(resolutions,2); assert.equal(calls.length,1); assert.ok(calls[0].response.destroyed);
  await assert.rejects(openRemote('https://b23.tv/third',signal(),{redirect:'manual'}),/网络地址/);
  assert.equal(calls.length,1);
});
test('Douyin preview sends only the work ID to the player and never exposes signed track URLs', async t => {
  const itemId = '7718628635150997658';
  const detail = { aweme_id: itemId, aweme_type: 0, pc_need_login: false, item_title: '标题', author: { nickname: '作者' },
    status: { is_delete: false, is_prohibited: false, private_status: 0, allow_share: true },
    video: { duration: 609934, bit_rate_audio: [{ audio_meta: { format: 'dash', media_type: 'audio', bitrate: 64000,
      size: 4782404, url_list: { main_url: 'https://v11.douyinvod.com/track?secret=1' } } }] } };
  const calls = transport(t, [
    { status: 302, headers: { location: `https://www.iesdouyin.com/share/video/${itemId}/?token=private` } },
    { body: '{"auth_result":true}' }, { body: JSON.stringify({ status_code: 0, aweme_detail: detail }) },
    { status: 302, headers: { location: 'https://other.example/redirect' } },
    { status: 302, headers: { location: 'https://v11.douyinvod.com.example/redirect' } }
  ]);
  t.mock.method(https, 'request', (url, options, receive) => {
    const request = https.get(url, options, receive);
    request.end = body => { request.body = body; };
    return request;
  });
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.deepEqual(await previewImportSource('分享 https://v.douyin.com/abc/', signal()), {
    kind: 'douyin', title: '抖音 · 作者 · 10:10', episodes: [{ title: '标题', url: `https://www.douyin.com/video/${itemId}` }]
  });
  assert.equal(calls[1].url.href, 'https://open.douyin.com/api/douyin/v1/open/auth/embed_video/');
  assert.equal(calls[1].options.method, 'POST');
  assert.deepEqual(JSON.parse(calls[1].request.body), { item_id: itemId });
  assert.equal(calls[2].url.href, `https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=${itemId}&aid=6383`);
  assert.equal(calls[2].options.headers.Origin, 'https://open.douyin.com');
  await assert.rejects(openDouyinPlayer(itemId, 'detail', signal()));
  await assert.rejects(openRemote('https://v11.douyinvod.com/track', signal(), { site: 'douyin' }));
  assert.equal(calls.length, 5);
  for (const call of [calls[0], calls[4]]) assert.equal(call.options.headers.Referer, undefined);
  assert.ok(calls.every(call => call.response.destroyed && !call.options.headers.Cookie));
});

test('opt-in AliDNS pins the resolver and rejects mixed fake-IP answers on a Douyin CDN redirect', async t => {
  const original = process.env.YUQU_PUBLIC_DNS;
  process.env.YUQU_PUBLIC_DNS = 'alidns';
  t.after(() => { if (original === undefined) delete process.env.YUQU_PUBLIC_DNS; else process.env.YUQU_PUBLIC_DNS = original; });
  const dnsReply = (...answers) => ({ body: JSON.stringify({ Status: 0, Answer: answers.map(data => ({ type: 1, data })) }) });
  const calls = transport(t, [dnsReply('1.1.1.1'), { status: 302, headers: { location: 'https://v26.douyinvod.com/file' } },
    dnsReply('8.8.8.8', '198.18.0.1')]);
  await assert.rejects(openRemote('https://v11.douyinvod.com/file', signal(), { site: 'douyin' }), /网络地址/);
  assert.deepEqual(calls.map(call => call.url.hostname), ['dns.alidns.com', 'v11.douyinvod.com', 'dns.alidns.com']);
  const pinned = [];
  for (const call of calls) call.options.lookup('unused', {}, (_error, address) => pinned.push(address));
  assert.deepEqual(pinned, ['223.5.5.5', '1.1.1.1', '223.5.5.5']);
});

test('HTTP status and encoding failures remain explicit and cannot enter a downloader', async t => {
  const calls = transport(t, [{ status: 403 }, { status: 200, headers: { 'content-encoding': 'gzip' } }]);
  await assert.rejects(openRemote('https://8.8.8.8/a', signal()), error => error.code === 'REMOTE_HTTP_STATUS' && error.message.includes('403'));
  await assert.rejects(openRemote('https://8.8.8.8/b', signal()), /内容编码/);
  assert.ok(calls.every(call => call.response.destroyed));
});
test('body idle timeout retains its cause rather than masquerading as upstream reset', async t => {
  const calls = transport(t, [{}]);
  const result = await openRemote('https://8.8.8.8/a', signal());
  const reading = consume(result);
  calls[0].request.idle();
  await assert.rejects(reading, error => error.code === 'REMOTE_IDLE_TIMEOUT');
});
test('connection and response-header deadline bounds a source that never responds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  transport(t, [{ hang: true }]);
  const pending = openRemote('https://8.8.8.8/a', signal());
  t.mock.timers.tick(30000);
  await assert.rejects(pending, error => error.code === 'REMOTE_HEADERS_TIMEOUT');
});
test('parent cancellation interrupts the body with its original reason', async t => {
  transport(t, [{}]);
  const controller = new AbortController();
  const result = await openRemote('https://8.8.8.8/a', controller.signal);
  const reading = consume(result), reason = Object.assign(new Error('Lease expired'), { code: 'IMPORT_LEASE_LOST' });
  controller.abort(reason);
  await assert.rejects(reading, error => error === reason);
});
