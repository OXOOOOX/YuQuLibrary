import assert from 'node:assert/strict';
import test from 'node:test';
import { ProgressWrites, ReadingProgress } from '../apps/web/app/book-progress.ts';

const at = (chapterIndex, offset = 0) => ({ chapterIndex, offset });

test('opening a saved or new book, reflow and delayed scroll events never queue a save', () => {
  for (const start of [at(0), at(7, 3), at(14)]) {
    const progress = new ReadingProgress();
    assert.equal(progress.observe(start, 420, 'layout'), false);
    assert.equal(progress.observe(start, 420, 'scroll'), false);
    assert.equal(progress.observe(at(5), 390, 'scroll'), false);
    progress.scrolling = true;
    assert.equal(progress.observe(at(6), 100, 'layout'), false);
    progress.align(540);
    assert.equal(progress.observe(at(8), 540, 'scroll'), false);
  }
});

test('forward, backward and automatic scroll require displacement to another paragraph', () => {
  const progress = new ReadingProgress();
  progress.observe(at(1, 9), 304, 'layout');
  progress.scrolling = true;
  assert.equal(progress.observe(at(1, 9), 310, 'scroll'), false);
  assert.equal(progress.observe(at(1, 10), 360, 'scroll'), true);
  assert.equal(progress.observe(at(1, 9), 305, 'scroll'), true);
  assert.equal(progress.observe(at(1, 9), 590, 'layout'), false);
  assert.equal(progress.observe(at(1, 9), 590, 'scroll'), false);
  assert.equal(progress.observe(at(2), 640, 'scroll'), true);
});

test('explicit chapter choices can move backwards at the same pixel offset', () => {
  const progress = new ReadingProgress();
  progress.observe(at(82, 12), 0, 'layout');
  assert.equal(progress.observe(at(0), 0, 'selection'), true);
  assert.equal(progress.observe(at(0), 0, 'selection'), false);
  assert.equal(progress.observe(at(14), 0, 'selection'), true);
});

test('a choice made before the initial page finishes loading still counts as user navigation', () => {
  assert.equal(new ReadingProgress().observe(at(5), 0, 'selection'), true);
  assert.equal(new ReadingProgress(at(14)).observe(at(0), 0, 'selection'), true);
  assert.equal(new ReadingProgress(at(14)).observe(at(14), 0, 'selection'), false);
});

const unavailable = async () => { throw new Error('503'); };

test('a failed return keeps the reader open and a layout or another flush cannot discard the retry', async () => {
  const writes = new ProgressWrites(), alerts = [], requests = [];
  const show = error => alerts.push(error);
  const write = async pos => { requests.push(pos); };
  writes.move(at(2, 11));
  await writes.flush(unavailable, show);
  assert.ok(writes.unsaved && writes.needsRetry);
  await writes.flush(write, show);
  assert.deepEqual(alerts, [true]);
  assert.deepEqual(requests, []);
  await Promise.all([writes.flush(write, show, true), writes.flush(write, show, true)]);
  assert.deepEqual(requests, [at(2, 11)]);
  assert.deepEqual(alerts, [true, false]);
  assert.equal(writes.unsaved, false);
});

test('retry uses the latest movement, including a deliberate backward step during the debounce', async () => {
  const writes = new ProgressWrites(), requests = [];
  const show = () => {};
  writes.move(at(2, 7));
  await writes.flush(unavailable, show);
  writes.move(at(2, 3));
  await writes.flush(async pos => { requests.push(pos); }, show, true);
  assert.deepEqual(requests, [at(2, 3)]);
  assert.equal(writes.unsaved, false);
});

test('an older response cannot clear the warning or close the reader over newer unsaved progress', async () => {
  const writes = new ProgressWrites(), alerts = [];
  const show = error => alerts.push(error);
  writes.move(at(2, 7));
  await writes.flush(unavailable, show);
  const retry = Promise.withResolvers();
  const saving = writes.flush(() => retry.promise, show, true);
  await Promise.resolve();
  writes.move(at(3, 0));
  const latest = writes.flush(unavailable, show);
  retry.resolve();
  await saving;
  assert.ok(writes.unsaved);
  await latest;
  assert.ok(writes.needsRetry);
  assert.deepEqual(alerts, [true, true]);
  await writes.flush(async () => {}, show, true);
  assert.equal(alerts.at(-1), false);
});

test('revalidating an interrupted book reopens the pending position but cannot silently publish it', async () => {
  const writes = new ProgressWrites(at(4, 7)), requests = [];
  const record = async pos => { requests.push(pos); };
  await writes.flush(record, assert.fail);
  assert.deepEqual(requests, []);
  assert.equal(writes.needsRetry, true);
  await Promise.all([writes.flush(record, () => {}, true), writes.flush(record, () => {}, true)]);
  assert.deepEqual(requests, [at(4, 7)]);
  assert.equal(writes.unsaved, false);
});

test('moving backwards after revalidation supersedes the interrupted coordinate', async () => {
  const writes = new ProgressWrites(at(4, 7)), requests = [];
  writes.move(at(1));
  await writes.flush(async pos => { requests.push(pos); }, () => {});
  assert.deepEqual(requests, [at(1)]);
});
