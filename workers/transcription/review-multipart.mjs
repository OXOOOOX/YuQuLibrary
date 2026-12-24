const HEADER_LIMIT = 64 * 1024;
const MEDIA_LIMIT = 4 * 1024 * 1024;
const TOTAL_LIMIT = 100 * 1024 * 1024;
const PART_HEADERS_LIMIT = 4096;
const invalid = () => new Error('review_multipart_invalid');
const truncated = () => Object.assign(invalid(), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
const crlf = Buffer.from('\r\n');
const headerSeparator = Buffer.from('\r\n\r\n');

function partLength(value, max) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,8}$/.test(value) || Number(value) > max) throw invalid();
  return Number(value);
}

// The two requested ranges are returned in order. Payload lengths come from the
// verified Content-Range fields, so a boundary-like byte sequence in a frame is harmless.
function parseParts(bytes, boundary, ranges, total) {
  const delimiter = Buffer.from('--' + boundary, 'ascii');
  let cursor = 0;
  function consume(expected) {
    if (bytes.length - cursor < expected.length) throw truncated();
    if (!bytes.subarray(cursor, cursor + expected.length).equals(expected)) throw invalid();
    cursor += expected.length;
  }
  if (bytes.subarray(0, 2).equals(crlf)) cursor += 2;
  const parts = [];
  for (const [start, end] of ranges) {
    consume(delimiter);
    consume(crlf);
    const tail = bytes.subarray(cursor, cursor + PART_HEADERS_LIMIT + headerSeparator.length);
    const size = tail.indexOf(headerSeparator);
    if (size < 0) throw invalid();
    const headers = new Map();
    for (const line of tail.toString('latin1', 0, size).split('\r\n')) {
      const field = /^([A-Za-z0-9-]+):[ \t]*([\x20-\x7e\t]+)$/.exec(line);
      if (!field) throw invalid();
      const key = field[1].toLowerCase();
      if (!['content-range', 'content-type', 'content-length'].includes(key) || headers.has(key)) throw invalid();
      headers.set(key, field[2].trim());
    }
    const length = end - start + 1;
    if (headers.get('content-range') !== `bytes ${start}-${end}/${total}` ||
        (headers.has('content-length') && partLength(headers.get('content-length'), length) !== length)) throw invalid();
    cursor += size + headerSeparator.length;
    if (bytes.length - cursor < length) throw truncated();
    parts.push(bytes.subarray(cursor, cursor + length));
    cursor += length;
    consume(crlf);
  }
  consume(delimiter);
  consume(Buffer.from('--'));
  if (cursor < bytes.length) consume(crlf);
  if (cursor !== bytes.length) throw invalid();
  return { header: parts[0], media: parts[1] };
}

export async function readReviewMultipart(response, { headerEnd, start, end, total }, signal) {
  const abort = () => response.destroy();
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    if (![headerEnd, start, end, total].every(Number.isSafeInteger) || headerEnd < 0 || headerEnd >= HEADER_LIMIT ||
        start <= headerEnd || end < start || end - start >= MEDIA_LIMIT || end >= total || total > TOTAL_LIMIT) throw invalid();
    const h = response.headers;
    if (response.statusCode !== 206 || h['content-range'] !== undefined ||
        (h['content-encoding'] !== undefined && h['content-encoding'] !== 'identity') || typeof h['content-type'] !== 'string') throw invalid();
    const mime = /^multipart\/byteranges\s*;\s*boundary=(?:"([^"]{1,70})"|([A-Za-z0-9'+_.-]{1,70}))[ \t]*$/i.exec(h['content-type']);
    const boundary = mime?.[1] ?? mime?.[2];
    if (!boundary || !/^[0-9A-Za-z'()+_,./:=? -]{1,70}$/.test(boundary) || boundary.endsWith(' ')) throw invalid();

    const payload = headerEnd + 1 + end - start + 1;
    const max = payload + 2 * (PART_HEADERS_LIMIT + 4) + 3 * (boundary.length + 2) + 16;
    const declared = h['content-length'] === undefined ? undefined : partLength(h['content-length'], max);
    if (declared !== undefined && declared <= payload) throw invalid();
    const bytes = Buffer.allocUnsafe(declared ?? max);
    let count = 0;
    for await (const chunk of response) {
      if (!Buffer.isBuffer(chunk) || chunk.length > bytes.length - count) throw invalid();
      chunk.copy(bytes, count);
      count += chunk.length;
    }
    signal.throwIfAborted();
    if ((declared !== undefined && count !== declared) || count <= payload) throw truncated();
    return parseParts(bytes.subarray(0, count), boundary, [[0, headerEnd], [start, end]], total);
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', abort);
    response.destroy();
  }
}
