import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { readReviewMultipart } from '../workers/transcription/review-multipart.mjs';

const range = { headerEnd: 2, start: 100, end: 109, total: 110 };
const mime = 'multipart/byteranges; boundary="rv"';
const media = Buffer.from('\r\n--rv\xff\x00xy', 'latin1');
const first = Buffer.from('--rv\r\nContent-Type: video/mp4\r\nContent-Range: bytes 0-2/110\r\n\r\nabc\r\n');
const secondHead = Buffer.from('--rv\r\nContent-Range: bytes 100-109/110\r\nContent-Length: 10\r\n\r\n');
const second = Buffer.concat([secondHead, media, Buffer.from('\r\n')]);
const close = Buffer.from('--rv--\r\n');
const complete = Buffer.concat([first, second, close]);
const incoming = (body, options = {}) => Object.assign(Readable.from(body), {
  statusCode: 206, headers: { 'content-type': mime }, ...options
});
const parse = (response, spec = range, signal = new AbortController().signal) => readReviewMultipart(response, spec, signal);
const replace = (buffer, from, to) => Buffer.from(buffer.toString('latin1').replace(from,to),'latin1');

test('reads exactly two ordered ranges with a split MIME boundary and boundary-like binary frame bytes', async () => {
  for (const initial of [Buffer.alloc(0), Buffer.from('\r\n')]) {
    const bytes = Buffer.concat([initial, complete]);
    for (const length of [undefined, String(bytes.length)]) {
      const response = incoming(Array.from(bytes, b => Buffer.from([b])), {
        headers: { 'content-type': length ? mime : 'multipart/byteranges; boundary=rv', 'content-length': length }
      });
      const parsed = await parse(response);
      assert.equal(parsed.header.toString(), 'abc');
      assert.deepEqual(parsed.media, media);
      assert(response.destroyed);
    }
  }
});

test('declines malformed boundaries, missing/swapped/extra parts, total or offset mismatches and ambiguous headers', async () => {
  for (const bytes of [
    Buffer.concat([second,first,close]), Buffer.concat([first,close]), Buffer.concat([first,second,second,close]),
    Buffer.concat([first,second,Buffer.from('--other--\r\n')]), Buffer.concat([complete,Buffer.from('extraneous')]),
    replace(complete,'0-2/110','0-2/111'), replace(complete,'100-109/110','99-108/110'),
    replace(complete,'bytes 100-109/110','bytes 100-109/*'),
    replace(complete,'Content-Length: 10','Content-Length: 09'),
    replace(complete,'Content-Length: 10','Content-Length: 11'), replace(complete,'abc\r\n','abcd\r\n'),
    replace(complete,'Content-Length: 10','Content-Encoding: gzip'),
    replace(complete,'Content-Type: video/mp4','Content-Range: bytes 0-2/110'),
    replace(complete,'Content-Type: video/mp4',' Content-Type: video/mp4'),
    replace(complete,'Content-Type: video/mp4','Content-Type: '+ 'x'.repeat(4096)),
  ]) {
    const response = incoming([bytes]);
    await assert.rejects(parse(response));
    assert(response.destroyed);
  }
  for (const options of [
    { statusCode: 200 }, { statusCode: 416 },
    ...[{ 'content-range': 'bytes 0-2/110' }, { 'content-encoding':'gzip' }, { 'content-length':'9999999' },
      { 'content-length':'4' }, { 'content-length':'1, 5' }, { 'content-type':'text/html' },
      { 'content-type':'multipart/byteranges; boundary=rv; boundary=other' },
      { 'content-type':'multipart/byteranges; boundary="'+'x'.repeat(71)+'"' }].map(add =>
      ({ headers:{'content-type':mime,...add} })),
  ]) {
    const response = incoming([complete],options);
    await assert.rejects(parse(response));
    assert(response.destroyed);
  }
});

test('size limits apply before reading, to chunked bodies and to declared or actual premature EOF', async () => {
  for (const invalid of [{headerEnd:65536}, {headerEnd:-1}, {start:1}, {start:110}, {end:110}, {end:NaN},
    {total:100*1024*1024+1}, {end:100+4*1024*1024,total:100*1024*1024}]) {
    const response = incoming([complete]);
    await assert.rejects(parse(response,{...range,...invalid}));
    assert(response.destroyed);
  }
  const tooBig = incoming([Buffer.alloc(8400)]);
  await assert.rejects(parse(tooBig));
  assert(tooBig.destroyed);
  for (const headers of [{ 'content-type': mime }, {'content-type':mime, 'content-length': String(complete.length)}]) {
    const response = incoming([Buffer.concat([first,secondHead,media.subarray(0,5)])], {headers});
    await assert.rejects(parse(response), {code:'ERR_STREAM_PREMATURE_CLOSE'});
    assert(response.destroyed);
  }
});

test('cancellation closes the live response and keeps the original reason', async () => {
  const controller = new AbortController(), reason = new Error('lease ended');
  const response = Object.assign(new PassThrough(), {statusCode:206, headers:{'content-type':mime}});
  const handled = assert.rejects(parse(response, range, controller.signal), error => error === reason);
  response.write(first);
  controller.abort(reason);
  await handled;
  assert(response.destroyed);
});
