import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = (await Promise.all(['PlaybackCache', 'EpisodeLoader'].map(async name =>
  (await readFile(new URL(`../apps/harmony/entry/src/main/ets/services/${name}.ets`, import.meta.url), 'utf8'))
    .replace(/^import .*;$/gm, '')))).join('\n');
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText;

const block = 64 * 1024, batch = 1024 * 1024;
const url = 'https://fish.example.test/api/media/episode-a';
const args = ['/private', url, 'test-token'];
const settle = () => new Promise(resolve => setImmediate(resolve));

function bytes(start, length) {
  const data = new Uint8Array(length);
  for (let i = 0; i < length; ++i) data[i] = (start + i) % 251;
  return data.buffer;
}

function reply(start, end, total) {
  return {
    responseCode: 206,
    header: { 'content-range': `bytes ${start}-${end}/${total}`, 'content-type': 'audio/mpeg' },
    result: bytes(start, end - start + 1)
  };
}

// Only materialize written ranges. A seek across a gap must fetch the missing
// bytes before reading, even if the sparse file already spans the right length.
function storage(size, respond = valid => valid) {
  const calls = [], writes = [], unlinked = [], closed = [], timers = [];
  let position = 0;
  const file = {
    fd: 19,
    setFilePointer(offset) { position = offset; },
    writeSync(buffer) {
      writes.push({ start: position, data: new Uint8Array(buffer) });
      return buffer.byteLength;
    },
    readSync(buffer) {
      const write = writes.findLast(({ start, data }) =>
        start <= position && position + buffer.byteLength <= start + data.byteLength);
      assert.ok(write, 'cannot read an unwritten range');
      const from = position - write.start;
      new Uint8Array(buffer).set(write.data.subarray(from, from + buffer.byteLength));
      return buffer.byteLength;
    },
    close() { closed.push(this.fd); }
  };
  let now = 1000;
  const context = {
    exports: {}, ArrayBuffer, Date: { now: () => now },
    setTimeout(callback) { timers.push(callback); },
    media: { LoadingRequestError: { LOADING_ERROR_SUCCESS: 0, LOADING_ERROR_NOT_READY: -1 } },
    fs: {
      OpenMode: { CREATE: 1, TRUNC: 2, READ_WRITE: 4 },
      createRandomAccessFileSync(path, flags) {
        assert.equal(path, '/private/yuqu-listening-cache.tmp');
        assert.equal(flags, 7);
        return file;
      },
      unlinkSync(path) { unlinked.push(path); }
    },
    http: {
      RequestMethod: { GET: 'GET' }, HttpDataType: { ARRAY_BUFFER: 'buffer' },
      createHttp() {
        const call = { destroyed: 0 };
        return {
          async request(target, options) {
            const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(options.header.Range);
            Object.assign(call, { target, options, start: Number(first), end: Number(last) });
            calls.push(call);
            return respond(reply(call.start, Math.min(call.end, size - 1), size), calls.length - 1);
          },
          destroy() { call.destroyed++; }
        };
      }
    }
  };
  vm.runInNewContext(compiled, context);
  const cache = new context.exports.PlaybackCacheDownload();
  return {
    cache, calls, writes, unlinked, closed, timers, file, EpisodeLoader: context.exports.EpisodeLoader,
    advance: ms => { now += ms; },
    download: (progress = () => {}) => cache.read(...args, progress),
    ranges: () => calls.map(({ start, end }) => [start, end])
  };
}

test('Harmony shares verified sparse blocks between playback, seeks and a complete manual download', async () => {
  const size = 19 * block + 13;
  const e = storage(size);
  await e.cache.open(...args);
  assert.deepEqual(e.unlinked, ['/private/yuqu-listening-cache.tmp']);
  assert.equal(e.cache.size, size);
  assert.deepEqual(e.ranges(), [[0, block - 1]]);
  assert.deepEqual(await e.cache.slice(54, 61), bytes(54, 7));
  const seek = 18 * block + 27;
  assert.deepEqual(await e.cache.slice(seek, seek + 29), bytes(seek, 29));
  assert.deepEqual(await e.cache.slice(seek + 13, seek + 43), bytes(seek + 13, 30));
  assert.deepEqual(e.ranges(), [[0, block - 1], [18 * block, 19 * block - 1]]);
  const progress = [];
  const { fd, offset, length } = await e.download(percent => progress.push(percent));
  assert.deepEqual([fd, offset, length], [19, 0, size]);
  assert.deepEqual(e.ranges().slice(2), [
    [block, 17 * block - 1], [17 * block, 18 * block - 1], [19 * block, size - 1]
  ]);
  assert.equal(e.writes.reduce((sum, item) => sum + item.data.length, 0), size);
  assert.deepEqual(progress, [Math.floor(18 * block * 100 / size), 99, 100]);
  assert.ok(e.calls.every(({ target, options }) => target === url && options.method === 'GET' &&
    options.header.Authorization === 'Bearer test-token' && options.maxRedirects === 0 &&
    !options.usingCache && options.maxLimit <= batch));
  assert.deepEqual(await e.cache.slice(size - 13, size + block), bytes(size - 13, 13));
  assert.deepEqual(await e.cache.slice(4 * block + 8, 4 * block + 13), bytes(4 * block + 8, 5));
  assert.equal(e.calls.length, 5);
  e.cache.close(); e.cache.close();
  assert.deepEqual(e.closed, [19]);
  assert.ok(e.calls.every(call => call.destroyed === 1));
  await assert.rejects(e.cache.slice(0, 10));
});

test('cancel keeps an in-flight download range serving playback and retry fills only remaining holes', async () => {
  const gate = Promise.withResolvers(), size = block + batch + 9;
  const e = storage(size, async (valid, i) => { if (i === 1) await gate.promise; return valid; });
  await e.cache.open(...args);
  const cancelled = assert.rejects(e.download());
  await settle();
  const playback = e.cache.slice(5 * block + 13, 5 * block + 17);
  e.cache.cancel();
  assert.equal(e.calls[1].destroyed, 0);
  gate.resolve();
  await cancelled;
  assert.deepEqual(await playback, bytes(5 * block + 13, 4));
  assert.equal(e.calls.length, 2);
  assert.equal((await e.download()).length, size);
  assert.deepEqual(e.ranges().slice(1), [[block, block + batch - 1], [block + batch, size - 1]]);
  e.cache.close();
});

test('cancel drops a download-only request immediately and late success cannot overwrite its retry', async () => {
  const gate = Promise.withResolvers(), size = 3 * block;
  const e = storage(size, async (valid, i) => { if (i === 1) await gate.promise; return valid; });
  await e.cache.open(...args);
  const cancelled = assert.rejects(e.download());
  await settle();
  e.cache.cancel();
  assert.equal(e.calls[1].destroyed, 1);
  const retry = e.download();
  await settle();
  assert.deepEqual(e.ranges().slice(1), [[block, size - 1], [block, size - 1]]);
  gate.resolve();
  await cancelled;
  assert.equal((await retry).length, size);
  assert.deepEqual(e.writes.map(write => write.start), [0, block]);
  assert.ok(e.calls.every(call => call.destroyed === 1));
  e.cache.close();
});

test('same-block playback reads coalesce and close rejects late data without touching the released file', async () => {
  const gate = Promise.withResolvers();
  const e = storage(4 * block, async (valid, i) => { if (i === 1) await gate.promise; return valid; });
  await e.cache.open(...args);
  const first = assert.rejects(e.cache.slice(block + 1, block + 4));
  const second = assert.rejects(e.cache.slice(block + 10, block + 13));
  assert.equal(e.calls.length, 2);
  e.cache.close();
  assert.equal(e.calls[1].destroyed, 1);
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(e.calls[1].destroyed, 1);
  assert.equal(e.writes.length, 1);
  assert.deepEqual(e.closed, [19]);
});

test('rejects wrong ranges, MIME, HTTP status, byte counts, oversized files and changed ownership', async () => {
  const max = 1024 ** 3;
  const e = storage(max, (valid, i) => { if (i === 1) throw new Error('stop after first range'); return valid; });
  await assert.rejects(e.download(), /stop after first range/);
  assert.equal(e.cache.size, max);
  assert.equal(e.writes.length, 1);
  await assert.rejects(e.cache.open('/private', url, 'other-token'));
  await assert.rejects(e.cache.open('/private', url + '-other', 'test-token'));
  assert.equal(e.calls.length, 2);
  e.cache.close();
  for (const corrupt of [
    valid => ({ ...valid, responseCode: 200 }),
    valid => ({ ...valid, responseCode: 401 }),
    valid => ({ ...valid, header: { 'content-type': 'audio/mpeg' } }),
    valid => ({ ...valid, header: { ...valid.header, 'content-type': 'text/html' } }),
    valid => ({ ...valid, result: new ArrayBuffer(1) }),
    valid => ({ ...valid, result: new ArrayBuffer(block + 1) }),
    () => reply(1, block, 3 * block),
    () => reply(0, block - 2, 3 * block),
    () => reply(0, block - 1, max + 1)
  ]) {
    const invalid = storage(3 * block, corrupt);
    await assert.rejects(invalid.download());
    invalid.cache.close();
    assert.equal(invalid.writes.length, 0);
    assert.deepEqual(invalid.closed, [19]);
  }
  for (const changed of [
    () => reply(block, 3 * block - 1, 4 * block),
    valid => ({ ...valid, header: { ...valid.header, 'content-type': 'audio/mp4' } })
  ]) {
    const invalid = storage(3 * block, (valid, i) => i === 0 ? valid : changed(valid));
    await assert.rejects(invalid.download());
    assert.equal(invalid.writes.length, 1);
    invalid.cache.close();
  }
});

test('a full disk still permits bounded playback but cannot mark a partial file offline', async () => {
  const e = storage(22 * block);
  e.file.writeSync = () => { throw new Error('full'); };
  await e.cache.open(...args);
  for (let i = 0; i < 20; i++) assert.equal((await e.cache.slice(i * block, i * block + 6)).byteLength, 6);
  const before = e.calls.length;
  await e.cache.slice(0, 6);
  assert.equal(e.calls.length, before + 1, 'the small memory window evicts old blocks');
  await assert.rejects(e.download());
  assert.equal(e.writes.length, 0);
  e.cache.close();
});

test('a short write cannot mark a sparse hole ready and a short read cannot reach the decoder', async () => {
  const e = storage(2 * block);
  await e.cache.open(...args);
  const write = e.file.writeSync;
  e.file.writeSync = data => data.byteLength - 1;
  await assert.rejects(e.download());
  e.file.writeSync = write;
  await e.download();
  assert.deepEqual(e.ranges().slice(1), [[block, 2 * block - 1], [block, 2 * block - 1]]);
  e.file.readSync = () => 0;
  await assert.rejects(e.cache.slice(block, block + 10));
  e.cache.close();
});

function decoder(e, durationMs, playing = () => false) {
  let positionMs = 0;
  const loader = new e.EpisodeLoader(url, e.cache, durationMs, () => positionMs, playing);
  const delegate = loader.delegate();
  const headers = [], delivered = [], finished = [];
  const request = {
    url,
    respondHeader(id, header) { headers.push({ id, header }); },
    respondData(id, offset, data) {
      delivered.push({ id, offset, length: data.byteLength });
      return data.byteLength;
    },
    finishLoading(id, result) { finished.push({ id, result }); }
  };
  const id = delegate.open(request);
  return {
    id, loader, delegate, request, headers, delivered, finished,
    read(offset, length = -1) { delegate.read(id, offset, length); },
    async tick(ms) {
      positionMs += ms;
      e.advance(350);
      for (const callback of e.timers.splice(0)) callback();
      await settle();
    }
  };
}

test('native read-ahead follows the playback clock, stays bounded when paused and skips gaps on seek', async () => {
  const size = 100 * 1024 * 1024;
  const e = storage(size);
  await e.cache.open(...args);
  const d = decoder(e, size / 16); // 128 kbps, clock in milliseconds.
  assert.ok(d.id > 0);
  assert.equal(d.delegate.open({ ...d.request, url: url + '-other' }), -1);
  d.read(0);
  await settle();
  const secondsLoaded = () => e.writes.reduce((sum, write) => sum + write.data.length, 0) / 16000;
  const first = secondsLoaded();
  assert.ok(first >= 30 && first <= 60, `buffered ${first} seconds`);
  assert.equal(d.headers.length, 1);
  const headers = new Headers(d.headers[0].header);
  assert.equal(headers.get('Content-Length'), String(size));
  assert.equal(headers.get('Content-Type'), 'audio/mpeg');
  assert.equal(headers.get('Accept-Ranges'), 'bytes');
  await d.tick(0);
  assert.equal(secondsLoaded(), first);
  await d.tick(12000);
  assert.ok(secondsLoaded() > first && secondsLoaded() <= 72);
  // Even if the old reader keeps accepting data while AVPlayer prepares
  // the seek, the stalled position must not drain the rest of the episode.
  const beforeProbe = d.delivered.length;
  d.loader.seek();
  await d.tick(5300000);
  assert.equal(d.delivered.length, beforeProbe + 1);
  await d.tick(0);
  assert.equal(d.delivered.length, beforeProbe + 1);
  const beforeSeek = e.calls.length;
  d.read(size - 13);
  await settle();
  assert.deepEqual(e.ranges().slice(beforeSeek), [[size - block, size - 1]]);
  assert.deepEqual(d.delivered.at(-1), { id: d.id, offset: size - 13, length: 13 });
  assert.deepEqual(d.finished, [{ id: d.id, result: 0 }]);
  await d.tick(120000);
  assert.equal(e.calls.length, beforeSeek + 1);
  d.delegate.close(d.id);
  d.read(8 * batch);
  await settle();
  assert.equal(e.calls.length, beforeSeek + 1);
  e.cache.close();
});

test('VBR pressure grants one extra block per low-buffer observation and does not run while paused', async () => {
  const e = storage(24 * block);
  await e.cache.open(...args);
  let playing = true;
  const d = decoder(e, 600000, () => playing);
  d.read(0); await settle();
  const before = d.delivered.length;
  d.loader.updateBuffer(3500);
  await d.tick(0);
  assert.equal(d.delivered.length, before + 1);
  await d.tick(0);
  assert.equal(d.delivered.length, before + 1, 'old pressure cannot drain the rest of the episode');
  playing = false;
  d.loader.updateBuffer(0);
  d.loader.setBuffering(true);
  await d.tick(0);
  assert.equal(d.delivered.length, before + 1);
  playing = true;
  await d.tick(0);
  assert.equal(d.delivered.length, before + 2);
  d.loader.dispose();
  e.cache.close();
});

test('native backpressure pauses a partial read and the next offset reuses the same block', async () => {
  const e = storage(2 * block);
  await e.cache.open(...args);
  const d = decoder(e, 8000);
  const attempts = [];
  d.request.respondData = (_id, offset, data) => {
    attempts.push([offset, data.byteLength]);
    if (attempts.length === 1) return 5;
    if (attempts.length === 2) return -3;
    return data.byteLength;
  };
  d.read(11, 30);
  await settle();
  assert.deepEqual(attempts, [[11, 30], [16, 25]]);
  assert.deepEqual(d.finished, []);
  d.read(16, 25);
  await settle();
  assert.deepEqual(attempts.at(-1), [16, 25]);
  assert.equal(attempts.length, 3);
  assert.equal(e.calls.length, 1);
  d.loader.dispose();
  e.cache.close();
});

test('closing a native reader suppresses late bytes, and an active read failure is surfaced', async () => {
  const gate = Promise.withResolvers();
  const e = storage(5 * block, async (valid, i) => {
    if (i === 1) await gate.promise;
    if (i === 2) throw new Error('unavailable');
    return valid;
  });
  await e.cache.open(...args);
  const old = decoder(e, 20000);
  old.read(block);
  old.loader.dispose();
  gate.resolve();
  await settle();
  assert.deepEqual(old.delivered, []);
  assert.deepEqual(old.finished, []);
  const current = decoder(e, 20000);
  current.read(3 * block);
  await settle();
  assert.deepEqual(current.delivered, []);
  assert.deepEqual(current.finished, [{ id: current.id, result: -1 }]);
  current.loader.dispose();
  e.cache.close();
});
