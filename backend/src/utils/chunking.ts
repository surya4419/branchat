/** Text of one page. `page` is undefined when the source has no pages (an image). */
export interface PageText {
  page?: number;
  text: string;
}

export interface TextChunk {
  content: string;
  pageStart?: number;
  pageEnd?: number;
}

interface Piece {
  text: string;
  page?: number;
}

/**
 * Split pages into chunks of about `size` characters for search.
 *
 * - Breaks at line ends and sentence ends, so sentences are not cut in half (a single
 *   sentence longer than `size` is cut every `size` characters).
 * - Consecutive chunks overlap: each chunk starts with the last sentences (up to `overlap`
 *   characters) of the previous one, so text near a boundary is found in either chunk.
 * - At a page break, a chunk that is already at least half full ends there (with no overlap),
 *   so most chunks come from one page and cite cleanly. Shorter pages share a chunk;
 *   `pageStart`/`pageEnd` record which pages a chunk covers.
 */
export function chunkPages(pages: PageText[], size = 1000, overlap = 200): TextChunk[] {
  const pieces: Piece[] = [];
  for (const { page, text } of pages) {
    for (const raw of text.split(/\n+|(?<=[.!?])\s+/)) {
      const piece = raw.trim();
      if (!piece) continue;
      for (let i = 0; i < piece.length; i += size) pieces.push({ text: piece.slice(i, i + size), page });
    }
  }

  const chunks: TextChunk[] = [];
  let current: Piece[] = [];
  let length = 0;

  const emit = () => {
    const pageNumbers = current.map((p) => p.page).filter((p): p is number => p !== undefined);
    chunks.push({
      content: current.map((p) => p.text).join(' '),
      pageStart: pageNumbers.length ? Math.min(...pageNumbers) : undefined,
      pageEnd: pageNumbers.length ? Math.max(...pageNumbers) : undefined,
    });
  };

  for (const piece of pieces) {
    const newPage = current.length > 0 && piece.page !== current[current.length - 1].page;
    if (newPage && length >= size / 2) {
      emit();
      current = [];
      length = 0;
    } else if (current.length > 0 && length + 1 + piece.text.length > size) {
      emit();
      // Carry the last few sentences over, but never the whole previous chunk.
      const carried: Piece[] = [];
      let carriedLength = 0;
      for (let i = current.length - 1; i > 0; i--) {
        const extra = current[i].text.length + (carried.length ? 1 : 0);
        if (carriedLength + extra > overlap) break;
        carried.unshift(current[i]);
        carriedLength += extra;
      }
      current = carried;
      length = carriedLength;
    }
    length += (current.length ? 1 : 0) + piece.text.length;
    current.push(piece);
  }
  if (current.length > 0) emit();

  return chunks;
}

/** A readable page label such as "page 3" or "pages 3-4", or '' when unknown. */
export function pageLabel(pageStart?: number, pageEnd?: number): string {
  if (!pageStart) return '';
  return pageEnd && pageEnd !== pageStart ? `pages ${pageStart}-${pageEnd}` : `page ${pageStart}`;
}

/** Marker placed before each page in a document's full text. */
export const pageMarker = (page: number) => `--- Page ${page} ---`;

/** Split text that contains page markers (as asked of Gemini for scanned PDFs) back into pages. */
export function splitPageMarkers(text: string): PageText[] {
  const marker = /^\s*-{2,}\s*Page\s+(\d+)\s*-{2,}\s*$/gim;
  const matches = [...text.matchAll(marker)];
  if (matches.length === 0) return [{ text }];
  const pages: PageText[] = [];
  const before = text.slice(0, matches[0].index).trim();
  if (before) pages.push({ page: Number(matches[0][1]), text: before });
  matches.forEach((m, i) => {
    const start = (m.index ?? 0) + m[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    pages.push({ page: Number(m[1]), text: text.slice(start, end).trim() });
  });
  return pages.filter((p) => p.text);
}
