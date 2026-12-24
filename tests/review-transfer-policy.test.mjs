import assert from 'node:assert/strict';
import test from 'node:test';
import { createReviewTransferPolicy } from '../workers/transcription/review-transfer-policy.mjs';

const MiB = 1024 ** 2;
const publish = (policy, index, ranges = [], overrides = {}) => {
  for (const range of ranges) policy.observeRange(range);
  const rangeWaitMs = ranges.reduce((sum, range) => sum + range.requestMs, 0);
  return policy.afterPublish({ startMs: index * 30_000, endMs: (index + 1) * 30_000,
    elapsedMs: 10_000 + rangeWaitMs, rangeWaitMs, totalBytes: 24 * MiB, ...overrides });
};
const fast = { bytes: MiB, requestMs: 1100, bodyMs: 900 };
const slow = { bytes: MiB, requestMs: 22_000, bodyMs: 20_000 };

test('only publication can propose a background transfer, after observing the body rate and setup time', () => {
  const policy = createReviewTransferPolicy(600_000);
  assert.equal(policy.observeRange(fast), undefined);
  const choice = publish(policy, 0, [], { elapsedMs: 61_100, rangeWaitMs: 1100 });
  assert.equal(choice.background, true);
  assert.equal(choice.estimatedFullMs, 21_800);
  assert.equal(choice.estimatedSparseWaitMs, 20_900);
  assert.equal(choice.estimatedComputeMs, 285_000);
});

test('a silent first chunk supplies no bandwidth estimate and does not prevent later learning', () => {
  const policy = createReviewTransferPolicy(600_000);
  assert.deepEqual(publish(policy, 0, [], { totalBytes: undefined }), { background: false });
  assert.equal(publish(policy, 1, [fast]).background, true);
});

test('keep requesting windows on slow links, for sparse evidence, or near the end of a resumed episode', () => {
  assert.equal(publish(createReviewTransferPolicy(600_000), 0, [slow]).background, false);
  const sparse = createReviewTransferPolicy(600_000);
  for (let i = 0; i < 3; i++) publish(sparse, i);
  const brief = { bytes: 96 * 1024, requestMs: 110, bodyMs: 90 };
  assert.equal(publish(sparse, 3, [brief]).background, false);
  assert.equal(publish(createReviewTransferPolicy(600_000), 18, [fast]).background, false);
});

test('an early slow range ages out as later chunks show faster sustained delivery', () => {
  const policy = createReviewTransferPolicy(600_000);
  assert.equal(publish(policy, 0, [slow]).background, false);
  let choice;
  for (let i = 1; i <= 4; i++) choice = publish(policy, i, [fast]);
  assert.equal(choice.background, true);
  assert.equal(choice.estimatedFullMs, 21_800);
  for (let i = 5; i <= 8; i++) choice = publish(policy, i);
  assert.deepEqual(choice, { background: false });
});

test('tiny or incomplete measurements and a missing video length do not trigger speculative download', () => {
  const policy = createReviewTransferPolicy(600_000);
  policy.observeRange({ bytes: MiB, requestMs: 2000, bodyMs: 0 });
  assert.equal(publish(policy, 0, [{ bytes: 128, requestMs: 100, bodyMs: 10 }]).background, false);
  assert.equal(publish(policy, 1, [fast], { totalBytes: undefined }).background, false);
});
