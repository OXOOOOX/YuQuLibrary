import type { BookChapter } from '@yuqu/contracts';
import { AppError } from './errors.ts';

export const MAX_FILE = 12 * 1024 * 1024;
export const tooLarge = () => new AppError(413, 'BOOK_TOO_LARGE',
  '文件最多 12 MiB，EPUB 展开最多 32 MiB、2048 项，最多 3000 节、15 万段、每段 65536 字符。请拆分后重试。');
export const badBook = (message = '文件格式有误，请检查后重新选择。') => new AppError(422, 'BOOK_INVALID', message);
export function utf8(bytes: Buffer) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]/u.test(text)) throw badBook();
    return text;
  } catch { throw badBook('无法读取文本，请将文件转换为 UTF-8 编码后重试。'); }
}

// Keep headings separate from body positions. Empty sections are valid destinations.
export class Manuscript {
  chapters: BookChapter[] = [];
  bodies: string[][] = [];
  paragraphCount = 0;
  volumeCount = 0;
  private bytes = 0;

  section(title: string, volume: string | null = null) {
    if (this.chapters.length >= 3000) throw tooLarge();
    if (!title.trim() || title.length > 512 || (volume && volume.length > 512)) throw badBook('卷章标题应为 1 至 512 个字符。');
    this.chapters.push({ title, volume, index: this.chapters.length, paragraphCount: 0 });
    this.bodies.push([]);
  }
  paragraph(text: string) {
    if (text.length > 65536 || ++this.paragraphCount > 150000 || (this.bytes += Buffer.byteLength(text)) > 32 * 1024 * 1024) throw tooLarge();
    this.bodies.at(-1)!.push(text);
    this.chapters.at(-1)!.paragraphCount++;
  }
  finish() {
    if (!this.paragraphCount) throw badBook('没有找到可阅读的正文，请检查文件。');
    return this;
  }
}

const explicit = /^(#{1,2}) +(.+)$/u;
const common = /^(?:第[零〇一二三四五六七八九十百千万两0-9０-９]+([卷章节部回篇])|序章|序言|前言|楔子|尾声|终章|后记)(?:[\s:：·、—-].*)?$/u;
// An unmarked part caption immediately before ## belongs to that chapter.
// Require a short title without sentence punctuation. Never infer a new chapter.
const partCaption = /^(?:[上中下]部|第[零〇一二三四五六七八九十百千万两0-9０-９]+部)(?:[ \t　]+[\p{L}\p{N}·]{1,24})?$/u;
export function parseText(bytes: Buffer) {
  const text = utf8(bytes);
  const marked = /^#{1,2} +[^\r\n\s]/mu.test(text);
  const book = new Manuscript();
  let volume: string | null = null;
  let pending = false, caption = '';
  function append(line: string) {
    if (pending || !book.chapters.length) book.section(volume ?? (marked ? '卷首' : '正文'), volume);
    pending = false;
    book.paragraph(line);
  }
  for (const match of text.matchAll(/[^\r\n]+/gu)) {
    const line = match[0];
    if (!line.trim()) continue;
    const heading = marked ? explicit.exec(line) : line.length <= 100 && common.exec(line.trim());
    if (caption && !(heading && heading[1] === '##')) {
      append(caption);
      caption = '';
    }
    if (heading) {
      const name = marked ? heading[2].trim() : heading[0];
      if (marked ? heading[1] === '#' : ['卷', '部', '篇'].includes(heading[1])) {
        if (pending) book.section(volume!, volume);
        book.volumeCount++;
        volume = name;
        pending = true;
      } else {
        book.section(name, volume);
        if (caption) { book.paragraph(caption); caption = ''; }
        pending = false;
      }
    } else if (marked && line.length <= 64 && partCaption.test(line.trim())) caption = line;
    else append(line);
  }
  if (caption) append(caption);
  if (pending) book.section(volume!, volume);
  return book.finish();
}
