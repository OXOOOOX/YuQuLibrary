import { crc32 } from 'node:zlib';
import { fromBufferPromise } from 'yauzl';
import { SaxesParser } from 'saxes';
import { AppError } from './errors.ts';
import { badBook, Manuscript, tooLarge, utf8 } from './book-text.ts';

const unsafe = () => badBook('不支持含加密、外部资源、脚本或不安全路径的 EPUB。');
const malformed = () => badBook('EPUB 结构或目录有误，请选择完整的 EPUB 2 或 3 文件。');

// Validate both metadata and actual inflated bytes. Never extract to disk.
async function unzip(bytes: Buffer) {
  const zip = await fromBufferPromise(bytes, { strictFileNames: true });
  const files = new Map<string, Buffer>();
  let total = 0;
  try {
    if (zip.entryCount > 2048) throw tooLarge();
    for await (const entry of zip.eachEntry()) {
      const name = entry.fileName;
      if ((total += entry.uncompressedSize) > 32 * 1024 * 1024) throw tooLarge();
      if (entry.isEncrypted() || ![0, 8].includes(entry.compressionMethod) ||
        (entry.externalFileAttributes >>> 16 & 0xf000) === 0xa000 ||
        files.has(name) || name.length > 1024 || /[\\:\x00-\x1f\ufffd]|(^|\/)\.{1,2}(\/|$)|\/\//u.test(name) ||
        /^(META-INF\/(encryption|rights)\.xml)$|\.(js|mjs|exe|bat|dll|jar|swf|com|sh|vbs)$/iu.test(name)) throw unsafe();
      const header = await zip.readLocalFileHeaderPromise(entry);
      if (header.generalPurposeBitFlag !== entry.generalPurposeBitFlag || header.compressionMethod !== entry.compressionMethod ||
          !header.fileName.equals(entry.fileNameRaw)) throw unsafe();
      if (name === 'mimetype' && (entry.compressionMethod || entry.relativeOffsetOfLocalHeader !== 0)) throw malformed();
      const data = Buffer.alloc(entry.uncompressedSize);
      let offset = 0;
      for await (const chunk of await zip.openReadStreamPromise(entry)) {
        if (offset + chunk.length > data.length) throw tooLarge();
        data.set(chunk, offset);
        offset += chunk.length;
      }
      if (offset !== data.length || crc32(data) !== entry.crc32) throw malformed();
      files.set(name, data);
    }
  } finally { zip.close(); }
  if (files.get('mimetype')?.toString() !== 'application/epub+zip') throw malformed();
  return files;
}

function target(base: string, href: string) {
  if (!href || href.length > 2048) throw malformed();
  const [raw, fragment = ''] = href.split('#');
  const path = decodeURIComponent(raw).trim();
  if (/^[\/]|[\\:\x00-\x1f?]/u.test(path)) throw unsafe();
  const parts = base.split('/');
  if (path) {
    parts.pop();
    for (const part of path.split('/')) {
      if (part === '..') { if (!parts.pop()) throw unsafe(); }
      else if (part !== '.') parts.push(part);
    }
  }
  return { file: parts.join('/'), anchor: decodeURIComponent(fragment) };
}

type Attributes = Record<string, string>;
interface Visitor {
  open?: (tag: string, attrs: Attributes) => void;
  close?: (tag: string) => void;
  text?: (value: string) => void;
}
const local = (name: string) => name.split(':').at(-1)!.toLowerCase();
function scan(files: Map<string, Buffer>, file: string, root: string, visitor: Visitor) {
  const data = files.get(file);
  if (!data) throw malformed();
  const parser = new SaxesParser({ xmlns: false });
  let depth = 0, nodes = 0;
  parser.on('doctype', value => { if (!/^html$/iu.test(value.trim())) throw unsafe(); });
  parser.on('processinginstruction', () => { throw unsafe(); });
  parser.on('xmldecl', d => { if (d.encoding && !/^utf-?8$/iu.test(d.encoding)) throw malformed(); });
  parser.on('opentag', ({ name, attributes: attrs }) => {
    const tag = local(name);
    if (++depth > 96 || ++nodes > 500000) throw tooLarge();
    if (depth === 1 && tag !== root) throw malformed();
    if (/^(script|iframe|object|embed|form|base|applet|frame|foreignobject)$/u.test(tag)) throw unsafe();
    for (const [key, value] of Object.entries(attrs)) {
      if (/^on[a-z]|^(srcset|srcdoc|xml:base)$/iu.test(key)) throw unsafe();
      if (['href', 'src', 'poster', 'data', 'action'].includes(local(key))) target(file, value);
    }
    visitor.open?.(tag, attrs);
  });
  parser.on('closetag', ({ name }) => { visitor.close?.(local(name)); depth--; });
  parser.on('text', text => visitor.text?.(text));
  parser.on('cdata', text => visitor.text?.(text));
  parser.write(utf8(data)).close();
}

type Link = { file: string; anchor: string; title: string };
function contents(files: Map<string, Buffer>, file: string, ncx: boolean) {
  const links: Link[] = [];
  let inside = false, label = false;
  const points: { title: string; href: string }[] = [];
  scan(files, file, ncx ? 'ncx' : 'html', {
    open(tag, attrs) {
      if (ncx ? tag === 'navmap' : tag === 'nav' && (attrs['epub:type']?.split(/\s+/u).includes('toc') || attrs.role === 'doc-toc')) inside = true;
      if (!inside) return;
      if (tag === (ncx ? 'navpoint' : 'a')) points.push({ title: '', href: attrs.href });
      if (tag === (ncx ? 'navlabel' : 'a')) label = true;
      if (ncx && tag === 'content' && points.length) points.at(-1)!.href = attrs.src;
    },
    text(text) { if (label && points.length) points.at(-1)!.title += text; },
    close(tag) {
      if (!inside) return;
      if (tag === (ncx ? 'navlabel' : 'a')) label = false;
      if (tag === (ncx ? 'navpoint' : 'a')) {
        const point = points.pop()!;
        if (links.length >= 3000) throw tooLarge();
        links.push({ ...target(file, point.href), title: point.title.trim().replace(/\s+/gu, ' ') });
      }
      if (tag === (ncx ? 'navmap' : 'nav')) inside = false;
    }
  });
  return links;
}

const block = /^(p|div|section|article|header|footer|aside|h[1-6]|br|li|blockquote|pre|tr|td|hr|figure|figcaption|dt|dd)$/u;
function readSection(files: Map<string, Buffer>, file: string, links: Link[], book: Manuscript) {
  const anchors = new Map(links.map(link => [link.anchor, link.title]));
  let inside = false, skip = 0, buffer = '', heading = false, started = false;
  const fallback = () => '第 ' + (book.chapters.length + 1) + ' 节';
  const begin = (title: string) => { book.section(title || fallback()); started = true; };
  const flush = () => {
    const text = buffer.trim().replace(/\s+/gu, ' ');
    buffer = '';
    if (!text) return;
    if (!started) begin(heading && text.length <= 512 ? text : fallback());
    book.paragraph(text);
  };
  if (anchors.has('')) begin(anchors.get('')!);
  scan(files, file, 'html', {
    open(tag, attrs) {
      if (tag === 'body') inside = true;
      if (!inside) return;
      if (skip || ['style', 'svg', 'math', 'noscript'].includes(tag) || attrs.hidden !== undefined) { skip++; return; }
      if (block.test(tag)) flush();
      const id = attrs.id || attrs['xml:id'] || attrs.name;
      if (id && anchors.has(id)) {
        flush();
        begin(anchors.get(id)!);
        anchors.delete(id);
      }
      if (/^h[1-6]$/u.test(tag)) heading = true;
    },
    text(text) {
      if (inside && !skip) {
        buffer += text;
        if (buffer.length > 1024 * 1024) throw tooLarge();
      }
    },
    close(tag) {
      if (!inside) return;
      if (skip) { skip--; return; }
      if (block.test(tag) || tag === 'body') flush();
      if (/^h[1-6]$/u.test(tag)) heading = false;
      if (tag === 'body') inside = false;
    }
  });
  anchors.delete('');
  if (anchors.size) throw malformed();
  if (!started) begin(fallback());
}

export async function parseEpub(bytes: Buffer) {
  try {
    const files = await unzip(bytes);
    let opf = '';
    scan(files, 'META-INF/container.xml', 'container', { open(tag, attrs) {
      if (tag === 'rootfile' && !opf) opf = target('', attrs['full-path']).file;
    } });
    const manifest = new Map<string, { file: string; type: string }>();
    const spine: string[] = [];
    let nav = '', toc = '', ncx = '';
    scan(files, opf, 'package', { open(tag, attrs) {
      if (tag === 'package' && !/^[23](\.\d+)?$/u.test(attrs.version)) throw malformed();
      if (tag === 'item') {
        const { file } = target(opf, attrs.href), type = attrs['media-type'];
        if (!attrs.id || manifest.has(attrs.id) || !files.has(file) || !type) throw malformed();
        if (/script|executable/iu.test(type) || /\b(scripted|remote-resources)\b/u.test(attrs.properties)) throw unsafe();
        manifest.set(attrs.id, { file, type });
        if (attrs.properties?.split(/\s+/u).includes('nav')) nav = file;
        if (type === 'application/x-dtbncx+xml') ncx = file;
      }
      if (tag === 'spine') toc = attrs.toc;
      if (tag === 'itemref') spine.push(attrs.idref);
    } });
    if (toc) ncx = manifest.get(toc)?.file ?? '';
    const links = nav || ncx ? contents(files, nav || ncx, !nav) : [];
    const book = new Manuscript(), seen = new Set<string>();
    for (const id of spine) {
      const item = manifest.get(id);
      if (!item || seen.has(item.file) || item.type !== 'application/xhtml+xml') throw malformed();
      seen.add(item.file);
      if (item.file !== nav) readSection(files, item.file, links.filter(link => link.file === item.file), book);
    }
    if (!spine.length || links.some(link => !seen.has(link.file) && link.file !== nav)) throw malformed();
    return book.finish();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw malformed();
  }
}
