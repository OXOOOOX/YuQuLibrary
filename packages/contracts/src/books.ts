export type BookFormat = 'txt' | 'epub';
export interface BookNode { id: string; title: string; kind: 'volume' | 'part' | 'chapter' | 'section'; index: number }
export interface BookChapter { path?: BookNode[]; index: number; title: string; volume: string | null; paragraphCount: number }
export interface BookProgress { chapterIndex: number; offset: number; updatedAt: string }
export interface BookInfo {
  title: string;
  format: BookFormat;
  volumeCount: number;
  chapterCount: number;
  paragraphCount: number;
}
export interface BookPreview extends BookInfo { previewToken: string; chapters: BookChapter[] }
export interface Book extends BookInfo { id: string; contentVersion: string; createdAt: string; progress: BookProgress | null }
export interface BookPage { chapter: BookChapter; offset: number; paragraphs: string[]; nextOffset: number | null }
export interface BookPosition { chapterIndex: number; offset: number }
export interface BookDownload {
  contentVersion: string;
  paragraphs: (BookPosition & { text: string })[];
  next: BookPosition | null;
}
