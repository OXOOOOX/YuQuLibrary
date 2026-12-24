import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_REVIEW_INDEX_BYTES, parseReviewMp4Index, validateReviewFragment } from '../workers/transcription/mp4-review-index.mjs';

import { createReviewMp4 } from './fixtures/review-mp4.mjs';

function replace(data, type, delta, value) {
  const updated = Buffer.from(data);
  const typePosition = data.indexOf(type, 0, 'latin1');
  assert.notEqual(typePosition, -1);
  updated.writeUInt32BE(value, typePosition + 4 + delta);
  return updated;
}

test('v0 and v1 SIDX identify complete independent fragments on the presentation timeline', () => {
  for (const version of [0, 1]) {
    const { prefix, total, media, init } = createReviewMp4({ version });
    const index = parseReviewMp4Index(prefix, total, 10000);
    assert.deepEqual(index.init, { start: 0, end: init.length - 1 });
    assert.deepEqual(index.index, { start: init.length, end: prefix.length - 1 });
    assert.deepEqual(index.fragments.map(f => [f.start, f.end, f.startMs, f.endMs]), [
      [prefix.length, prefix.length + media[0].length - 1, 0, 5000],
      [prefix.length + media[0].length, total - 1, 5000, 10000],
    ]);
    assert.equal(index.durationMs, 10000);
    assert.ok(media.every((bytes, i) => validateReviewFragment(bytes, index.fragments[i], index)));
  }
});

test('incomplete headers, unsafe offsets, nested references and mismatched media never select fragments', () => {
  const { prefix, total } = createReviewMp4();
  for (let end = 0; end < prefix.length; end++) {
    assert.equal(parseReviewMp4Index(prefix.subarray(0, end), total, 10000), null);
  }
  for (const [type, delta, value] of [
    ['moov', -8, 1], ['mdhd', 12, 0], ['sidx', 4, 2], ['sidx', 8, 0], ['sidx', 0, 0x02000000],
    ['sidx', 12, 0xffffffff], ['sidx', 24, 1], ['sidx', 32, 0x80000022],
    ['sidx', 36, 0], ['sidx', 40, 0x90000001], ['sidx', 40, 0xa0000000],
    ['sidx', 40, 0x10000000], ['sidx', 28, 3], ['sidx', 28, 0x10002],
    ['url ', 0, 0], ['stsz', 8, 1], ['elst', 12, 300], ['elst', 16, 0x20000],
    ['trex', 4, 9], ['trex', 8, 2],
  ]) {
    assert.equal(parseReviewMp4Index(replace(prefix, type, delta, value), total, 10000), null,
      `${type} at ${delta}`);
  }
  assert.equal(parseReviewMp4Index(prefix, total + 1, 10000), null);
  assert.equal(parseReviewMp4Index(prefix, total - 1, 10000), null);
  assert.equal(parseReviewMp4Index(prefix, total, 11000), null);
  assert.equal(parseReviewMp4Index(Buffer.alloc(MAX_REVIEW_INDEX_BYTES + 1), 512 * 1024, 10000), null);
});

test('relocated fragments require local offsets, matching data and decode times, and a leading sync frame', () => {
  const { prefix, total, media } = createReviewMp4();
  const index = parseReviewMp4Index(prefix, total, 10000);
  assert.equal(validateReviewFragment(media[1], index.fragments[0], index), false);
  for (const [type, delta, value] of [
    ['tfhd', 4, 2], ['tfhd', 0, 0x000038], ['tfhd', 0, 0x020039], ['tfhd', 8, 400],
    ['tfhd', 12, 500], ['tfdt', 8, 2000], ['tfdt', 4, 0x80000000],
    ['trun', 4, 70000], ['trun', 8, 5], ['trun', 12, 0x02010000], ['trun', 12, 0x01000000],
    ['trun', 0, 0x10005], ['mdat', -8, 16],
  ]) {
    assert.equal(validateReviewFragment(replace(media[0], type, delta, value), index.fragments[0], index), false,
      `${type} at ${delta}`);
  }
  assert.equal(validateReviewFragment(media[0].subarray(0, -1), index.fragments[0], index), false);
});

test('reordered frames stay in the indexed presentation window including their last display tick', () => {
  for (const [compositionOffsets, expected] of [
    [[0, 1000, -1000, 0, 0], true],
    [[0, -1002, 0, 0, 2], true],
    [[0, -1003, 0, 0, 0], false],
    [[0, 0, 0, 0, 3], false],
  ]) {
    const { prefix, total, media } = createReviewMp4({ compositionOffsets });
    const index = parseReviewMp4Index(prefix, total, 10000);
    for (const [i, bytes] of media.entries()) {
      assert.equal(validateReviewFragment(bytes, index.fragments[i], index), expected);
    }
  }
});
