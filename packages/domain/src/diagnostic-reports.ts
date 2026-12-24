import { MAX_DURATION_MS } from './media-limits.ts';
import type { Pool } from 'pg';
import type { AccountSession } from '@yuqu/contracts';
import { requireSession } from './auth.ts';
import { transaction } from './database.ts';
import { AppError } from './errors.ts';
import { authorizedMedia } from './library.ts';
import { integer, invalid, object, uuid } from './validation.ts';

const playbackEvents = new Set(['play', 'pause', 'buffer_start', 'buffer_end', 'seek', 'seek_done',
  'error', 'retry', 'resumed', 'foreground', 'background']);

function fields(input: unknown, allowed: string[]) {
  const value = object(input);
  if (Object.keys(value).some(key => !allowed.includes(key))) throw invalid('诊断报告包含不支持的字段。');
  return value;
}

export function parseDiagnosticReport(input: unknown) {
  const value = fields(input, ['reportId', 'kind', 'mediaVersionId', 'jobId', 'appVersion', 'sdkApi', 'events']);
  const reportId = uuid(value.reportId);
  const { kind, mediaVersionId } = value;
  if (kind !== 'playback' && kind !== 'transcription') throw invalid();
  if (typeof mediaVersionId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(mediaVersionId)) throw invalid();
  const jobId = kind === 'transcription' ? uuid(value.jobId) : null;
  if (kind === 'playback' && value.jobId !== undefined) throw invalid();
  const appVersion = value.appVersion;
  if (appVersion !== undefined && (typeof appVersion !== 'string' || !/^\d{1,5}(\.\d{1,5}){1,3}$/.test(appVersion))) throw invalid();
  const sdkApi = value.sdkApi === undefined ? null : integer(value.sdkApi, 1, 1000);
  if (!Array.isArray(value.events) || value.events.length < 1 || value.events.length > 20 ||
      (kind === 'transcription' && value.events.length !== 1)) throw invalid();
  let lastTime = 0;
  const events = Array.from(value.events, (entry: unknown) => {
    const event = fields(entry, ['type', 'atMs', 'positionMs', 'code', 'attempts']);
    const type = event.type;
    if (typeof type !== 'string' || (kind === 'playback' ? !playbackEvents.has(type) : type !== 'transcript_failed')) throw invalid();
    const atMs = integer(event.atMs, lastTime, 8640000000000000);
    lastTime = atMs;
    const positionMs = integer(event.positionMs, 0, MAX_DURATION_MS);
    if ((event.code !== undefined && type !== 'error') || (event.attempts !== undefined && type !== 'transcript_failed')) throw invalid();
    return { type, atMs, positionMs,
      ...(event.code === undefined ? {} : { code: integer(event.code, 0, 2147483647) }),
      ...(event.attempts === undefined ? {} : { attempts: integer(event.attempts, 0, 3) }) };
  });
  if (kind === 'playback' && !events.some(event => event.type === 'error')) throw invalid('缺少播放故障记录。');
  return { reportId, kind, mediaVersionId, jobId, appVersion: appVersion ?? null, sdkApi, events };
}

function idConflict() {
  return new AppError(409, 'DIAGNOSTIC_ID_CONFLICT', '报告编号与已有提交冲突，请重新预览。');
}

export async function submitDiagnosticReport(pool: Pool, account: AccountSession, input: unknown): Promise<{ reportId: string }> {
  const { reportId, kind, mediaVersionId, jobId, appVersion, sdkApi, events } = parseDiagnosticReport(input);
  const userId = account.user.id;
  const values = [reportId, userId, kind, mediaVersionId, jobId, appVersion, sdkApi, JSON.stringify(events)];
  return transaction(pool, async db => {
    await requireSession(db, account);
    // This also serializes the rolling limit across devices and media deletion.
    await db.query('SELECT id FROM yuqu.users WHERE id=$1 FOR NO KEY UPDATE', [userId]);
    await authorizedMedia(db, account, mediaVersionId);
    if (jobId) {
      const job = await db.query('SELECT id FROM yuqu.transcript_jobs WHERE id=$1 AND media_version_id=$2 AND user_id=$3 FOR KEY SHARE',
        [jobId, mediaVersionId, userId]);
      if (!job.rowCount) throw new AppError(404, 'TRANSCRIPT_NOT_FOUND', '该音频没有对应的转写任务。');
    }
    const previous = (await db.query(`SELECT kind=$3 AND media_version_id=$4
      AND job_id IS NOT DISTINCT FROM $5 AND app_version IS NOT DISTINCT FROM $6
      AND sdk_api IS NOT DISTINCT FROM $7 AND events=$8 AS matches
      FROM yuqu.diagnostic_reports WHERE id=$1 AND user_id=$2 FOR KEY SHARE`, values)).rows[0];
    if (previous) {
      if (!previous.matches) throw idConflict();
      return { reportId };
    }
    const { rows: [usage] } = await db.query(`SELECT count(*)::integer AS reports,
      ceil(extract(epoch FROM min(created_at) + interval '24 hours' - now()))::integer AS retry_after
      FROM yuqu.diagnostic_submissions WHERE user_id=$1 AND created_at>now()-interval '24 hours'`, [userId]);
    if (usage.reports >= 10) throw new AppError(429, 'DIAGNOSTIC_RATE_LIMIT', '过去 24 小时的诊断报告已达上限。', undefined, Math.max(1, usage.retry_after));
    const inserted = await db.query(`INSERT INTO yuqu.diagnostic_reports(id,user_id,kind,media_version_id,job_id,app_version,sdk_api,events)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING`, values);
    if (!inserted.rowCount) throw idConflict();
    await db.query('INSERT INTO yuqu.diagnostic_submissions(user_id) VALUES ($1)', [userId]);
    return { reportId };
  });
}

export async function purgeExpiredDiagnosticReports(pool: Pool): Promise<void> {
  await transaction(pool, async db => {
    await db.query("DELETE FROM yuqu.diagnostic_reports WHERE created_at <= now() - interval '14 days'");
    await db.query("DELETE FROM yuqu.diagnostic_submissions WHERE created_at <= now() - interval '24 hours'");
  });
}
