import { crc32, deflateRawSync } from 'node:zlib';

// Small in-memory EPUBs, with deliberately reversed navigation and manifest order.
function zip(files) {
  const chunks = [], directory = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text), filename = Buffer.from(name), method = name === 'mimetype' ? 0 : 8;
    const data = method ? deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    local.copy(entry, 6, 4);
    entry.writeUInt32LE(offset, 42);
    directory.push(entry, filename);
    chunks.push(local, filename, data);
    offset += local.length + filename.length + data.length;
  }
  const end = Buffer.alloc(22), catalog = Buffer.concat(directory);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(catalog.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, catalog, end]);
}

export function epub(version = 3, extra = {}) {
  const first = '<navPoint><navLabel><text>港口</text></navLabel><content src="a.xhtml#gate"/>';
  const second = '<navPoint><navLabel><text>潮声</text></navLabel><content src="a.xhtml#sea"/></navPoint>';
  return zip({
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="book/main.opf"/></rootfiles></container>',
    'book/main.opf': '<package version="' + version + '.0"><manifest>' +
      (version === 2 ? '<item id="toc" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' :
        '<item id="toc" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>') +
      '<item id="b" href="b.xhtml" media-type="application/xhtml+xml"/><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/>' +
      '</manifest><spine toc="toc"><itemref idref="a"/><itemref idref="b"/></spine></package>',
    'book/toc.ncx': '<ncx><navMap><navPoint><navLabel><text>沙洲</text></navLabel><content src="b.xhtml"/></navPoint>' +
      first + second + '</navPoint></navMap></ncx>',
    'book/nav.xhtml': '<html><body><nav epub:type="toc"><ol><li><a href="b.xhtml">沙洲</a></li>' +
      '<li><a href="a.xhtml#gate">港口</a><ol><li><a href="a.xhtml#sea">潮声</a></li></ol></li></ol></nav></body></html>',
    'book/a.xhtml': '<html><head><title>不入正文</title></head><body><p id="gate">木门<em>响了</em>。</p><p id="sea">浪 &amp; 雨</p></body></html>',
    'book/b.xhtml': '<html><body><div>潮水散去。<br/>一盏小灯。</div></body></html>',
    ...extra
  });
}

export function longText() {
  const lines = [], texts = [];
  for (let i = 0; i < 136; i++) {
    if (i % 46 === 0) lines.push('# 航段 ' + i / 46);
    lines.push('## 记录 ' + i);
    const paragraphs = i === 1 ? 0 : i === 2 ? 12132 : 1;
    for (let p = 0; p < paragraphs; p++) {
      const text = '风从岛屿吹向海面。' + i + '／' + p;
      lines.push(text); texts.push(text);
    }
  }
  return { bytes: Buffer.from('\ufeff' + lines.join('\r\n')), texts };
}
