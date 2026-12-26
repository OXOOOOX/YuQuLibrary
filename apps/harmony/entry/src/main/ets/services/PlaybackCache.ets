import { fileIo as fs } from '@kit.CoreFileKit';
import { media } from '@kit.MediaKit';
import { http } from '@kit.NetworkKit';

const BLOCK: number = 64 * 1024;
const DOWNLOAD_BYTES: number = 1024 * 1024;
const MAX_BYTES: number = 1024 * 1024 * 1024;

class Transfer {
  request: http.HttpRequest = http.createHttp();
  finished: Promise<void> = Promise.resolve();
  needed: boolean = false;
  stopped: boolean = false;

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.request.destroy();
  }
}

// One unlinked sparse file belongs to the loaded episode. Only verified ranges
// appear in blocks. A sparse hole is never handed to AVPlayer as silence.
export class PlaybackCacheDownload {
  private file?: fs.RandomAccessFile;
  private url: string = '';
  private token: string = '';
  private blocks: Set<number> = new Set<number>();
  // If the sandbox runs out of disk space, a small playback-only window
  // can still serve verified reads. Never count it toward an offline copy.
  private memory: Map<number, ArrayBuffer> = new Map<number, ArrayBuffer>();
  private pending: Map<number, Transfer> = new Map<number, Transfer>();
  private received: number = 0;
  private closed: boolean = false;
  private downloadEpoch: number = 0;
  size: number = 0;
  mime: string = '';

  async open(directory: string, url: string, token: string): Promise<void> {
    if (this.closed) throw new Error('音频已关闭');
    if (!this.url) {
      this.url = url; this.token = token;
      const path: string = directory + '/yuqu-listening-cache.tmp';
      try {
        this.file = fs.createRandomAccessFileSync(path, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.READ_WRITE);
        fs.unlinkSync(path);
      } catch (_error) {
        this.file?.close(); this.file = undefined;
      }
    }
    if (this.url !== url || this.token !== token) throw new Error('音频来源已切换');
    await this.ensure(0, false);
  }

  cancel(): void {
    this.downloadEpoch++;
    // Playback can join a running download. Never abort a range it is using.
    this.pending.forEach((item: Transfer, block: number) => {
      if (!item.needed) { this.pending.delete(block); item.stop(); }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true; this.downloadEpoch++; this.token = '';
    this.pending.forEach((item: Transfer) => { item.stop(); });
    this.pending.clear();
    this.memory.clear();
    this.blocks.clear();
    if (this.file !== undefined) { this.file.close(); this.file = undefined; }
  }

  private async ensure(start: number, download: boolean): Promise<void> {
    if (this.closed) throw new Error('音频已关闭');
    if (this.blocks.has(start) || (!download && this.memory.has(start))) return;
    const existing = this.pending.get(start);
    if (existing !== undefined) {
      if (!download) existing.needed = true;
      await existing.finished;
      return;
    }
    let limit: number = start + BLOCK;
    const max: number = Math.min(this.size || BLOCK, start + (download ? DOWNLOAD_BYTES : BLOCK));
    while (limit < max && !this.blocks.has(limit) && !this.pending.has(limit)) limit += BLOCK;
    const transfer: Transfer = new Transfer();
    transfer.needed = !download;
    for (let i: number = start; i < limit; i += BLOCK) this.pending.set(i, transfer);
    transfer.finished = this.fetchIntoFile(transfer, start, Math.min(limit, max) - 1);
    try { await transfer.finished; }
    finally {
      for (let i: number = start; i < limit; i += BLOCK) {
        if (this.pending.get(i) === transfer) this.pending.delete(i);
      }
      transfer.stop();
    }
  }

  private async fetchIntoFile(transfer: Transfer, start: number, end: number): Promise<void> {
    const response: http.HttpResponse = await transfer.request.request(this.url, {
      method: http.RequestMethod.GET, header: { 'Authorization': 'Bearer ' + this.token, 'Range': `bytes=${start}-${end}` },
      expectDataType: http.HttpDataType.ARRAY_BUFFER, usingCache: false, usingProxy: false,
      maxRedirects: 0, maxLimit: DOWNLOAD_BYTES, connectTimeout: 10000, readTimeout: 30000
    });
    if (this.closed || transfer.stopped) throw new Error('音频已关闭');
    const headers = response.header as Record<string, string>;
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['content-range'] || headers['Content-Range'] || '');
    const mime = (headers['content-type'] || headers['Content-Type'] || '').split(';')[0].trim().toLowerCase();
    const data = response.result;
    if (response.responseCode !== 206 || !range || !(data instanceof ArrayBuffer) || !mime.startsWith('audio/')) {
      throw new Error('未收到有效音频片段');
    }
    const size: number = Number(range[3]);
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_BYTES || (this.size > 0 && (this.size !== size || this.mime !== mime)) ||
      Number(range[1]) !== start || Number(range[2]) !== Math.min(end, size - 1) ||
      data.byteLength !== Number(range[2]) - start + 1 || data.byteLength <= 0) throw new Error('音频长度不符');
    // Pointer and bounded I/O form a single synchronous operation: concurrent
    // seeks cannot move another write's pointer between these two calls.
    this.size = size; this.mime = mime;
    let stored: boolean = false;
    try {
      if (this.file !== undefined) {
        this.file.setFilePointer(start);
        stored = this.file.writeSync(data) === data.byteLength;
      }
    } catch (_error) { stored = false; }
    if (!stored) {
      if (!transfer.needed) throw new Error('本地音频未完整写入');
      for (let i: number = 0; i < data.byteLength; i += BLOCK) {
        this.memory.set(start + i, data.slice(i, Math.min(i + BLOCK, data.byteLength)));
        if (this.memory.size > 16) this.memory.delete(this.memory.keys().next().value);
      }
      return;
    }
    for (let i: number = start; i < start + data.byteLength; i += BLOCK) this.blocks.add(i);
    this.received += data.byteLength;
  }

  async slice(offset: number, limit: number): Promise<ArrayBuffer> {
    if (offset < 0 || offset >= this.size || limit <= offset) throw new Error('无效的播放范围');
    const start: number = Math.floor(offset / BLOCK) * BLOCK;
    await this.ensure(start, false);
    if (this.closed) throw new Error('音频已关闭');
    const temporary: ArrayBuffer | undefined = this.memory.get(start);
    if (temporary !== undefined) return temporary.slice(offset - start, limit - start);
    if (this.file === undefined) throw new Error('本地音频未完整写入');
    const data: ArrayBuffer = new ArrayBuffer(Math.min(this.size, start + BLOCK, limit) - offset);
    this.file.setFilePointer(offset);
    if (this.file.readSync(data) !== data.byteLength) throw new Error('未完整读取音频');
    return data;
  }

  async read(directory: string, url: string, token: string,
    onPercent: (percent: number) => void): Promise<media.AVFileDescriptor> {
    const epoch: number = ++this.downloadEpoch;
    await this.open(directory, url, token);
    if (this.file === undefined) throw new Error('无法创建临时文件');
    for (let i: number = 0; i < this.size; i += BLOCK) {
      if (this.closed || epoch !== this.downloadEpoch) throw new Error('已取消下载');
      if (this.blocks.has(i)) continue;
      await this.ensure(i, true);
      if (!this.blocks.has(i)) throw new Error('本地音频未完整写入');
      if (!this.closed && epoch === this.downloadEpoch) onPercent(Math.floor(this.received * 100 / this.size));
    }
    if (this.closed || epoch !== this.downloadEpoch || this.file === undefined || this.received !== this.size) {
      throw new Error('下载未完成');
    }
    return { fd: this.file.fd, offset: 0, length: this.size };
  }
}
