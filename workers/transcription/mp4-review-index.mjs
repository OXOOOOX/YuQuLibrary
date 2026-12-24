import { MAX_DURATION_MS, MAX_REVIEW_VIDEO_BYTES as MAX_VIDEO_BYTES } from '../../packages/domain/src/media-limits.ts';

// Only the flat, independently decodable, single-video DASH layout can be
// turned into small local MP4s while retaining the original presentation times.
export const MAX_REVIEW_INDEX_BYTES = 256 * 1024;

function boxAt(data, start, limit) {
  if (limit - start < 8) return null;
  let size = data.readUInt32BE(start);
  let header = 8;
  if (size === 1) {
    if (limit - start < 16) return null;
    const extended = data.readBigUInt64BE(start + 8);
    if (extended > BigInt(limit - start)) return null;
    size = Number(extended);
    header = 16;
  }
  if (size < header || size > limit - start) return null;
  return { type: data.toString('latin1', start + 4, start + 8), start, payload: start + header, end: start + size };
}

function children(data, parent) {
  const result = [];
  for (let at = parent.payload; at < parent.end;) {
    const box = boxAt(data, at, parent.end);
    if (!box || result.length >= 1024) return [];
    result.push(box);
    at = box.end;
  }
  return result;
}

function single(boxes, type) {
  const matches = boxes.filter(box => box.type === type);
  return matches.length === 1 ? matches[0] : null;
}

// Track ID in tkhd and timescale in mdhd and mvhd follow two creation timestamps.
function afterTimestamps(data, box) {
  if (!box || box.end - box.payload < 4) return null;
  const version = data[box.payload];
  const at = box.payload + (version === 1 ? 20 : 12);
  if (version > 1 || at + 4 > box.end) return null;
  return data.readUInt32BE(at);
}

function initialEdit(data, edits, timescale) {
  if (!edits.length) return 0;
  if (edits.length !== 1) return null;
  const list = single(children(data, edits[0]), 'elst');
  if (!list || list.end - list.payload < 8) return null;
  const at = list.payload;
  const version = data.readUInt32BE(at);
  if ((version !== 0 && version !== 0x01000000) || data.readUInt32BE(at + 4) !== 1) return null;
  const wide = version !== 0;
  if (list.end - at !== (wide ? 28 : 20)) return null;
  // Only an open, rate-one edit with bounded initial decoder reordering.
  // Trimming, gaps, loops or a different playback rate require the full track.
  const duration = wide ? data.readBigUInt64BE(at + 8) : BigInt(data.readUInt32BE(at + 8));
  const mediaTime = wide ? data.readBigInt64BE(at + 16) : BigInt(data.readInt32BE(at + 12));
  if (duration !== 0n || mediaTime < 0n || mediaTime * 4n > BigInt(timescale) ||
      data.readUInt32BE(list.end - 4) !== 0x00010000) return null;
  return Number(mediaTime);
}

function localAvcSamples(data, mediaInfo) {
  if (!mediaInfo) return false;
  const info = children(data, mediaInfo);
  const dataInfo = single(info, 'dinf'), table = single(info, 'stbl');
  if (!dataInfo || !table) return false;
  const references = single(children(data, dataInfo), 'dref');
  const sampleTable = children(data, table);
  const samples = single(sampleTable, 'stsz');
  if (!samples || samples.end - samples.payload !== 12 || data.readUInt32BE(samples.payload) !== 0 ||
      data.readUInt32BE(samples.payload + 8) !== 0 || sampleTable.some(box => box.type === 'stz2')) return false;
  const descriptions = single(sampleTable, 'stsd');
  for (const box of [references, descriptions]) {
    if (!box || box.end - box.payload < 16 || data.readUInt32BE(box.payload) !== 0 ||
        data.readUInt32BE(box.payload + 4) !== 1) return false;
  }
  const local = boxAt(data, references.payload + 8, references.end);
  const avc = boxAt(data, descriptions.payload + 8, descriptions.end);
  return local?.type === 'url ' && local.end === references.end && local.end - local.payload === 4 &&
    data.readUInt32BE(local.payload) === 1 && avc?.type === 'avc1' && avc.end === descriptions.end &&
    avc.end - avc.payload >= 78 && data.readUInt16BE(avc.payload + 6) === 1 &&
    Boolean(single(children(data, { payload: avc.payload + 78, end: avc.end }), 'avcC'));
}

function videoTrack(data, movie) {
  const parts = children(data, movie);
  const track = single(parts, 'trak');
  const extension = single(parts, 'mvex');
  if (!track || !extension || !afterTimestamps(data, single(parts, 'mvhd'))) return null;
  const trackParts = children(data, track);
  const id = afterTimestamps(data, single(trackParts, 'tkhd'));
  const media = single(trackParts, 'mdia');
  const defaults = single(children(data, extension), 'trex');
  if (!id || !media || !defaults || defaults.end - defaults.payload !== 24 ||
      data.readUInt32BE(defaults.payload) !== 0 || data.readUInt32BE(defaults.payload + 4) !== id ||
      data.readUInt32BE(defaults.payload + 8) !== 1) return null;
  const mediaParts = children(data, media);
  const handler = single(mediaParts, 'hdlr');
  const timescale = afterTimestamps(data, single(mediaParts, 'mdhd'));
  if (!handler || handler.end - handler.payload < 12 ||
      data.toString('latin1', handler.payload + 8, handler.payload + 12) !== 'vide' || !timescale ||
      !localAvcSamples(data, single(mediaParts, 'minf'))) return null;
  const editTicks = initialEdit(data, trackParts.filter(part => part.type === 'edts'), timescale);
  if (editTicks === null) return null;
  return { id, timescale, editTicks, duration: data.readUInt32BE(defaults.payload + 12),
    size: data.readUInt32BE(defaults.payload + 16), flags: data.readUInt32BE(defaults.payload + 20) };
}

/** Byte ranges are inclusive. Fragment presentation intervals are [startMs, endMs). */
export function parseReviewMp4Index(prefix, totalBytes, durationMs) {
  if (!Buffer.isBuffer(prefix) || !Number.isSafeInteger(totalBytes) || totalBytes > MAX_VIDEO_BYTES ||
      prefix.length > MAX_REVIEW_INDEX_BYTES || prefix.length > totalBytes ||
      !Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > MAX_DURATION_MS) return null;
  let movie, index;
  for (let at = 0; at < prefix.length;) {
    const box = boxAt(prefix, at, prefix.length);
    if (!box || (at === 0 && (box.type !== 'ftyp' || box.end - box.payload < 8 ||
        (box.end - box.payload) % 4 !== 0))) return null;
    if (box.type === 'sidx') { index = box; break; }
    if (box.type === 'moov') {
      if (movie) return null;
      movie = box;
    } else if (!(at === 0 && box.type === 'ftyp') && box.type !== 'free' && box.type !== 'skip') return null;
    at = box.end;
  }
  if (!movie || !index || index.end - index.payload < 24) return null;
  const track = videoTrack(prefix, movie);
  const at = index.payload;
  const version = prefix.readUInt32BE(at);
  const timescale = prefix.readUInt32BE(at + 8);
  if (!track || (version !== 0 && version !== 0x01000000) || track.id !== prefix.readUInt32BE(at + 4) ||
      timescale !== track.timescale) return null;
  // Both earliest_presentation_time and first_offset must be zero. This also
  // avoids rounding any version-1 64-bit offset into a JavaScript number.
  const reserved = at + (version === 0 ? 20 : 28);
  if (reserved + 4 > index.end || prefix.subarray(at + 12, reserved + 2).some(byte => byte !== 0)) return null;
  const count = prefix.readUInt16BE(reserved + 2);
  const table = reserved + 4;
  if (!count || table + 12 * count !== index.end) return null;
  let offset = index.end, ticks = 0;
  const fragments = [];
  for (let ref = table; ref < index.end; ref += 12) {
    const size = prefix.readUInt32BE(ref);
    const duration = prefix.readUInt32BE(ref + 4);
    // Direct reference only, starts with a type-1 SAP at offset zero.
    if (size < 16 || size > totalBytes - offset || !duration || prefix.readUInt32BE(ref + 8) !== 0x90000000) return null;
    const startTick = ticks;
    ticks += duration;
    fragments.push({ start: offset, end: offset + size - 1, startTick, durationTicks: duration,
      startMs: startTick / timescale * 1000, endMs: ticks / timescale * 1000 });
    offset += size;
  }
  const indexedMs = fragments.at(-1).endMs;
  if (offset !== totalBytes || Math.abs(indexedMs - durationMs) > 250) return null;
  return { init: { start: 0, end: index.start - 1 }, index: { start: index.start, end: index.end - 1 },
    fragments, durationMs: indexedMs, track };
}

function sampleDefaults(data, tfhd, track) {
  if (!tfhd || tfhd.end - tfhd.payload < 8 || data.readUInt32BE(tfhd.payload + 4) !== track.id) return null;
  const flags = data.readUInt32BE(tfhd.payload);
  // Compact local files relocate moof, so an explicit absolute base offset
  // (or inheritance from another traf) would point into the wrong data.
  if (!(flags & 0x020000) || flags & ~0x02003a) return null;
  const defaults = { duration: track.duration, size: track.size, flags: track.flags };
  let at = tfhd.payload + 8;
  for (const [bit, field] of [[2, 'description'], [8, 'duration'], [16, 'size'], [32, 'flags']]) {
    if (!(flags & bit)) continue;
    if (at + 4 > tfhd.end) return null;
    const value = data.readUInt32BE(at);
    if (field === 'description' && value !== 1) return null;
    defaults[field] = value;
    at += 4;
  }
  return at === tfhd.end ? defaults : null;
}

function decodeTime(data, tfdt) {
  if (!tfdt || tfdt.end - tfdt.payload < 8) return null;
  const version = data.readUInt32BE(tfdt.payload);
  if (version === 0 && tfdt.end - tfdt.payload === 8) return data.readUInt32BE(tfdt.payload + 4);
  if (version !== 0x01000000 || tfdt.end - tfdt.payload !== 12) return null;
  const value = data.readBigUInt64BE(tfdt.payload + 4);
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

/** Verify that every sample of this independently decodable fragment stays inside its own mdat. */
export function validateReviewFragment(bytes, fragment, index) {
  if (!Buffer.isBuffer(bytes) || !fragment || !index?.track || bytes.length !== fragment.end - fragment.start + 1 ||
      bytes.length > MAX_VIDEO_BYTES) return false;
  const moof = boxAt(bytes, 0, bytes.length);
  if (moof?.type !== 'moof') return false;
  const mdat = boxAt(bytes, moof.end, bytes.length);
  if (mdat?.type !== 'mdat' || mdat.end !== bytes.length) return false;
  const parts = children(bytes, moof);
  const traf = single(parts, 'traf');
  const header = single(parts, 'mfhd');
  if (parts.length !== 2 || !header || header.end - header.payload !== 8 ||
      bytes.readUInt32BE(header.payload) !== 0 || !traf) return false;
  const runs = children(bytes, traf);
  const defaults = sampleDefaults(bytes, single(runs, 'tfhd'), index.track);
  const start = decodeTime(bytes, single(runs, 'tfdt'));
  const run = single(runs, 'trun');
  const tolerance = Math.max(1, index.track.timescale * 0.002);
  if (runs.length !== 3 || !defaults || start === null || Math.abs(start - fragment.startTick) > tolerance ||
      !run || run.end - run.payload < 12) return false;
  const bits = bytes.readUInt32BE(run.payload), count = bytes.readUInt32BE(run.payload + 4);
  const signedOffset = (bits >>> 24) === 1;
  if (bits & ~0x01000f05 || !(bits & 1) || (bits & 4 && bits & 0x400) || !count || count > 65536 ||
      bytes.readInt32BE(run.payload + 8) !== mdat.payload) return false;
  let at = run.payload + 12;
  let firstFlags = defaults.flags;
  if (bits & 4) {
    if (at + 4 > run.end) return false;
    firstFlags = bytes.readUInt32BE(at);
    at += 4;
  }
  const fields = [0x100, 0x200, 0x400, 0x800].filter(bit => bits & bit).length;
  if (at + fields * 4 * count !== run.end) return false;
  let size = 0, duration = 0;
  for (let i = 0; i < count; i++) {
    const ticks = bits & 0x100 ? bytes.readUInt32BE(at) : defaults.duration;
    if (bits & 0x100) at += 4;
    const sampleBytes = bits & 0x200 ? bytes.readUInt32BE(at) : defaults.size;
    if (bits & 0x200) at += 4;
    if (!ticks || !sampleBytes) return false;
    if (bits & 0x400) { if (i === 0) firstFlags = bytes.readUInt32BE(at); at += 4; }
    let compositionOffset = 0;
    if (bits & 0x800) {
      compositionOffset = signedOffset ? bytes.readInt32BE(at) : bytes.readUInt32BE(at);
      at += 4;
    }
    // Presentation order may differ from decode order for B-frames, but
    // no sample may belong to another indexed presentation window.
    const pts = start + duration + compositionOffset - index.track.editTicks;
    if (pts < fragment.startTick - tolerance ||
        pts + ticks > fragment.startTick + fragment.durationTicks + tolerance) return false;
    if (i === 0 && ((firstFlags & 0x10000) || ((firstFlags >>> 24) & 3) !== 2 ||
        Math.abs(pts - fragment.startTick) > tolerance)) return false;
    size += sampleBytes;
    duration += ticks;
  }
  return size === mdat.end - mdat.payload && Math.abs(duration - fragment.durationTicks) <= tolerance;
}
