import { spawn, execFile } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTranscriptionWorkspace } from './workspace.mjs';
import { claimTranscript, renewTranscript, saveTranscriptChunk, completeTranscript, failTranscript, validateTranscriptChunk } from '../../packages/domain/src/transcripts.ts';
import { createReviewVideoSource } from './review-video-windows.mjs';
import { createVisualReviewer } from './visual-review.mjs';
import {
  createInferenceDiagnosticCollector,
  safeDiagnosticForError,
  safeInferenceFailure,
} from './inference-diagnostics.mjs';

export function inferenceSettings() {
  const names = ['YUQU_ASR_PYTHON', 'YUQU_ASR_MODEL_DIR', 'YUQU_ASR_ALIGNER_DIR', 'YUQU_ASR_FFMPEG', 'MEDIA_STORAGE_DIR'];
  const paths = {};
  for (const name of names) {
    const value = process.env[name];
    if (!value || !isAbsolute(value) || !existsSync(value)) throw new Error(`Missing local transcription setting: ${name}`);
    paths[name] = value;
  }
  if (process.env.YUQU_VISUAL_MODEL_DIR && isAbsolute(process.env.YUQU_VISUAL_MODEL_DIR)) {
    paths.YUQU_VISUAL_MODEL_DIR = process.env.YUQU_VISUAL_MODEL_DIR;
  }
  return paths;
}
function inferenceEnvironment() {
  const allowed = new Set(['path', 'systemroot', 'windir', 'comspec', 'temp', 'tmp', 'userprofile', 'localappdata',
    'appdata', 'programdata', 'programfiles', 'programfiles(x86)', 'systemdrive', 'number_of_processors',
    'processor_architecture', 'cuda_path', 'cuda_path_v12_8', 'cuda_visible_devices']);
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key.toLowerCase()))),
    PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_IMPLICIT_TOKEN: '1', TOKENIZERS_PARALLELISM: 'false' };
}
export function reviewedChunk(event, result, durationMs) {
  // Aligned words are local frame-location hints. Publish only the durable transcript fields.
  const { index, startMs, endMs, language } = event;
  const base = { index, startMs, endMs, language, model: { ...event.model, visualReview: 'bilibili-v1' },
    ...(event.splitCount ? { splitCount: event.splitCount } : {}), segments: event.segments };
  if (!result.changes.length) return base;
  const segments = result.segments.map((segment, index) => {
    const edits = result.changes.filter(edit => edit.index === index).map(({ from, to, atMs }) => ({ from, to, atMs }));
    return edits.length ? { ...segment, visualEdits: edits } : segment;
  });
  const corrected = { ...base, segments };
  try { validateTranscriptChunk(corrected, durationMs); return corrected; }
  catch { return base; }
}

export async function runEpisode(task, settings, signal, onChunk, spawnChild = spawn) {
  const directory = resolve(settings.MEDIA_STORAGE_DIR), audio = resolve(directory, task.storageKey);
  const childPath = relative(directory, audio);
  if (!childPath || childPath === '..' || childPath.startsWith(`..${sep}`) || isAbsolute(childPath)) throw new Error('Invalid media storage path');
  const digest = createHash('sha256');
  for await (const block of createReadStream(audio, { signal })) digest.update(block);
  if (digest.digest('hex') !== task.sha256) throw new Error('Media content changed');
  signal.throwIfAborted();
  const workspace = await createTranscriptionWorkspace(directory);
  const workDirectory = workspace.path;
  const video = task.bilibili ? createReviewVideoSource({ ...task.bilibili, durationMs: task.durationMs },
    workDirectory, signal, { onStrategy(detail) {
      console.info(JSON.stringify({ event: 'transcription_video_background', jobId: task.id, ...detail }));
    }, onUnavailable(reason, _retryable, attempt) {
      console.info(JSON.stringify({ event: 'transcription_video_unavailable', jobId: task.id, reason, attempt }));
    } }) : null;
  const titleFile = join(workDirectory, 'context-title.txt');
  const reviewer = task.bilibili ? createVisualReviewer({ title: task.contextTitle ?? '',
    titleFile: task.contextTitle !== undefined ? titleFile : undefined, durationMs: task.durationMs,
    settings, workDirectory, signal, getVideo: video.getVideo, attachChild: pid => workspace.attachChild(pid, 'reviewerPid') }) : null;
  let child;
  try {
    if (task.contextTitle !== undefined) {
      await writeFile(titleFile, task.contextTitle, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      signal.throwIfAborted();
    }
    child = spawnChild(settings.YUQU_ASR_PYTHON, [fileURLToPath(new URL('./episode.py', import.meta.url)),
    '--audio', audio, '--model-path', settings.YUQU_ASR_MODEL_DIR, '--aligner-path', settings.YUQU_ASR_ALIGNER_DIR,
    '--manifest', settings.modelManifestPath ?? fileURLToPath(new URL('./model-manifest.json', import.meta.url)), '--ffmpeg-path', settings.YUQU_ASR_FFMPEG,
    '--duration-ms', String(task.durationMs), '--resume-ms', String(task.completedMs), '--work-dir', workDirectory,
    ...(task.contextTitle !== undefined ? ['--context-title-file', titleFile] : []),
    ...(reviewer ? ['--notify-first-speech'] : []),
    ...(settings.diagnosticsPath ? ['--diagnostics', settings.diagnosticsPath] : []),
    '--pipeline', settings.pipeline ?? task.pipeline ?? 'legacy-v2'],
      { env: inferenceEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  } catch {
    await reviewer?.close();
    await workspace.remove();
    throw safeInferenceFailure();
  }
  // Model progress and exceptions can include local paths or transcript text. Do not publish them.
  const stderr = createInferenceDiagnosticCollector();
  child.stderr.on('data', block => stderr.push(block));
  child.stdin.on('error', () => {});
  let ended = false, attached = false, timer, lastEnd = task.completedMs, pending = '', done = false;
  const terminated = new Promise(resolveClose => child.once('close', resolveClose));
  const closed = new Promise((resolveClose, reject) => {
    child.once('error', () => reject(safeInferenceFailure()));
    child.once('close', (code, killed) => {
      ended = true;
      const diagnostic = stderr.finish();
      code === 0 && !killed ? resolveClose() : reject(safeInferenceFailure(diagnostic));
    });
  });
  // Consume a rejected process result even while publication is in flight.
  void closed.catch(() => {});
  let stopping = false;
  const stop = () => {
    if (stopping || ended) return;
    stopping = true;
    if (process.platform === 'win32' && child.pid) {
      execFile(resolve(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:/Windows', 'System32/taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000, env: inferenceEnvironment() },
        () => { if (!ended) child.kill(); });
    } else {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
    }
  };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  const resetDeadline = (ms = 300000) => { clearTimeout(timer); timer = setTimeout(stop, ms); };
  // First chunk includes the sample-count pass, any resume skip and model loading.
  resetDeadline(20 * 60 * 1000);
  try {
    if (child.pid) await workspace.attachChild(child.pid);
    if (settings.modelLease && child.pid) {
      await settings.modelLease.attachChild(child.pid);
      attached = true;
    }
    signal.throwIfAborted();
    // Python must stay idle until its PID is covered by the durable model lock.
    // Test subprocesses can omit the lease, but use the same private handshake.
    if (child.pid && !ended) child.stdin.write('start\n');
    for await (const block of child.stdout.setEncoding('utf8')) {
      pending += block;
      if (Buffer.byteLength(pending) > 65536) throw new Error('Inference output limit exceeded');
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, newline).trim(); pending = pending.slice(newline + 1);
        if (!line) continue;
        let event = JSON.parse(line);
        signal.throwIfAborted();
        if (event.type === 'firstSpeech' && reviewer && !done) {
          reviewer.prepare();
        } else if (event.type === 'chunk' && !done) {
          if (event.startMs !== lastEnd) throw new Error('Inference chunks out of order');
          if (reviewer) {
            // ASR is waiting for its ACK. Video fetch and review have their own deadlines.
            clearTimeout(timer);
            const result = await reviewer.review(event.segments, event.words);
            signal.throwIfAborted();
            resetDeadline();
            event = reviewedChunk(event, result, task.durationMs);
            console.info(JSON.stringify({ event: 'transcription_visual_review', jobId: task.id, chunk: event.index,
              candidates: result.candidates, frames: result.frames, ocrFrames: result.ocrFrames,
              modelDecisions: result.modelDecisions, unchangedOnScreen: result.unchangedOnScreen,
              changes: event.segments.reduce((count, segment) => count + (segment.visualEdits?.length ?? 0), 0),
              ...(result.reason ? { reason: result.reason } : {}) }));
          }
          await onChunk(event);
          signal.throwIfAborted();
          lastEnd = event.endMs;
          resetDeadline();
          child.stdin.write('continue\n');
          video?.afterPublish({ startMs: event.startMs, endMs: event.endMs });
        } else if (event.type === 'done' && !done && event.durationMs === task.durationMs && lastEnd === task.durationMs) {
          done = true;
        } else throw new Error('Unexpected inference event');
      }
    }
    await closed;
    signal.throwIfAborted();
    if (!done || pending.trim()) throw new Error('Incomplete inference output');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    if (!ended) stop();
    await closed.catch(() => {});
    await terminated;
    try {
      if (attached) await settings.modelLease.detachChild(child.pid);
    } finally {
      try { await reviewer?.close(); }
      finally { try { await video?.close(); } finally { await workspace.remove(); } }
    }
  }
}
export async function transcribeOne(pool, settings, stopSignal, execute = runEpisode) {
  const task = await claimTranscript(pool);
  if (!task) return false;
  await processClaimedTask(task, settings, stopSignal, {
    renew: task => renewTranscript(pool, task),
    save: (task, chunk) => saveTranscriptChunk(pool, task, chunk),
    complete: task => completeTranscript(pool, task),
    fail: task => failTranscript(pool, task)
  }, execute);
  return true;
}

export async function processClaimedTask(task, settings, stopSignal, operations, execute = runEpisode) {
  let completed = false;
  const controller = new AbortController();
  const startedAt = Date.now();
  const abort = () => controller.abort();
  stopSignal?.addEventListener('abort', abort, { once: true });
  if (stopSignal?.aborted) abort();
  let renewing = false;
  const heartbeat = setInterval(() => {
    if (renewing) return;
    renewing = true;
    void operations.renew(task).then(ok => { if (!ok) controller.abort(); }, () => controller.abort())
      .finally(() => { renewing = false; });
  }, 15000);
  const limit = setTimeout(abort, Math.max(6 * 3600000, Math.ceil(task.durationMs * 1.5)));
  console.info(JSON.stringify({ event: 'transcription_started', jobId: task.id, resumeMs: task.completedMs }));
  try {
    if (task.completedMs < task.durationMs) {
      await execute(task, settings, controller.signal, async chunk => {
        controller.signal.throwIfAborted();
        if (!await operations.save(task, chunk)) { controller.abort(); throw new Error('Transcript lease lost'); }
        console.info(JSON.stringify({ event: 'transcription_progress', jobId: task.id, completedMs: chunk.endMs, durationMs: task.durationMs }));
      });
    }
    controller.signal.throwIfAborted();
    const ready = await operations.complete(task);
    completed = ready;
    console.info(JSON.stringify({ event: ready ? 'transcription_ready' : 'transcription_superseded', jobId: task.id,
      elapsedMs: Date.now() - startedAt }));
  } catch (error) {
    await operations.fail(task).catch(() => {});
    const diagnostic = safeDiagnosticForError(error, { aborted: controller.signal.aborted });
    operations.diagnostic?.(diagnostic);
    console.warn(JSON.stringify({ event: 'transcription_interrupted', jobId: task.id, aborted: controller.signal.aborted,
      errorCode: diagnostic.code, ...(diagnostic.errorType ? { errorType: diagnostic.errorType } : {}),
      elapsedMs: Date.now() - startedAt }));
  } finally {
    clearInterval(heartbeat); clearTimeout(limit); stopSignal?.removeEventListener('abort', abort);
  }
  return completed;
}
