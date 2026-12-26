import { media } from '@kit.MediaKit';
import { PlaybackCacheDownload } from './PlaybackCache';

class Reader {
  revision: number = 0;
  nextOffset: number = -1;
  start: number = 0;
  clock: number = 0;
  drain: boolean = false;
  seeking: boolean = false;
  lastSent: number = 0;
  headerSent: boolean = false;
  request: media.MediaSourceLoadingRequest;

  constructor(request: media.MediaSourceLoadingRequest) { this.request = request; }
}

// AVPlayer owns decoding and exact seeks, including VBR and end-of-file MP4
// metadata. Only the read-ahead budget uses an estimated byte rate.
export class EpisodeLoader {
  private sequence: number = 0;
  private readers: Map<number, Reader> = new Map<number, Reader>();
  private url: string;
  private cache: PlaybackCacheDownload;
  private durationMs: number;
  private getPosition: () => number;
  private playing: () => boolean;
  private bufferedUntil: number = -1;
  private buffering: boolean = false;
  private preparing: () => boolean;

  constructor(url: string, cache: PlaybackCacheDownload, durationMs: number, getPosition: () => number,
    playing: () => boolean = () => false, preparing: () => boolean = () => false) {
    this.url = url; this.cache = cache; this.durationMs = durationMs; this.getPosition = getPosition;
    this.playing = playing; this.preparing = preparing;
  }

  delegate(): media.MediaSourceLoader {
    return {
      open: (request: media.MediaSourceLoadingRequest): number => {
        if (request.url !== this.url) return -1;
        const id: number = ++this.sequence;
        this.readers.set(id, new Reader(request));
        return id;
      },
      read: (id: number, offset: number, length: number): void => {
        const reader: Reader | undefined = this.readers.get(id);
        if (reader === undefined) return;
        reader.drain = false;
        reader.seeking = false;
        const revision: number = ++reader.revision;
        void this.supply(reader, id, revision, offset, length).catch(() => {
          if (this.live(reader, id, revision)) {
            try { reader.request.finishLoading(id, media.LoadingRequestError.LOADING_ERROR_NOT_READY); }
            catch (_error) { /* This handle has already been retired by the player. */ }
          }
        });
      },
      close: (id: number): void => { this.readers.delete(id); }
    };
  }

  dispose(): void { this.readers.clear(); }

  updateBuffer(remainingMs: number): void {
    this.bufferedUntil = this.getPosition() + Math.max(0, remainingMs);
  }

  setBuffering(active: boolean): void { this.buffering = active; }

  // A seek can wait for the in-progress read to yield before AVPlayer
  // issues the new offset. Let that read reach its next respondData call.
  seek(): void {
    this.bufferedUntil = -1;
    this.readers.forEach((reader: Reader) => { reader.seeking = true; reader.drain = true; });
  }

  seekDone(): void {
    this.readers.forEach((reader: Reader) => { reader.seeking = false; reader.drain = false; });
  }

  private live(reader: Reader, id: number, revision: number): boolean {
    return this.readers.get(id) === reader && reader.revision === revision;
  }

  private async supply(reader: Reader, id: number, revision: number, offset: number, length: number): Promise<void> {
    const size: number = this.cache.size;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size || !Number.isSafeInteger(length) || length < -1) {
      throw new Error('播放范围无效');
    }
    if (!reader.headerSent) {
      reader.request.respondHeader(id, { 'Content-Type': this.cache.mime, 'content-length': size.toString(),
        'Content-Range': 'bytes 0-' + (size - 1).toString() + '/' + size.toString(), 'Accept-Ranges': 'bytes' });
      reader.headerSent = true;
    }
    if (offset !== reader.nextOffset) {
      reader.start = offset; reader.clock = this.getPosition(); reader.lastSent = 0;
    }
    const limit: number = length < 0 ? size : Math.min(size, offset + length);
    let cursor: number = offset;
    while (cursor < limit && this.live(reader, id, revision)) {
      const elapsed: number = Math.max(0, this.getPosition() - reader.clock);
      const budget: number = Math.max(128 * 1024, (42000 + elapsed) * size / this.durationMs);
      // VBR peaks can exhaust playable samples long before the file's mean
      // byte rate suggests. Top up under pressure, never while paused.
      const low: boolean = this.bufferedUntil >= 0 && this.bufferedUntil - this.getPosition() < 8000;
      const urgent: boolean = (this.buffering || low) && this.playing() && Date.now() - reader.lastSent >= 300;
      // A long MP4 can keep its sample index at the end. The decoder
      // must be able to finish preparing before its clock starts moving.
      const indexing: boolean = this.preparing() && this.cache.mime === 'audio/mp4' &&
        cursor - reader.start < 16 * 1024 * 1024;
      if (!reader.drain && (reader.seeking || (!urgent && !indexing && cursor - reader.start >= budget))) {
        await new Promise<void>((done: () => void) => { setTimeout(done, 350); });
        continue;
      }
      // One low-water observation only grants one extra block. When the
      // decoder queue is full, the platform can stop sending updates.
      if (urgent) this.bufferedUntil = -1;
      const bytes: ArrayBuffer = await this.cache.slice(cursor, limit);
      if (!this.live(reader, id, revision)) return;
      reader.drain = false;
      const accepted: number = reader.request.respondData(id, cursor, bytes);
      if (accepted === -2 || accepted === -3 || accepted === 0) return;
      if (accepted < 0 || accepted > bytes.byteLength) throw new Error('播放器未接收数据');
      reader.lastSent = Date.now();
      cursor += accepted;
      reader.nextOffset = cursor;
    }
    if (cursor === size && this.live(reader, id, revision)) {
      reader.request.finishLoading(id, media.LoadingRequestError.LOADING_ERROR_SUCCESS);
    }
  }
}
