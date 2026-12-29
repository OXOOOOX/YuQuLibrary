import assert from 'node:assert/strict';
import test from 'node:test';
import { ReadingProgress } from '../apps/web/app/book-progress.ts';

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
