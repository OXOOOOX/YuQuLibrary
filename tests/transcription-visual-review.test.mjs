import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { createVisualReviewer } from '../workers/transcription/visual-review.mjs';

test('unavailable visual tools preserve ASR timing and do not fetch a video', async () => {
  const segments = [{ startMs: 1, endMs: 10, text: '原文。' }];
  const settings = { YUQU_ASR_MODEL_DIR: resolve('absent-asr-model'),
    YUQU_VISUAL_MODEL_DIR: resolve('absent-review-model') };
  const reviewer = createVisualReviewer({ title: '测试', durationMs: 100, workDirectory: process.cwd(), settings,
    getVideo: () => assert.fail('unavailable reviewer must not request video') });
  const result = await reviewer.review(segments);
  assert.deepEqual(result.segments, segments);
  assert.deepEqual(result.changes, []);
  assert.equal(result.reason, 'model_unavailable');
  await reviewer.close();
});

test('review joins its prewarmed child and waits for registration before inference', { skip: process.platform !== 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'yuqu-prepare-review-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'config.json'), '{}');
  let spawns = 0;
  const gate = Promise.withResolvers();
  const registered = join(dir, 'registered');
  const reviewer = createVisualReviewer({ title: '测试', titleFile: join(dir, 'title'), durationMs: 10000,
    settings: { YUQU_ASR_PYTHON: process.execPath, YUQU_ASR_MODEL_DIR: dir, YUQU_VISUAL_MODEL_DIR: dir,
      YUQU_ASR_FFMPEG: process.execPath }, workDirectory: dir, signal: AbortSignal.timeout(10000),
    getVideo: () => assert.fail('no visual candidates'), attachChild: async () => {
      await gate.promise;
      await writeFile(registered, 'registered');
    } }, (_binary, args, options) => {
    spawns++;
    assert.equal(args[args.indexOf('--context-title-file') + 1], join(dir, 'title'));
    const script = `
      let started = false;
      require('node:readline').createInterface({ input: process.stdin }).on('line', cmd => {
        if (cmd === 'start' && !started && require('node:fs').existsSync(process.argv[1])) started = true;
        else if (cmd === 'continue' && started) console.log('{"candidates":[]}');
        else process.exit(2);
      });`;
    return spawn(process.execPath, ['-e', script, registered], options);
  });
  t.after(() => reviewer.close());
  const prepare = reviewer.prepare();
  assert.equal(reviewer.prepare(), prepare);
  const segments = [{ startMs: 10, endMs: 20, text: '一句话。' }];
  const result = reviewer.review(segments);
  gate.resolve();
  assert.equal((await result).reason, undefined);
  assert.equal(spawns, 1);
});

test('requests the distinct frame times and retries a failed clip using the same proof plan', { skip: process.platform !== 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'yuqu-review-clips-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'config.json'), '{}');
  const requests = [];
  const reviewer = createVisualReviewer({ title: '测试', durationMs: 3000, workDirectory: dir,
    signal: AbortSignal.timeout(10000), settings: { YUQU_ASR_PYTHON: process.execPath, YUQU_ASR_MODEL_DIR: dir,
      YUQU_VISUAL_MODEL_DIR: dir, YUQU_ASR_FFMPEG: process.execPath }, getVideo(times) {
      requests.push(times);
      return times ? { frames: times.map(atMs => ({ atMs, path: join(dir, 'clip.mp4') })) } : join(dir, 'full.mp4');
    } }, (_binary, _args, options) => {
    const script = `
      const fs = require('node:fs'), assert = require('node:assert/strict');
      const plan = [[1000,1250],[1250,1500]];
      require('node:readline').createInterface({ input: process.stdin }).on('line', cmd => {
        if (cmd !== 'continue') return;
        const data = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
        if (data.op === 'detect') {
          assert.equal(data.durationMs, 3000);
          assert.equal(data.words.length, 1);
          console.log(JSON.stringify({ candidates: [{index:0},{index:0}], sampleTimes: plan }));
        } else {
          assert.deepEqual(data.sampleTimes, plan);
          console.log(JSON.stringify(typeof data.video === 'object' ? {retryFullVideo:true} :
            { changes: [], frames: 3, ocrFrames: 0, modelDecisions: 0, unchangedOnScreen: 0 }));
        }
      });`;
    return spawn(process.execPath, ['-e', script, join(dir, 'visual-input.json')], options);
  });
  t.after(() => reviewer.close());
  const result = await reviewer.review([{ startMs: 500, endMs: 2000, text: '原句。' }], [{ text: '原句' }]);
  assert.deepEqual(requests, [[1000, 1250, 1500], null]);
  assert.equal(result.frames, 3);
  assert.equal(result.reason, undefined);
});

test('local proofreading regressions cover captions, matching and model vetoes', t => {
  const config = existsSync('.env') ? parseEnv(readFileSync('.env', 'utf8')) : {};
  const configured = process.env.YUQU_ASR_PYTHON || config.YUQU_ASR_PYTHON;
  const binary = configured && existsSync(configured) ? configured : process.platform === 'win32' ? 'python' : 'python3';
  const options = { encoding: 'utf8', windowsHide: true, timeout: 20000 };
  const probe = spawnSync(binary, ['-c', 'import importlib.util, sys; sys.exit(0 if importlib.util.find_spec("pypinyin") else 77)'], options);
  if (probe.error?.code === 'ENOENT' || probe.status === 77) return t.skip('Local ASR Python with pypinyin is optional');
  assert.equal(probe.status, 0, probe.stderr);
  const path = join('workers','transcription');
  const run = spawnSync(binary, ['-B', '-m', 'unittest', 'discover', '-s', path, '-p', 'test_visual_review.py'], options);
  assert.equal(run.status, 0, run.stderr);
});
