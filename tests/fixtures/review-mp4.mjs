function words(...values) {
  const data = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => data.writeUInt32BE(value, i * 4));
  return data;
}

function box(type, ...pieces) {
  const body = Buffer.concat(pieces);
  return Buffer.concat([words(8 + body.length), Buffer.from(type, 'latin1'), body]);
}

function mediaFragment(time, sampleBytes, compositionOffsets) {
  const mfhd = box('mfhd', words(0, time / 5000 + 1));
  const tfhd = box('tfhd', words(0x020038, 1, 1000, sampleBytes, 0x01010000));
  const tfdt = box('tfdt', words(0x01000000, 0, time));
  const offsets = compositionOffsets?.map(ticks => ticks >>> 0) ?? [];
  const flags = offsets.length ? 0x01000805 : 5;
  const makeMoof = offset => box('moof', mfhd, box('traf', tfhd, tfdt,
    box('trun', words(flags, 5, offset, 0x02000000, ...offsets))));
  const moof = makeMoof(makeMoof(0).length + 8);
  return Buffer.concat([moof, box('mdat', Buffer.alloc(5 * sampleBytes, time / 5000 % 256))]);
}

export function createReviewMp4({ version = 1, count = 2, sampleBytes = 4, compositionOffsets } = {}) {
  const ftyp = box('ftyp', Buffer.from('iso5'), words(0), Buffer.from('dash'));
  const entry = Buffer.alloc(78);
  entry.writeUInt16BE(1, 6);
  const sample = box('avc1', entry, box('avcC', Buffer.from([1, 100, 0, 31])));
  const table = box('stbl', box('stsd', words(0, 1), sample), box('stsz', words(0, 0, 0)));
  const dinf = box('dinf', box('dref', words(0, 1), box('url ', words(1))));
  const mdia = box('mdia', box('mdhd', words(0, 0, 0, 1000)), box('hdlr', words(0, 0), Buffer.from('vide')),
    box('minf', dinf, table));
  const trak = box('trak', box('tkhd', words(3, 0, 0, 1)), box('edts', box('elst', words(0, 1, 0, 0, 0x10000))), mdia);
  const moov = box('moov', box('mvhd', words(0, 0, 0, 1000)), trak,
    box('mvex', box('trex', words(0, 1, 1, 0, 0, 0))));
  const media = Array.from({ length: count }, (_, i) => mediaFragment(i * 5000, sampleBytes, compositionOffsets));
  const positions = version ? words(0, 0, 0, 0) : words(0, 0);
  const sidx = box('sidx', words(version * 0x01000000, 1, 1000), positions, words(media.length),
    ...media.map(fragment => words(fragment.length, 5000, 0x90000000)));
  const init = Buffer.concat([ftyp, moov]);
  const prefix = Buffer.concat([init, sidx]);
  const bytes = Buffer.concat([prefix, ...media]);
  return { init, sidx, prefix, media, bytes, total: bytes.length };
}
