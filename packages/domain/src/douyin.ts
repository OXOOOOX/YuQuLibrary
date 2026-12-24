import { AppError } from './errors.ts';
import { douyinAudioUrl, openDouyinPlayer, openRemote, readRemoteJson, sourceUrl } from './remote.ts';
import { MAX_IMPORT_BYTES, MAX_DURATION_MS } from './media-limits.ts';

type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const invalid = () => new AppError(400, 'DOUYIN_URL_INVALID', '请粘贴抖音公开视频的 HTTPS 链接或完整分享文本。');
const unavailable = () => new AppError(400, 'DOUYIN_UNAVAILABLE', '抖音暂未返回可用的作品信息，请检查链接或稍后重试。');
const restricted = () => new AppError(400, 'DOUYIN_RESTRICTED', '只支持无需登录、无需付费且允许公开播放的抖音普通视频。');

export function isDouyinUrl(value: string): boolean {
  try { return /(?:^|\.)(?:ies)?douyin\.com\.?$/.test(new URL(value).hostname); } catch { return false; }
}

export function parseDouyinUrl(value: string) {
  const url = sourceUrl(value);
  if (url.protocol !== 'https:') throw invalid();
  if (url.hostname === 'v.douyin.com' && /^\/[\w-]{1,80}\/?$/.test(url.pathname)) {
    return { url: url.origin + url.pathname, itemId: null };
  }
  const full = ['douyin.com', 'www.douyin.com', 'm.douyin.com'].includes(url.hostname);
  const share = ['www.iesdouyin.com', 'iesdouyin.com'].includes(url.hostname);
  const match = /^\/(share\/)?video\/([1-9]\d{15,19})\/?$/.exec(url.pathname);
  if (!match || !(full || (share && match[1]))) throw invalid();
  return { url: `https://www.douyin.com/video/${match[2]}`, itemId: match[2] };
}

export async function resolveDouyinSource(value: string, signal: AbortSignal, open = openRemote) {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  let current = parseDouyinUrl(value);
  const visited = new Set<string>();
  while (!current.itemId) {
    bounded.throwIfAborted();
    if (visited.size >= 5 || visited.has(current.url)) throw invalid();
    visited.add(current.url);
    const response = await open(current.url, bounded, { redirect: 'manual' });
    try {
      bounded.throwIfAborted();
      const location = response.headers.location;
      if (!location || ![301, 302, 303, 307, 308].includes(response.statusCode ?? 0)) throw invalid();
      const target = URL.parse(location, current.url);
      if (!target) throw invalid();
      current = parseDouyinUrl(target.href);
    } finally { response.destroy(); }
  }
  return { url: current.url, itemId: current.itemId };
}

function selectTrack(video: RecordValue) {
  const tracks = Array.isArray(video.bit_rate_audio) ? video.bit_rate_audio : [];
  const candidates = tracks.flatMap(raw => {
    const meta = object(object(raw)?.audio_meta), urls = object(meta?.url_list);
    if (meta?.media_type !== 'audio' || meta.format !== 'dash' || !positive(meta.bitrate) ||
        !positive(meta.size) || meta.size > MAX_IMPORT_BYTES || !urls) return [];
    const addresses = [urls.main_url, urls.backup_url, urls.fallback_url].flatMap(address => {
      if (typeof address !== 'string') return [];
      try { return [douyinAudioUrl(address)]; } catch { return []; }
    });
    const [audioUrl, backupUrl] = new Set(addresses);
    return audioUrl ? [{ audioUrl, backupUrl, bitrate: meta.bitrate, byteSize: meta.size }] : [];
  });
  const selected = candidates.sort((first, second) => second.bitrate - first.bitrate)[0];
  if (!selected) throw new AppError(400, 'DOUYIN_AUDIO_UNAVAILABLE', '该抖音作品没有可用的独立音轨，或音轨超过 1 GiB。');
  return selected;
}

export async function resolveDouyinAudio(value: string, signal: AbortSignal, open = openRemote, player = openDouyinPlayer) {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  try {
    const source = await resolveDouyinSource(value, bounded, open);
    const request = async (action: 'permission' | 'detail') =>
      object(await readRemoteJson(await player(source.itemId, action, bounded), bounded, unavailable));
    const permission = await request('permission');
    if (permission?.auth_result !== true) throw restricted();
    const result = await request('detail');
    const item = object(result?.aweme_detail), video = object(item?.video), status = object(item?.status);
    if (result?.status_code !== 0 || !item || item.aweme_id !== source.itemId || !video || !status) throw unavailable();
    const paid = object(item.series_paid_info);
    if (item.aweme_type !== 0 || item.pc_need_login !== false || item.is_pay || item.is_preview ||
        paid?.item_price || paid?.series_paid_status || status.private_status !== 0 || status.is_delete !== false ||
        status.is_prohibited !== false || status.part_see || status.in_reviewing || status.allow_share !== true) throw restricted();
    const durationMs = video.duration;
    if (!positive(durationMs) || (item.duration !== undefined && item.duration !== durationMs)) throw unavailable();
    if (durationMs > MAX_DURATION_MS) throw new AppError(400, 'IMPORT_DURATION_EXCEEDED', '单集内容暂不能超过 12 小时。');
    const title = [item.item_title, item.desc].find((text): text is string => typeof text === 'string' && !!text.trim());
    const author = object(item.author)?.nickname;
    if (!title) throw unavailable();
    return { ...source, ...selectTrack(video), durationMs, title: title.trim().slice(0, 300),
      author: typeof author === 'string' ? author.trim().slice(0, 80) : '' };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof AppError) throw error;
    throw unavailable();
  }
}
