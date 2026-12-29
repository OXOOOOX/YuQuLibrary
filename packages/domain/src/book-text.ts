import type { BookChapter, BookNode } from '@yuqu/contracts';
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

  private nodeId = 0;
  private directoryBytes = 0;
  node(title: string, kind: BookNode['kind']): BookNode {
    if (!title.trim() || title.length > 512) throw badBook('卷章标题应为 1 至 512 个字符。');
    return { id: String(++this.nodeId), index: this.chapters.length, title, kind };
  }
  section(title: string, volume: string | null = null, path = [this.node(title, 'chapter')]) {
    if (path.length > 16 || (this.directoryBytes += Buffer.byteLength(JSON.stringify(path))) > 4 * 1024 * 1024) throw tooLarge();
    if (this.chapters.length >= 3000) throw tooLarge();
    if (!title.trim() || title.length > 512 || (volume && volume.length > 512)) throw badBook('卷章标题应为 1 至 512 个字符。');
    this.chapters.push({ title, volume, path, index: this.chapters.length, paragraphCount: 0 });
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

const explicit = /^(#{1,6}) +(.+)$/u;
const common = /^(?:第[零〇一二三四五六七八九十百千万两0-9０-９]+([卷章节部回篇])|序章|序言|前言|楔子|尾声|终章|后记|附录)(?:[\s:：·、—-].*)?$/u;
// An unmarked part caption immediately before ## belongs to that chapter.
// Require a short title without sentence punctuation. Never infer a new chapter.
const partCaption = /^(?:[上中下]部|第[零〇一二三四五六七八九十百千万两0-9０-９]+部)(?:[ \t　]+[\p{L}\p{N}·]{1,24})?$/u;
const numberedPart = /^(第[零〇一二三四五六七八九十百千万两0-9０-９]+部)(?:[ \u00a0　]+(?=\S)|$)/u;
const closing = /^(?:尾声|后记|附录|终章)(?:[\s:：·、—-]|$)/u;
export function parseText(bytes: Buffer) {
  const text = utf8(bytes);
  const marked = /^#{1,6} +[^\r\n\s]/mu.test(text);
  const book = new Manuscript();
  const levels = new Map<number, BookNode>();
  let pending = 0, caption = '', lead = '';
  function materialize() {
    if (pending) {
      const path = [...levels.values()];
      book.section(path.at(-1)!.title, levels.get(1)?.title ?? null, path);
      pending = 0;
    } else if (!book.chapters.length) book.section(marked ? '卷首' : '正文');
    if (lead) { book.paragraph(lead); lead = ''; }
  }
  function append(line: string) {
    materialize();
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
    if (!heading) {
      if (marked && line.length <= 64 && partCaption.test(line.trim())) caption = line;
      else append(line);
      continue;
    }
    const name = marked ? heading[2].trim() : heading[0];
    const depth = marked ? heading[1].length :
      ['卷', '篇'].includes(heading[1]) ? 1 : heading[1] === '部' ? 1.5 : heading[1] === '节' ? 3 : 2;
    // A heading immediately followed by a deeper one is a group, not a blank page.
    if (pending && depth <= pending) materialize();
    for (const level of levels.keys()) if (level >= depth) levels.delete(level);
    if (depth === 1) book.volumeCount++;
    if (depth === 2) {
      const part = caption.trim() || numberedPart.exec(name)?.[1];
      if (part) levels.set(1.5, book.node(part, 'part'));
      else if (closing.test(name)) levels.delete(1.5);
      lead = caption;
      caption = '';
    }
    const kind = depth === 1 ? 'volume' : depth === 1.5 ? 'part' : depth === 2 ? 'chapter' : 'section';
    levels.set(depth, book.node(name, kind));
    pending = depth;
  }
  if (caption) append(caption);
  if (pending) materialize();
  return book.finish();
}
