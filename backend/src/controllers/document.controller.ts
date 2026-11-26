import { Request, Response } from 'express';
import * as fs from 'fs-extra';
import { documentService, ProcessedDocument } from '../services/document.service';
import { findOwnedConversation } from '../services/conversation.service';
import { logger } from '../utils/logger';
import { fail, ok } from '../utils/http';

/** Respond 404 and return false unless the conversation belongs to the requesting user. */
async function ownsConversation(req: Request, res: Response, conversationId: unknown): Promise<boolean> {
  const userId = req.user?.userId;
  if (!userId || typeof conversationId !== 'string' || !(await findOwnedConversation(conversationId, userId))) {
    fail(res, 404, 'CONVERSATION_NOT_FOUND', 'Conversation not found or access denied');
    return false;
  }
  return true;
}

/** Remove the temporary upload. Never throws. */
const discardUpload = (req: Request) => (req.file ? fs.remove(req.file.path).catch(() => undefined) : Promise.resolve());

/** The fields of a document the browser needs (no full text). */
function toDto(doc: ProcessedDocument) {
  return {
    id: doc.id,
    filename: doc.filename,
    fileType: doc.fileType,
    status: doc.status,
    error: doc.error ?? null,
    totalChunks: doc.totalChunks,
    embeddedChunks: doc.embeddedChunks,
    pageCount: doc.pageCount ?? null,
    hasOverview: !!doc.overview,
    textLength: doc.textLength,
    processedAt: doc.processedAt,
  };
}

export class DocumentController {
  /**
   * POST /api/documents/upload (multipart: file, conversationId)
   * Returns 202 at once with status "processing". Reading, chunking and embedding run in the
   * background; poll GET /api/documents/:id until the status is "ready" or "failed".
   */
  async upload(req: Request, res: Response): Promise<void> {
    if (!req.file) {
      fail(res, 400, 'FILE_REQUIRED', 'No file uploaded');
      return;
    }

    try {
      const { conversationId } = req.body;
      if (!conversationId) {
        await discardUpload(req);
        fail(res, 400, 'CONVERSATION_ID_REQUIRED', 'conversationId is required');
        return;
      }
      if (!(await ownsConversation(req, res, conversationId))) {
        await discardUpload(req);
        return;
      }

      const userId = req.user!.userId as string;
      logger.info('Upload accepted', { filename: req.file.originalname, size: req.file.size, userId, conversationId });

      // From here the background job owns the temporary file and deletes it when done.
      const doc = await documentService.acceptUpload(req.file.path, req.file.originalname, userId, conversationId);
      ok(res, { document: toDto(doc) }, 202);
    } catch (error) {
      await discardUpload(req);
      logger.error('Document upload failed', { error: error instanceof Error ? error.message : error, userId: req.user?.userId });
      fail(res, 500, 'DOCUMENT_UPLOAD_FAILED', 'Failed to accept the upload');
    }
  }

  /** GET /api/documents/:documentId - status and details of one of the user's documents. */
  async get(req: Request, res: Response): Promise<void> {
    try {
      const doc = await documentService.getDocument(req.params.documentId, req.user!.userId as string);
      if (!doc) {
        fail(res, 404, 'DOCUMENT_NOT_FOUND', 'Document not found');
        return;
      }
      ok(res, { document: toDto(doc) });
    } catch (error) {
      logger.error('Document lookup failed', { error, userId: req.user?.userId });
      fail(res, 500, 'DOCUMENT_LOOKUP_FAILED', 'Failed to load the document');
    }
  }

  /**
   * POST /api/documents/search  Body: { query, conversationId, topK? }
   * Response: { success, data: { query, results, totalResults } }
   */
  async search(req: Request, res: Response): Promise<void> {
    try {
      const { query, conversationId, topK = 5 } = req.body;
      if (!query) {
        fail(res, 400, 'QUERY_REQUIRED', 'Query is required');
        return;
      }
      if (!conversationId) {
        fail(res, 400, 'CONVERSATION_ID_REQUIRED', 'conversationId is required');
        return;
      }
      if (!(await ownsConversation(req, res, conversationId))) return;

      const results = await documentService.searchDocuments(String(query), conversationId, Math.min(20, Number(topK) || 5));

      ok(res, {
        query,
        results: results.map((chunk) => ({
          documentId: chunk.documentId,
          filename: chunk.filename,
          chunkIndex: chunk.chunkIndex,
          pageStart: chunk.pageStart ?? null,
          pageEnd: chunk.pageEnd ?? null,
          content: chunk.content,
          preview: chunk.content.length > 200 ? `${chunk.content.substring(0, 200)}...` : chunk.content,
        })),
        totalResults: results.length,
      });
    } catch (error) {
      logger.error('Document search failed', { error, userId: req.user?.userId });
      fail(res, 500, 'DOCUMENT_SEARCH_FAILED', 'Failed to search documents');
    }
  }

  /**
   * GET /api/documents/list?conversationId=...
   * Response: { success, data: { documents, totalDocuments } }
   */
  async list(req: Request, res: Response): Promise<void> {
    try {
      const { conversationId } = req.query;
      if (!conversationId || typeof conversationId !== 'string') {
        fail(res, 400, 'CONVERSATION_ID_REQUIRED', 'conversationId is required');
        return;
      }
      if (!(await ownsConversation(req, res, conversationId))) return;

      const documents = await documentService.getConversationDocuments(conversationId);
      ok(res, { documents: documents.map(toDto), totalDocuments: documents.length });
    } catch (error) {
      logger.error('Document list failed', { error, userId: req.user?.userId });
      fail(res, 500, 'DOCUMENT_LIST_FAILED', 'Failed to list documents');
    }
  }

  /** DELETE /api/documents/:documentId  (only the owner's documents can be deleted) */
  async delete(req: Request, res: Response): Promise<void> {
    try {
      const deleted = await documentService.deleteDocument(req.params.documentId, req.user!.userId as string);
      if (!deleted) {
        fail(res, 404, 'DOCUMENT_NOT_FOUND', 'Document not found');
        return;
      }
      ok(res, { deletedDocumentId: req.params.documentId });
    } catch (error) {
      logger.error('Document deletion failed', { error, userId: req.user?.userId });
      fail(res, 500, 'DOCUMENT_DELETE_FAILED', 'Failed to delete document');
    }
  }

  /** POST /api/documents/clear  Body: { conversationId } */
  async clear(req: Request, res: Response): Promise<void> {
    try {
      const { conversationId } = req.body;
      if (!conversationId) {
        fail(res, 400, 'CONVERSATION_ID_REQUIRED', 'conversationId is required');
        return;
      }
      if (!(await ownsConversation(req, res, conversationId))) return;

      await documentService.clearConversationDocuments(conversationId);
      ok(res, { cleared: true });
    } catch (error) {
      logger.error('Document clear failed', { error, userId: req.user?.userId });
      fail(res, 500, 'DOCUMENT_CLEAR_FAILED', 'Failed to clear documents');
    }
  }
}

export const documentController = new DocumentController();
