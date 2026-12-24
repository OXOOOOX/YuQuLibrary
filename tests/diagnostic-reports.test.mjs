import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { parseDiagnosticReport } from '../packages/domain/src/diagnostic-reports.ts';

const event = { type: 'error', atMs: 1795010400000, positionMs: 373785, code: 5400103 };
const report = { reportId: randomUUID(), kind: 'playback', mediaVersionId: 'fixture-pcm-v1', events: [event] };
const failed = { type: 'transcript_failed', atMs: event.atMs, positionMs: 0, attempts: 3 };

test('diagnostics accept only structured playback or failed transcription events', () => {
  const playback = { ...report, appVersion: '0.1.0', sdkApi: 26, events: [
    { type: 'play', atMs: event.atMs - 1, positionMs: 0 }, event, { type: 'retry', atMs: event.atMs, positionMs: event.positionMs }] };
  assert.deepEqual(parseDiagnosticReport(playback), { ...playback, jobId: null });
  const transcript = { ...report, kind: 'transcription', jobId: randomUUID(), events: [failed] };
  assert.deepEqual(parseDiagnosticReport(transcript), { ...transcript, appVersion: null, sdkApi: null });
  for (const changes of [
    { message: 'native error text' }, { events: [{ ...event, url: 'private.url' }] }, { appVersion: '私人设备' },
    { sdkApi: '26' }, { kind: 'logs' }, { reportId: 'report' }, { mediaVersionId: 'https://example.com/audio' },
    { events: [] }, { events: Array(21).fill(event) }, { events: [{ ...event, type: 'unknown' }] },
    { events: [event, { ...event, atMs: event.atMs - 1 }] }, { events: [{ ...event, atMs: -1 }] },
    { events: [{ ...event, positionMs: 43200001 }] }, { events: [{ ...event, code: 'token' }] },
    { events: [{ ...event, attempts: 1 }] }, { events: [{ type: 'play', atMs: event.atMs, positionMs: 0 }] },
    { events: [event, { ...event, type: 'play' }] }, { events: [event, failed] }, { jobId: randomUUID() },
    { kind: 'transcription', events: [failed] }, { ...transcript, events: [event] },
    { ...transcript, events: [failed, failed] }, { ...transcript, events: [{ ...failed, attempts: 4 }] }
  ]) {
    assert.throws(() => parseDiagnosticReport({ ...report, ...changes }), { code: 'INVALID_INPUT' });
  }
});
