import { MAX_DURATION_MS } from './media-limits.ts';
import { readBilibiliJson } from './bilibili.ts';
import { openRemote, sourceUrl } from './remote.ts';
import type { StoredSegment } from './transcript-sentences.ts';

type ObjectValue = Record<string, unknown>;
type SubtitleSource = 'bilibili-subtitle' | 'bilibili-ai-subtitle';
export interface BilibiliSubtitles {
  source: SubtitleSource;
  language: string;
  segments: StoredSegment[];
}
interface EpisodePart { bvid: string; cid: number; durationMs: number; page?: number }
interface Track { url: string; language: string; native: boolean; source: SubtitleSource }

const subtitleHosts = new Set(['subtitle.bilibili.com', 'aisubtitle.hdslb.com', 'i0.hdslb.com', 'i1.hdslb.com', 'i2.hdslb.com']);
const obj = (value: unknown): ObjectValue | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as ObjectValue : undefined;
function baseLanguage(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(value)) return;
  try {
    const lang = new Intl.Locale(value).language;
    return lang && !['und', 'mul', 'zxx'].includes(lang) ? lang : undefined;
  } catch { return; }
}

function subtitleUrl(value: string): string {
  const url = sourceUrl(value.startsWith('//') ? 'https:' + value : value);
  if (url.protocol !== 'https:' || !subtitleHosts.has(url.hostname) ||
      (url.hostname !== 'subtitle.bilibili.com' && !/^\/bfs\/(?:ai_subtitle|subtitle)\//.test(url.pathname))) {
    throw new Error('Unsupported subtitle address');
  }
  return url.href;
}

function tracksForPart(payload: unknown, part: EpisodePart): Track[] {
  const envelope = obj(payload), data = obj(envelope?.data), subtitle = obj(data?.subtitle);
  if (envelope?.code !== 0 || data?.bvid !== part.bvid || data?.cid !== part.cid ||
      (part.page !== undefined && data.page_no !== undefined && data.page_no !== part.page) ||
      (data.need_login_subtitle && data.need_login_subtitle !== '0') || !Array.isArray(subtitle?.subtitles)) return [];
  const spoken = baseLanguage(data.asr_language);
  const tracks: Track[] = [];
  for (const value of subtitle.subtitles.slice(0, 64)) {
    const row = obj(value);
    if (!row || typeof row.lan !== 'string' || typeof row.subtitle_url !== 'string' || !row.subtitle_url) continue;
    const language = row.lan.replace(/^ai-/i, '');
    const lang = baseLanguage(language), origin = baseLanguage(row.source_lan);
    if (!lang || (spoken && lang !== spoken) || (origin && lang !== origin) ||
        /翻[译譯]|机翻|機翻|translat/i.test(String(row.lan_doc)) || row.is_original === false ||
        row.is_translation === true || row.is_translation === 1) continue;
    // Bilibili labels its generated tracks with ai-* and/or type 1. An unmarked track
    // is labelled as platform captions, without attributing it to a human author.
    const ai = /^ai-/i.test(row.lan) || row.type === 1 || row.ai_status === 2 || /(?:^|\W)ai(?:\W|$)|自动生成|自動生成/i.test(String(row.lan_doc));
    const declaredNative = spoken === lang || origin === lang || row.is_original === true;
    // The meaning of nonzero AI subtypes is not stable across player versions. Keep one
    // when the player independently identifies the language as original.
    if ((ai && !declaredNative && row.ai_type !== undefined && row.ai_type !== 0) ||
        (row.type !== undefined && row.type !== 0 && row.type !== 1)) continue;
    try {
      const url = subtitleUrl(row.subtitle_url);
      const native = declaredNative || (ai && row.ai_type === 0);
      if (!tracks.some(t => t.url === url)) tracks.push({ url, language, native, source: ai ? 'bilibili-ai-subtitle' : 'bilibili-subtitle' });
    } catch { /* Untrusted or unsupported track. Try the other listed captions. */ }
  }
  // If the player doesn't disclose the spoken language, multiple competing languages need
  // explicit native-track evidence. A single-language listing can be retained as platform captions.
  const labelled = tracks.filter(t => t.native);
  const languages = new Set((labelled.length ? labelled : tracks).map(t => baseLanguage(t.language)));
  if (languages.size !== 1) return [];
  return tracks.filter(t => languages.has(baseLanguage(t.language)))
    .sort((a, b) => Number(a.source === 'bilibili-ai-subtitle') - Number(b.source === 'bilibili-ai-subtitle'));
}

function subtitleSegments(payload: unknown, durationMs: number, language: string): StoredSegment[] | null {
  const body = obj(payload)?.body;
  if (!Array.isArray(body) || body.length === 0 || body.length > 20_000) return null;
  const segments: StoredSegment[] = [];
  let coveredMs = 0, lastEnd = 0, characters = 0, hasLanguageText = false;
  let chunk = -1, cueCount = 0, encodedTextBytes = 0;
  const textPattern = baseLanguage(language) === 'zh' ? /\p{Script=Han}/u : /\p{Letter}/u;
  for (const value of body) {
    const line = obj(value);
    if (typeof line?.from !== 'number' || typeof line.to !== 'number' || typeof line.content !== 'string') return null;
    const startMs = Math.round(line.from * 1000), endMs = Math.round(line.to * 1000);
    const text = line.content.replace(/\s+/gu, ' ').trim();
    if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 ||
        endMs <= startMs || endMs > durationMs || startMs < (segments.at(-1)?.startMs ?? 0) ||
        !text || text.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) return null;
    const ownerChunk = Math.floor(startMs / 30_000);
    if (ownerChunk !== chunk) { chunk = ownerChunk; cueCount = 0; encodedTextBytes = 0; }
    cueCount++;
    encodedTextBytes += Buffer.byteLength(JSON.stringify(text));
    // A Harmony page holds five chunks in a 256 KiB response, including cue IDs/timestamps.
    if (cueCount > 100 || encodedTextBytes > 32 * 1024) return null;
    // A captions track covering only one part of a lecture must not replace its complete transcript.
    if (startMs - lastEnd > Math.max(20_000, Math.min(120_000, durationMs * 0.15))) return null;
    coveredMs += Math.max(0, endMs - Math.max(lastEnd, startMs));
    lastEnd = Math.max(lastEnd, endMs);
    characters += text.length;
    hasLanguageText ||= textPattern.test(text);
    segments.push({ startMs, endMs, text });
  }
  const margin = Math.max(5_000, Math.min(60_000, durationMs * 0.10));
  if (!hasLanguageText || segments[0].startMs > margin || durationMs - lastEnd > margin ||
      coveredMs < durationMs * 0.45 || characters < durationMs / 3000) return null;
  return segments;
}

async function trackBody(url: string, signal: AbortSignal, transport: typeof openRemote) {
  for (let hop = 0; hop < 5; hop++) {
    const response = await transport(subtitleUrl(url), signal, { redirect: 'manual' });
    if (response.statusCode === 200) return readBilibiliJson(response, signal);
    try {
      if (![301, 302, 303, 307, 308].includes(response.statusCode ?? 0) || !response.headers.location) return null;
      url = new URL(response.headers.location, url).href;
    } finally { response.destroy(); }
  }
  return null;
}

/** Optional evidence for an already accepted public audio import. Network/quality failures fall back to ASR. */
export async function readBilibiliSubtitles(part: EpisodePart, signal: AbortSignal, transport = openRemote): Promise<BilibiliSubtitles | null> {
  signal.throwIfAborted();
  if (!/^BV[0-9A-Za-z]{10}$/.test(part.bvid) || !Number.isSafeInteger(part.cid) || part.cid <= 0 ||
      !Number.isSafeInteger(part.durationMs) || part.durationMs <= 0 || part.durationMs > MAX_DURATION_MS) return null;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  try {
    const url = new URL('https://api.bilibili.com/x/player/wbi/v2');
    url.searchParams.set('bvid', part.bvid);
    url.searchParams.set('cid', String(part.cid));
    const response = await transport(url.href, bounded, { redirect: 'manual' });
    if (response.statusCode !== 200) { response.destroy(); return null; }
    const tracks = tracksForPart(await readBilibiliJson(response, bounded), part);
    for (const track of tracks.slice(0, 4)) {
      bounded.throwIfAborted();
      try {
        const segments = subtitleSegments(await trackBody(track.url, bounded, transport), part.durationMs, track.language);
        if (segments) return { source: track.source, language: track.language, segments };
      } catch { bounded.throwIfAborted(); }
    }
  } catch { signal.throwIfAborted(); }
  return null;
}
