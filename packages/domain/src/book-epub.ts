import { crc32 } from 'node:zlib';
import { fromBufferPromise } from 'yauzl';
import { SaxesParser } from 'saxes';
import type { BookNode } from '@yuqu/contracts';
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
// Discard all styling, even when it passes the resource checks.
function safeCss(value: string) {
  if (/@import|url\s*\(\s*(?:['"]\s*)?(?:[a-z][\w+.-]*:|\/\/)/iu.test(value)) throw unsafe();
}
function scan(files: Map<string, Buffer>, file: string, root: string, visitor: Visitor) {
  const data = files.get(file);
  if (!data) throw malformed();
  const parser = new SaxesParser({ xmlns: false });
  parser.ENTITIES.nbsp = ' ';
  let depth = 0, nodes = 0, css = false;
  // EPUB 2 often names a standard public DTD. Saxes never resolves it.
  // Accept only the known declaration strings, without an internal subset.
  parser.on('doctype', value => {
    const declaration = value.trim().replace(/\s+/gu, ' ').replaceAll("'", '"');
    if (root === 'html' && (/^html$/iu.test(declaration) ||
        /^html PUBLIC "-\/\/W3C\/\/DTD XHTML (?:1\.1|1\.0 (?:Strict|Transitional))\/\/EN" "http:\/\/www\.w3\.org\/TR\/(?:xhtml11\/DTD\/xhtml11|xhtml1\/DTD\/xhtml1-(?:strict|transitional))\.dtd"$/u.test(declaration))) return;
    if (root === 'ncx' && declaration === 'ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN" "http://www.daisy.org/z3986/2005/ncx-2005-1.dtd"') return;
    throw unsafe();
  });
  parser.on('processinginstruction', () => { throw unsafe(); });
  parser.on('xmldecl', d => { if (d.encoding && !/^utf-?8$/iu.test(d.encoding)) throw malformed(); });
  parser.on('opentag', ({ name, attributes: attrs }) => {
    const tag = local(name);
    if (++depth > 96 || ++nodes > 500000) throw tooLarge();
    if (depth === 1 && tag !== root) throw malformed();
    if (tag === 'style') css = true;
    if (tag === 'meta' && attrs['http-equiv']?.toLowerCase() === 'refresh') throw unsafe();
    if (/^(script|iframe|object|embed|form|base|applet|frame|foreignobject)$/u.test(tag)) throw unsafe();
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'style') safeCss(value);
      if (/^on[a-z]|^(srcset|srcdoc|xml:base)$/iu.test(key)) throw unsafe();
      if (['href', 'src', 'poster', 'data', 'action'].includes(local(key))) target(file, value);
    }
    visitor.open?.(tag, attrs);
  });
  parser.on('closetag', ({ name }) => {
    if (local(name) === 'style') css = false;
    visitor.close?.(local(name)); depth--;
  });
  const text = (value: string) => { if (css) safeCss(value); else visitor.text?.(value); };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.write(utf8(data)).close();
}

type Point = { title: string; href?: string; node?: BookNode };
type Link = { file: string; anchor: string; path: Point[] };
function contents(files: Map<string, Buffer>, file: string, ncx: boolean) {
  const links: Link[] = [], points: Point[] = [];
  let inside = false, label = '';
  const item = ncx ? 'navpoint' : 'li';
  scan(files, file, ncx ? 'ncx' : 'html', {
    open(tag, attrs) {
      if (ncx ? tag === 'navmap' : tag === 'nav' && (attrs['epub:type']?.split(/\s+/u).includes('toc') || attrs.role === 'doc-toc')) inside = true;
      if (!inside) return;
      if (tag === item) points.push({ title: '' });
      const point = points.at(-1);
      if (!point) return;
      if (!label && (ncx ? tag === 'navlabel' : tag === 'a' || tag === 'span')) {
        label = tag;
        if (tag === 'a') point.href = attrs.href;
      }
      if (ncx && tag === 'content') point.href = attrs.src;
    },
    text(text) {
      if (label && points.length) {
        const point = points.at(-1)!;
        point.title += text;
        if (point.title.length > 1024) throw tooLarge();
      }
    },
    close(tag) {
      if (!inside) return;
      if (tag === label) label = '';
      if (tag === item) {
        const point = points.at(-1)!;
        point.title = point.title.trim().replace(/\s+/gu, ' ');
        if (links.length >= 3000 || points.length > 16) throw tooLarge();
        if (point.href) links.push({ ...target(file, point.href), path: [...points] });
        points.pop();
      }
      if (tag === (ncx ? 'navmap' : 'nav')) inside = false;
    }
  });
  return links;
}

const block = /^(p|div|section|article|header|footer|aside|h[1-6]|br|li|blockquote|pre|tr|td|hr|figure|figcaption|dt|dd)$/u;
function readSection(files: Map<string, Buffer>, file: string, links: Link[], book: Manuscript) {
  // Nested labels can target the same anchor. Keep the deepest path.
  const anchors = new Map<string, Point[]>();
  for (const link of links) if ((anchors.get(link.anchor)?.length ?? 0) < link.path.length) anchors.set(link.anchor, link.path);
  let inside = false, skip = 0, buffer = '', heading = false, started = false, foundBody = false;
  const fallback = () => '第 ' + (book.chapters.length + 1) + ' 节';
  function begin(title: string, points?: Point[]) {
    const path = points?.filter(point => point.title).map((point, i) =>
      point.node ??= book.node(point.title, i === 0 ? 'chapter' : 'section'));
    const last = book.chapters.at(-1);
    // A parent link immediately followed by its anchor has no independent text.
    if (started && last && !last.paragraphCount && path?.some(n => n.id === last.path?.at(-1)?.id)) {
      book.chapters.pop(); book.bodies.pop();
      for (const node of path) node.index = Math.min(node.index, book.chapters.length);
    }
    if (path?.length) book.section(path.at(-1)!.title, null, path);
    else book.section(title || fallback());
    started = true;
  }
  const flush = () => {
    const text = buffer.trim().replace(/\s+/gu, ' ');
    buffer = '';
    if (!text) return;
    if (!started) begin(heading && text.length <= 512 ? text : fallback());
    book.paragraph(text);
  };
  if (anchors.has('')) begin('', anchors.get(''));
  scan(files, file, 'html', {
    open(tag, attrs) {
      if (tag === 'body') {
        if (foundBody) throw malformed();
        inside = true; foundBody = true;
      }
      if (!inside) return;
      if (skip || ['style', 'svg', 'math', 'noscript'].includes(tag) || attrs.hidden !== undefined) { skip++; return; }
      if (block.test(tag)) flush();
      const id = attrs.id || attrs['xml:id'] || attrs.name;
      if (id && anchors.has(id)) {
        flush();
        begin('', anchors.get(id));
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
  if (!foundBody || anchors.size) throw malformed();
  if (!started) begin(fallback());
}

export async function parseEpub(bytes: Buffer) {
  try {
    const files = await unzip(bytes);
    for (const [name, data] of files) {
      if (/\.css$/iu.test(name)) safeCss(utf8(data));
      if (/\.svg$/iu.test(name)) scan(files, name, 'svg', {});
    }
    let opf = '';
    scan(files, 'META-INF/container.xml', 'container', { open(tag, attrs) {
      if (tag === 'rootfile' && !opf) opf = target('', attrs['full-path']).file;
    } });
    const manifest = new Map<string, { file: string; type: string }>();
    const spine: string[] = [];
    let nav = '', toc = '', ncx = '', inManifest = false, inSpine = false;
    scan(files, opf, 'package', { open(tag, attrs) {
      if (tag === 'package' && !/^[23](\.\d+)?$/u.test(attrs.version)) throw malformed();
      if (tag === 'manifest') inManifest = true;
      if (tag === 'item' && inManifest) {
        if (manifest.size >= 2048) throw tooLarge();
        const { file } = target(opf, attrs.href), type = attrs['media-type'];
        if (!attrs.id || manifest.has(attrs.id) || !files.has(file) || !type) throw malformed();
        if (/script|executable/iu.test(type) || /\b(scripted|remote-resources)\b/u.test(attrs.properties)) throw unsafe();
        manifest.set(attrs.id, { file, type });
        if (attrs.properties?.split(/\s+/u).includes('nav')) nav = file;
        if (type === 'application/x-dtbncx+xml') ncx = file;
      }
      if (tag === 'spine') { inSpine = true; toc = attrs.toc; }
      if (tag === 'itemref' && inSpine) spine.push(attrs.idref);
    }, close(tag) {
      if (tag === 'manifest') inManifest = false;
      if (tag === 'spine') inSpine = false;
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
    for (const { file, type } of manifest.values()) {
      if (type === 'application/xhtml+xml' && !seen.has(file) && file !== nav) {
        scan(files, file, 'html', {}); seen.add(file);
      }
    }
    if (!spine.length || links.some(link => !seen.has(link.file) && link.file !== nav)) throw malformed();
    return book.finish();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw malformed();
  }
}
