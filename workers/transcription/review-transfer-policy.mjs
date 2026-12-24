// Forecast from the latest four published chunks. Silent/cached chunks contribute
// processing time and zero network demand. The policy never opens a connection.
const HISTORY = 4;
const MIN_SAMPLE_BYTES = 64 * 1024;
const FULL_TRANSFER_BUDGET_MS = 240_000; // Leave headroom inside the five-minute request deadline.

export function createReviewTransferPolicy(durationMs) {
  const chunks = [];
  let pending = { bytes: 0, requestMs: 0, bodyMs: 0, requests: 0 };
  let published = 0;

  function observeRange({ bytes, requestMs, bodyMs }) {
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || !Number.isFinite(requestMs) ||
        !Number.isFinite(bodyMs) || bodyMs <= 0 || requestMs <= 0) return;
    pending.bytes += bytes;
    pending.requestMs += requestMs;
    pending.bodyMs += Math.min(bodyMs, requestMs);
    pending.requests++;
  }

  // Called only after durable publication. An episode resumed mid-way learns
  // from chunks actually observed by this worker, using the real remaining time.
  function afterPublish({ startMs, endMs, elapsedMs, rangeWaitMs, totalBytes }) {
    const sample = pending;
    pending = { bytes: 0, requestMs: 0, bodyMs: 0, requests: 0 };
    const span = endMs - startMs;
    if (![span, elapsedMs, rangeWaitMs, durationMs].every(Number.isFinite) || span <= 0 ||
        elapsedMs < 0 || rangeWaitMs < 0 || startMs < 0 || endMs > durationMs) return { background: false };
    const computeMs = Math.max(0, elapsedMs - rangeWaitMs);
    chunks.push({ ...sample, span, first: published++ === 0, computeMs });
    if (chunks.length > HISTORY) chunks.shift();
    const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0);
    const bytes = sum(chunks, 'bytes');
    const remaining = durationMs - endMs;
    const observedSpan = sum(chunks, 'span');
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 || bytes < MIN_SAMPLE_BYTES ||
        remaining < 2 * observedSpan / chunks.length) return { background: false };

    const body = sum(chunks, 'bodyMs'), wait = sum(chunks, 'requestMs');
    const overhead = (wait - body) / sum(chunks, 'requests');
    // A new GET starts from zero. Subtract request setup/retries when estimating
    // body throughput, but charge one average setup for the complete transfer.
    const estimatedFullMs = overhead + totalBytes * body / bytes;
    const estimatedSparseWaitMs = remaining * wait / observedSpan;
    // First publication includes model startup. Until steady-state time exists,
    // budget at most half a millisecond of parallel work per millisecond of audio.
    const warm = chunks.filter(row => !row.first);
    const computeRatio = warm.length ? sum(warm, 'computeMs') / sum(warm, 'span') : Math.min(0.5, computeMs / span);
    const estimatedComputeMs = remaining * computeRatio;
    const exposedWait = Math.max(0, estimatedFullMs - 0.75 * estimatedComputeMs);
    // Reserve a quarter of compute time for variability. Spend at most four
    // seconds of speculative transfer for each second of foreground wait saved.
    const background = estimatedFullMs <= FULL_TRANSFER_BUDGET_MS &&
      estimatedSparseWaitMs - exposedWait >= Math.max(2000, 0.25 * estimatedFullMs);
    return { background, estimatedFullMs, estimatedSparseWaitMs, estimatedComputeMs };
  }

  return { observeRange, afterPublish };
}
