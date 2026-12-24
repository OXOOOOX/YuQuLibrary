import { MAX_DURATION_MS } from './media-limits.ts';
export const TRANSCRIPT_CHUNK_MS = 30000;
export const MAX_TRANSCRIPT_CHUNKS = Math.ceil(MAX_DURATION_MS / TRANSCRIPT_CHUNK_MS);
export interface BilibiliReviewSource { bvid: string; cid: number; page: number }

export function bilibiliReviewSource(input: unknown): BilibiliReviewSource | null {
  const value = input as Partial<BilibiliReviewSource> | null;
  if (!value || typeof value.bvid !== 'string' || !/^BV[0-9A-Za-z]{10}$/.test(value.bvid) ||
      typeof value.cid !== 'number' || !Number.isSafeInteger(value.cid) || value.cid < 1 ||
      typeof value.page !== 'number' || !Number.isInteger(value.page) || value.page < 1 || value.page > 100) return null;
  return { bvid: value.bvid, cid: value.cid, page: value.page };
}

/** Use the episode title as vocabulary. URLs, template markers and opaque filenames give no useful spelling hints. */
export function transcriptContextTitle(title: string): string | null {
  const plain = title.normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ')
    .replace(/(?:[a-z][a-z\d+.-]*:\/\/|www\.)\S+/giu, ' ')
    .replace(/<[^>]*>|[<>]/gu, ' ')
    .replace(/\s+/gu, ' ').trim();
  const shortened = Array.from(plain).slice(0, 300).join('').trimEnd();
  const stem = shortened.replace(/(?:\s*\.(?:aac|m4a|mp3|mp4|ogg|opus|wav|flac))+$/iu, '').trimEnd();
  if (!/\p{L}/u.test(stem) || /^(?:导入音频|未命名单集|未命名|音频|audio)$/iu.test(stem) ||
      /^[\da-f-]{16,}$/iu.test(stem)) return null;
  return stem;
}
