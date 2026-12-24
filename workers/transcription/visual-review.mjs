import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

// The helper owns its decoders via ParentPipe. Closing stdin on abort or parent
// exit stops in-flight inference and any frame/OCR children.
export function createVisualReviewer({ title, titleFile, durationMs, settings, workDirectory, signal, getVideo, attachChild }, spawnChild = spawn) {
  const modelDir = settings.YUQU_VISUAL_MODEL_DIR || join(dirname(settings.YUQU_ASR_MODEL_DIR), 'visual-review');
  const input = join(workDirectory, 'visual-input.json');
  let child, exited, pending, started, disabled, closing = false, previous = '';
  if (process.platform !== 'win32') disabled = 'ocr_unavailable';
  if (!isAbsolute(modelDir) || !existsSync(join(modelDir, 'config.json'))) disabled = 'model_unavailable';
  async function close() {
    closing = true;
    await started;
    if (child) {
      child.stdin.end();
      const kill = setTimeout(() => {
        if (process.platform === 'win32' && child.pid) {
          const taskkill = join(process.env.SystemRoot || 'C:/Windows', 'System32', 'taskkill.exe');
          execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 },
            () => { if (child.exitCode === null) child.kill(); });
        } else child.kill('SIGKILL');
      }, 5000);
      try { await exited; } finally { clearTimeout(kill); }
    }
    signal?.removeEventListener('abort', onAbort);
  }
  const onAbort = () => { if (child) child.stdin.destroy(); };
  signal?.addEventListener('abort', onAbort, { once: true });
  async function start() {
    const allowed = new Set(['path', 'systemroot', 'windir', 'temp', 'tmp', 'userprofile', 'localappdata',
      'appdata', 'programdata', 'programfiles', 'programfiles(x86)', 'systemdrive', 'number_of_processors',
      'processor_architecture', 'cuda_path', 'cuda_path_v12_8', 'cuda_visible_devices']);
    const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.has(name.toLowerCase())));
    child = spawnChild(settings.YUQU_ASR_PYTHON, [fileURLToPath(new URL('./visual_review.py', import.meta.url)),
      '--model', modelDir, '--directory', workDirectory, '--ffmpeg', settings.YUQU_ASR_FFMPEG,
      ...(titleFile ? ['--context-title-file', titleFile] : [])], {
      env: { ...environment, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', HF_HUB_OFFLINE: '1',
        HF_HUB_DISABLE_IMPLICIT_TOKEN: '1', TOKENIZERS_PARALLELISM: 'false' },
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true
    });
    exited = new Promise(resolve => child.once('close', resolve));
    const fail = () => { pending?.reject(new Error('visual_worker_unavailable')); pending = undefined; };
    child.once('error', fail); child.once('close', fail); child.stdin.on('error', fail);
    createInterface({ input: child.stdout }).on('line', line => {
      if (!pending) return;
      const response = pending; pending = undefined;
      try {
        if (Buffer.byteLength(line) > 32768) throw new Error();
        const result = JSON.parse(line);
        if (result.error) throw new Error();
        response.resolve(result);
      } catch { response.reject(new Error('visual_worker_unavailable')); }
    });
    if (child.pid) await attachChild?.(child.pid);
    signal?.throwIfAborted();
    if (!closing) child.stdin.write('start\n');
  }
  function prepare() {
    if (!started && !disabled && !closing && !signal?.aborted) {
      // CPU model and frozen glossary can load while ASR prepares its first window.
      started = start().catch(() => {
        disabled = 'visual_worker_unavailable';
        child?.stdin.destroy();
      });
    }
    return started;
  }
  async function request(data) {
    signal?.throwIfAborted();
    await writeFile(input, JSON.stringify(data), { mode: 0o600 });
    signal?.throwIfAborted();
    if (child.exitCode !== null || child.signalCode !== null || child.stdin.destroyed) throw new Error('visual_worker_unavailable');
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        pending = { resolve, reject };
        timer = setTimeout(() => { child.stdin.destroy(); reject(new Error('visual_timeout')); }, 90000);
        child.stdin.write('continue\n');
      });
    } finally { clearTimeout(timer); pending = undefined; }
  }
  async function review(segments, words = []) {
    const result = { segments, changes: [], candidates: 0, frames: 0, ocrFrames: 0, modelDecisions: 0, unchangedOnScreen: 0 };
    if (!segments.length) return result;
    await prepare();
    signal?.throwIfAborted();
    if (disabled) return { ...result, reason: disabled };
    try {
      const ctx = { title, previous, segments };
      previous = segments.at(-1).text.slice(-160);
      const { candidates, sampleTimes } = await request({ op: 'detect', ...ctx, words, durationMs });
      result.candidates = candidates.length;
      if (!candidates.length) return result;
      const times = [...new Set(sampleTimes.flat())].sort((a, b) => a - b);
      if (!times.length) return { ...result, reason: 'frame_unavailable' };
      const video = await getVideo(times);
      if (!video) return { ...result, reason: 'video_unavailable' };
      const proof = { op: 'verify', ...ctx, candidates, sampleTimes };
      let verified = await request({ ...proof, video });
      if (verified.retryFullVideo) {
        const full = await getVideo(null);
        if (!full) return { ...result, reason: 'video_unavailable' };
        verified = await request({ ...proof, video: full });
      }
      result.frames = verified.frames;
      result.ocrFrames = verified.ocrFrames;
      result.modelDecisions = verified.modelDecisions;
      result.unchangedOnScreen = verified.unchangedOnScreen;
      if (verified.reason) result.reason = verified.reason;
      // One decision per location. Apply from the right, preserving ASR's
      // original offsets, segment identifiers, flags and timing.
      const updated = segments.map(item => ({ ...item }));
      const changes = verified.changes.sort((a, b) => a.index - b.index || b.offset - a.offset);
      for (const { index, offset, from, to, atMs } of changes) {
        const segment = updated[index];
        if (!segment || !Number.isInteger(offset) || offset < 0 || typeof from !== 'string' || !from ||
            typeof to !== 'string' || !to || to.length > 20 || from === to ||
            !Number.isInteger(atMs) || atMs < segment.startMs || atMs > segment.endMs ||
            segment.text.slice(offset, offset + from.length) !== from) continue;
        segment.text = segment.text.slice(0,offset) + to + segment.text.slice(offset + from.length);
        result.changes.push({ index, from, to, atMs });
      }
      result.segments = updated;
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      disabled = error?.message === 'visual_timeout' ? 'visual_timeout' : 'visual_worker_unavailable';
      await close();
      return { ...result, reason: disabled };
    }
  }
  return { prepare, review, close };
}
