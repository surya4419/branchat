import * as fs from 'fs-extra';
import * as path from 'path';
import Tesseract from 'tesseract.js';
import mongoose from 'mongoose';
import { PDFDocument } from 'pdf-lib';
import { logger } from '../utils/logger';
import { DocumentModel, IDocument } from '../models/Document';
import { DocumentChunkModel } from '../models/DocumentChunk';
import { llmService } from './llm.service';
import { HybridRanker } from '../utils/ranking';
import { chunkPages, pageMarker, splitPageMarkers, PageText } from '../utils/chunking';
import { toUserQueryId } from '../utils/ids';
import { withTransaction } from '../utils/transaction';

// pdf-parse v2 (built on Mozilla's pdf.js)
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { PDFParse } = require('pdf-parse');

const CHUNK_SIZE = 1000;
const CHUNK_OVERLAP = 200;
/** Minimum cosine similarity for a chunk to count as a match by meaning. */
const CHUNK_SEMANTIC_THRESHOLD = 0.55;
/** Pages of a scanned PDF sent to Gemini per request (halved automatically if the answer is cut off). */
const SCANNED_PAGES_PER_REQUEST = 10;
/** Documents longer than this get an overview written at upload. */
export const OVERVIEW_MIN_CHARS = 30_000;
/** At most this much of a document is shown to the model when writing its overview. */
const OVERVIEW_INPUT_CHARS = 300_000;
/** Below this Tesseract confidence (0-100) an image is read again with Gemini. */
const OCR_MIN_CONFIDENCE = 60;
/** How many uploads are processed at the same time. */
const MAX_PARALLEL_JOBS = 2;

/** Errors whose message is safe and useful to show the user. */
const USER_FACING_ERRORS = [/no text could be extracted/i, /unsupported file type/i, /exceeded your current quota/i];

export type DocumentStatus = 'processing' | 'ready' | 'failed';

export interface DocumentChunk {
  id: string;
  documentId: string;
  filename: string;
  chunkIndex: number;
  content: string;
  pageStart?: number;
  pageEnd?: number;
  createdAt: string;
}

export interface ProcessedDocument {
  id: string;
  filename: string;
  fileType: string;
  status: DocumentStatus;
  error?: string;
  totalChunks: number;
  embeddedChunks: number;
  pageCount?: number;
  /** Only loaded where needed; lists leave it out (see getDocumentText). */
  extractedText?: string;
  textLength: number;
  overview?: string;
  processedAt: string;
}

/** Normalise whitespace inside one page. */
const cleanText = (text: string) =>
  text
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const toProcessed = (doc: IDocument): ProcessedDocument => ({
  id: doc.id,
  filename: doc.filename,
  fileType: doc.fileType,
  status: doc.status ?? 'ready', // documents from before background processing are ready
  error: doc.error,
  totalChunks: doc.totalChunks ?? 0,
  embeddedChunks: doc.embeddedChunks ?? 0,
  pageCount: doc.pageCount,
  extractedText: doc.extractedText,
  textLength: doc.textLength ?? doc.extractedText?.length ?? 0,
  overview: doc.overview,
  processedAt: doc.updatedAt?.toISOString?.() ?? doc.createdAt.toISOString(),
});

/** Decide whether Tesseract's result is too poor to keep (empty, low confidence, or mostly symbols). */
export function needsGeminiOcr(text: string, confidence: number): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (confidence < OCR_MIN_CONFIDENCE) return true;
  const letters = (trimmed.match(/\p{L}/gu) ?? []).length;
  return letters / trimmed.length < 0.5;
}

/** Spread a fixed character budget evenly over a long document, so an overview sees all of it. */
function sampleForOverview(chunks: { content: string }[], budget: number): string {
  const total = chunks.reduce((sum, c) => sum + c.content.length, 0);
  if (total <= budget) return chunks.map((c) => c.content).join('\n\n');
  const step = Math.ceil(total / budget);
  return chunks
    .filter((_, i) => i % step === 0)
    .map((c) => c.content)
    .join('\n\n[...]\n\n');
}

class DocumentService {
  private uploadsDir = path.join(__dirname, '../../uploads');
  private queue: Array<() => Promise<void>> = [];
  private running = 0;
  private idleWaiters: Array<() => void> = [];

  constructor() {
    fs.ensureDirSync(this.uploadsDir);
  }

  // ------------------------------------------------------------- upload

  /**
   * Register an upload and process it in the background. Returns at once with status
   * 'processing'; the document becomes 'ready' (or 'failed') when the job finishes.
   */
  async acceptUpload(filePath: string, filename: string, userId: string, conversationId: string): Promise<ProcessedDocument> {
    const doc = await DocumentModel.create({
      conversationId: new mongoose.Types.ObjectId(conversationId),
      userId: toUserQueryId(userId),
      filename,
      fileType: path.extname(filename).toLowerCase(),
      status: 'processing',
      sourcePath: filePath,
    });
    this.enqueue(doc.id, filePath);
    return toProcessed(doc);
  }

  /** Resume (or fail) documents left 'processing' by a server restart. Call once at startup. */
  async recoverInterrupted(): Promise<{ resumed: number; failed: number }> {
    const stuck = await DocumentModel.find({ status: 'processing' }).select('+sourcePath').lean();
    let resumed = 0;
    let failed = 0;
    for (const doc of stuck) {
      if (doc.sourcePath && (await fs.pathExists(doc.sourcePath))) {
        this.enqueue(doc._id.toString(), doc.sourcePath);
        resumed++;
      } else {
        await DocumentModel.updateOne(
          { _id: doc._id },
          { $set: { status: 'failed', error: 'Processing was interrupted. Please upload the file again.' }, $unset: { sourcePath: 1 } }
        );
        failed++;
      }
    }
    if (stuck.length > 0) logger.info('Recovered interrupted uploads', { resumed, failed });
    return { resumed, failed };
  }

  /** Resolves when no upload is being processed (used by tests and graceful shutdown). */
  whenIdle(): Promise<void> {
    if (this.running === 0 && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private enqueue(documentId: string, filePath: string): void {
    this.queue.push(() => this.processDocument(documentId, filePath));
    this.drain();
  }

  private drain(): void {
    while (this.running < MAX_PARALLEL_JOBS && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.running++;
      job()
        .catch((error) => logger.error('Document job crashed', { error }))
        .finally(() => {
          this.running--;
          if (this.running === 0 && this.queue.length === 0) {
            this.idleWaiters.splice(0).forEach((resolve) => resolve());
          }
          this.drain();
        });
    }
  }

  // ------------------------------------------------------------------ read

  /** Text of every page of a PDF from its text layer. Pages without text come back empty. */
  async extractPdfPages(buffer: Buffer): Promise<PageText[]> {
    const parser = new PDFParse({ verbosity: 0, data: buffer });
    try {
      await parser.load();
      const result = await parser.getText();
      if (Array.isArray(result?.pages) && result.pages.length > 0) {
        return result.pages.map((p: { num: number; text: string }) => ({ page: p.num, text: p.text ?? '' }));
      }
      return [{ page: 1, text: String(result?.text ?? '') }];
    } finally {
      await parser.destroy().catch(() => undefined);
    }
  }

  /** Tesseract OCR (English) with its confidence score. */
  async ocrImage(filePath: string): Promise<{ text: string; confidence: number }> {
    const { data } = await Tesseract.recognize(filePath, 'eng');
    return { text: data.text ?? '', confidence: data.confidence ?? 0 };
  }

  /**
   * Read a scanned PDF with Gemini in page ranges, so a long scan is not cut off by Gemini's
   * output limit. A range whose answer was cut off is split in half and read again.
   */
  private async readScannedPdf(buffer: Buffer, pageCount: number): Promise<PageText[]> {
    let source: PDFDocument;
    try {
      source = await PDFDocument.load(buffer, { ignoreEncryption: true });
    } catch {
      // pdf-lib cannot split this file; send it whole.
      const { text, truncated } = await llmService.extractTextFromFile(buffer, 'application/pdf');
      if (truncated) logger.warn('Scanned PDF was cut off by Gemini output limit (file could not be split)');
      return splitPageMarkers(text);
    }

    const readRange = async (first: number, last: number): Promise<PageText[]> => {
      const part = await PDFDocument.create();
      const pages = await part.copyPages(source, Array.from({ length: last - first + 1 }, (_, i) => first - 1 + i));
      pages.forEach((p) => part.addPage(p));
      const bytes = Buffer.from(await part.save());
      const { text, truncated } = await llmService.extractTextFromFile(bytes, 'application/pdf', last - first + 1);

      if (truncated && last > first) {
        const middle = Math.floor((first + last) / 2);
        logger.info('Gemini output was cut off, reading the range in two halves', { first, last });
        return [...(await readRange(first, middle)), ...(await readRange(middle + 1, last))];
      }
      if (truncated) logger.warn('A single scanned page was cut off by Gemini output limit', { page: first });

      // Gemini numbers pages from 1 within the range; move them to the original page numbers.
      const read = splitPageMarkers(text);
      return read.map((p) => ({ page: p.page !== undefined ? first + p.page - 1 : first, text: p.text }));
    };

    const all: PageText[] = [];
    for (let first = 1; first <= pageCount; first += SCANNED_PAGES_PER_REQUEST) {
      all.push(...(await readRange(first, Math.min(pageCount, first + SCANNED_PAGES_PER_REQUEST - 1))));
    }
    return all;
  }

  /** Read a file into pages of text. */
  private async readPages(filePath: string, fileExt: string): Promise<PageText[]> {
    const buffer = await fs.readFile(filePath);

    if (fileExt === '.pdf') {
      const pages = await this.extractPdfPages(buffer).catch((error) => {
        logger.warn('PDF parser failed, falling back to Gemini', { error: error instanceof Error ? error.message : error });
        return [] as PageText[];
      });
      if (pages.some((p) => p.text.trim())) return pages;

      logger.info('PDF has no text layer, reading it with Gemini', { pages: pages.length });
      if (pages.length > 0) return this.readScannedPdf(buffer, pages.length);
      const { text } = await llmService.extractTextFromFile(buffer, 'application/pdf');
      return splitPageMarkers(text);
    }

    if (['.jpg', '.jpeg', '.png', '.gif', '.bmp'].includes(fileExt)) {
      const ocr = await this.ocrImage(filePath).catch(() => ({ text: '', confidence: 0 }));
      if (!needsGeminiOcr(ocr.text, ocr.confidence)) return [{ text: ocr.text }];
      logger.info('OCR result too weak, reading the image with Gemini', { confidence: ocr.confidence });
      const mime = fileExt === '.png' ? 'image/png' : fileExt === '.gif' ? 'image/gif' : fileExt === '.bmp' ? 'image/bmp' : 'image/jpeg';
      const { text } = await llmService.extractTextFromFile(buffer, mime);
      return [{ text }];
    }

    throw new Error(`Unsupported file type: ${fileExt}`);
  }

  // --------------------------------------------------------------- process

  /** The background job: read, chunk, embed, summarise if long, then save and mark ready. */
  private async processDocument(documentId: string, filePath: string): Promise<void> {
    const id = new mongoose.Types.ObjectId(documentId);
    try {
      const doc = await DocumentModel.findOne({ _id: id, status: 'processing' }).lean();
      if (!doc) return; // deleted, or already handled

      const pages = (await this.readPages(filePath, doc.fileType))
        .map((p) => ({ ...p, text: cleanText(p.text) }))
        .filter((p) => p.text);
      if (pages.length === 0) throw new Error('No text could be extracted from the file');

      const numbered = pages.some((p) => p.page !== undefined);
      const extractedText = numbered
        ? pages.map((p) => (p.page !== undefined ? `${pageMarker(p.page)}\n${p.text}` : p.text)).join('\n\n')
        : pages.map((p) => p.text).join('\n\n');
      const chunks = chunkPages(pages, CHUNK_SIZE, CHUNK_OVERLAP);

      // One request per 100 chunks. The file name is included so a chunk also matches questions about the file.
      const embeddings = await llmService.createEmbeddings(chunks.map((c) => `${doc.filename}\n${c.content}`));
      const embeddedChunks = embeddings.filter(Boolean).length;

      let overview: string | undefined;
      if (extractedText.length > OVERVIEW_MIN_CHARS) {
        overview = await llmService
          .summarizeDocument(doc.filename, sampleForOverview(chunks, OVERVIEW_INPUT_CHARS))
          .catch((error) => {
            logger.warn('Document overview failed; long documents will use excerpts only', { error });
            return undefined;
          });
      }

      const saved = await withTransaction(async (session) => {
        const opts = session ? { session } : {};
        // Only if the document still exists and is still processing (it may have been deleted meanwhile).
        const updated = await DocumentModel.findOneAndUpdate(
          { _id: id, status: 'processing' },
          {
            $set: {
              status: 'ready',
              extractedText,
              textLength: extractedText.length,
              overview,
              pageCount: numbered ? Math.max(...pages.map((p) => p.page ?? 0)) : undefined,
              totalChunks: chunks.length,
              embeddedChunks,
            },
            $unset: { sourcePath: 1, error: 1 },
          },
          { ...opts, new: true }
        );
        if (!updated) return false;
        await DocumentChunkModel.insertMany(
          chunks.map((c, i) => ({
            documentId: id,
            conversationId: doc.conversationId,
            userId: doc.userId,
            filename: doc.filename,
            chunkIndex: i,
            content: c.content,
            pageStart: c.pageStart,
            pageEnd: c.pageEnd,
            ...(embeddings[i] ? { embedding: embeddings[i] } : {}),
          })),
          opts
        );
        return true;
      });

      logger.info(saved ? 'Document ready' : 'Document was deleted while processing', {
        documentId,
        chunks: chunks.length,
        embeddedChunks,
        overview: !!overview,
        textLength: extractedText.length,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('Document processing failed', { documentId, error: message });
      const userMessage = USER_FACING_ERRORS.some((p) => p.test(message)) ? message : 'The file could not be processed.';
      await DocumentModel.updateOne(
        { _id: id, status: 'processing' },
        { $set: { status: 'failed', error: userMessage }, $unset: { sourcePath: 1 } }
      ).catch(() => undefined);
    } finally {
      await fs.remove(filePath).catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------- search

  /**
   * Hybrid search (meaning plus keywords, fused by rank) over document chunks.
   * Documents uploaded before chunks had their own collection are still searched, by keywords.
   */
  private async rankChunks(
    scope: { conversationId?: mongoose.Types.ObjectId; userId?: mongoose.Types.ObjectId | string },
    query: string,
    topK: number,
    queryEmbedding?: number[]
  ): Promise<DocumentChunk[]> {
    const ranker = new HybridRanker<DocumentChunk>({
      query,
      queryEmbedding,
      k: topK,
      semanticThreshold: CHUNK_SEMANTIC_THRESHOLD,
    });

    const cursor = DocumentChunkModel.find(scope).select('+embedding').lean().cursor({ batchSize: 200 });
    for await (const c of cursor) {
      ranker.add(
        {
          id: c._id.toString(),
          documentId: c.documentId.toString(),
          filename: c.filename,
          chunkIndex: c.chunkIndex,
          content: c.content,
          pageStart: c.pageStart,
          pageEnd: c.pageEnd,
          createdAt: c.createdAt.toISOString(),
        },
        c.embedding,
        `${c.filename} ${c.content}`
      );
    }

    const legacy = await DocumentModel.find({ ...scope, 'chunks.0': { $exists: true } })
      .select('filename chunks createdAt')
      .lean();
    for (const doc of legacy) {
      for (const c of doc.chunks ?? []) {
        ranker.add(
          {
            id: c.id,
            documentId: doc._id.toString(),
            filename: doc.filename,
            chunkIndex: c.chunkIndex,
            content: c.content,
            pageStart: c.pageNumber,
            pageEnd: c.pageNumber,
            createdAt: doc.createdAt.toISOString(),
          },
          undefined,
          `${doc.filename} ${c.content}`
        );
      }
    }

    return ranker.results().map((r) => r.item);
  }

  /** Embed a query when the caller does not already have its embedding. Never throws. */
  private async embedQuery(query: string, given?: number[] | null): Promise<number[] | undefined> {
    if (given !== undefined) return given ?? undefined;
    return llmService.createEmbedding(query).catch(() => undefined);
  }

  /** True if there is anything to search, so no embedding is computed for nothing. */
  private async hasChunks(scope: Record<string, unknown>): Promise<boolean> {
    if (await DocumentChunkModel.exists(scope)) return true;
    return !!(await DocumentModel.exists({ ...scope, 'chunks.0': { $exists: true } }));
  }

  /** Best-matching chunks of the documents in one conversation. */
  async searchDocuments(query: string, conversationId: string, topK = 5, queryEmbedding?: number[] | null): Promise<DocumentChunk[]> {
    try {
      const scope = { conversationId: new mongoose.Types.ObjectId(conversationId) };
      if (!(await this.hasChunks(scope))) return [];
      return await this.rankChunks(scope, query, topK, await this.embedQuery(query, queryEmbedding));
    } catch (error) {
      logger.error('Document search failed', { error, conversationId });
      return [];
    }
  }

  /** Best-matching chunks across all of a user's documents (for chats that use previous knowledge). */
  async searchAllUserDocuments(query: string, userId: string, topK = 5, queryEmbedding?: number[] | null): Promise<DocumentChunk[]> {
    try {
      const scope = { userId: toUserQueryId(userId) };
      if (!(await this.hasChunks(scope))) return [];
      return await this.rankChunks(scope, query, topK, await this.embedQuery(query, queryEmbedding));
    } catch (error) {
      logger.error('User document search failed', { error, userId });
      return [];
    }
  }

  // ------------------------------------------------------------------ list

  /**
   * Documents of a conversation, newest first, in every status. The full text and legacy chunks
   * are left out, because this runs on every message; use getDocumentText when the text is needed.
   */
  async getConversationDocuments(conversationId: string): Promise<ProcessedDocument[]> {
    try {
      const documents = await DocumentModel.find({ conversationId: new mongoose.Types.ObjectId(conversationId) })
        .select('-chunks -extractedText')
        .sort({ createdAt: -1 });
      await this.fillMissingTextLength(documents);
      return documents.map(toProcessed);
    } catch (error) {
      logger.error('Get conversation documents error', { error, conversationId });
      return [];
    }
  }

  /**
   * The full text of a document, or its first `maxChars` characters. Only the requested part is
   * sent from MongoDB.
   */
  async getDocumentText(documentId: string, maxChars?: number): Promise<string> {
    if (!mongoose.Types.ObjectId.isValid(documentId)) return '';
    const text = maxChars ? { $substrCP: [{ $ifNull: ['$extractedText', ''] }, 0, maxChars] } : { $ifNull: ['$extractedText', ''] };
    const [row] = await DocumentModel.aggregate<{ text: string }>([
      { $match: { _id: new mongoose.Types.ObjectId(documentId) } },
      { $project: { _id: 0, text } },
    ]);
    return row?.text ?? '';
  }

  /**
   * Documents saved before textLength existed: compute it once inside MongoDB and store it, so
   * later lists never need the text. Documents still processing are skipped (their length is set
   * when they become ready). Runs only while such documents remain.
   */
  private async fillMissingTextLength(documents: IDocument[]): Promise<void> {
    const missing = documents.filter((d) => d.status !== 'processing' && (d.textLength === undefined || d.textLength === null));
    if (missing.length === 0) return;
    // An update pipeline computes the length from the stored text without sending the text here.
    await DocumentModel.updateMany(
      { _id: { $in: missing.map((d) => d._id) }, textLength: { $exists: false } },
      [{ $set: { textLength: { $strLenCP: { $ifNull: ['$extractedText', ''] } } } }]
    ).catch((error) => logger.warn('Could not fill in document text lengths', { error }));
    const rows = await DocumentModel.find({ _id: { $in: missing.map((d) => d._id) } })
      .select('textLength')
      .lean();
    const lengthById = new Map(rows.map((r) => [r._id.toString(), r.textLength ?? 0]));
    for (const doc of missing) doc.textLength = lengthById.get(doc.id) ?? 0;
  }

  /** One of the user's documents, or null. */
  async getDocument(documentId: string, userId: string): Promise<ProcessedDocument | null> {
    if (!mongoose.Types.ObjectId.isValid(documentId)) return null;
    const doc = await DocumentModel.findOne({ _id: documentId, userId: toUserQueryId(userId) }).select('-chunks -extractedText');
    if (!doc) return null;
    await this.fillMissingTextLength([doc]);
    return toProcessed(doc);
  }

  // ---------------------------------------------------------------- delete

  /** Delete one of the user's documents and its chunks. */
  async deleteDocument(documentId: string, userId: string): Promise<boolean> {
    if (!mongoose.Types.ObjectId.isValid(documentId)) return false;
    try {
      const id = new mongoose.Types.ObjectId(documentId);
      return await withTransaction(async (session) => {
        const opts = session ? { session } : {};
        const result = await DocumentModel.deleteOne({ _id: id, userId: toUserQueryId(userId) }, opts);
        if (result.deletedCount === 0) return false;
        await DocumentChunkModel.deleteMany({ documentId: id }, opts);
        return true;
      });
    } catch (error) {
      logger.error('Delete document error', { error, documentId, userId });
      return false;
    }
  }

  /** Delete every document (and chunk) in a conversation. */
  async clearConversationDocuments(conversationId: string): Promise<void> {
    const id = new mongoose.Types.ObjectId(conversationId);
    await withTransaction(async (session) => {
      const opts = session ? { session } : {};
      await DocumentChunkModel.deleteMany({ conversationId: id }, opts);
      await DocumentModel.deleteMany({ conversationId: id }, opts);
    });
  }
}

export const documentService = new DocumentService();
