import mongoose from 'mongoose';
import { Summary } from '../models/Summary';
import { elasticService, MemoryDocument } from './elastic.service';
import { llmService } from './llm.service';
import { logger } from '../utils/logger';
import { config } from '../config/environment';
import { cosineSimilarity, tokenize } from '../utils/text';

export interface MemoryEntry {
  subchatId: string;
  conversationId: string;
  userId: string;
  title: string;
  summary: string;
  keywords: string[];
  actions: string[];
  artifacts: string[];
  createdAt: Date;
  mergedAt: Date;
}

export interface MemorySearchOptions {
  topK?: number;
  similarityThreshold?: number;
  excludeConversationId?: string;
  useEmbeddings?: boolean;
}

export interface MemorySearchResult {
  subchatId: string;
  conversationId?: string;
  title?: string;
  score: number;
  summary: string;
  keywords: string[];
  actions: string[];
  artifacts: string[];
  createdAt: Date;
}

const isObjectId = (id: string) => mongoose.Types.ObjectId.isValid(id);

/**
 * Long-term memory built from merged sub-chat summaries.
 *
 * MongoDB is the source of truth and is always available. When Elasticsearch
 * is configured and reachable it is used as the search engine; otherwise
 * search runs against MongoDB (embedding cosine similarity, with keyword
 * matching as a fallback).
 */
export class MemoryService {
  /** Store (or update) the memory for a merged sub-chat. */
  async storeMemory(entry: MemoryEntry): Promise<void> {
    if (!isObjectId(entry.userId)) {
      // Guests have no persistent identity, so there is nothing to remember across sessions.
      logger.debug('Skipping memory storage for non-persistent user', { userId: entry.userId });
      return;
    }

    let embedding: number[] | undefined;
    try {
      embedding = await llmService.createEmbedding(
        `${entry.title}\n${entry.summary}\n${entry.keywords.join(' ')}\n${entry.artifacts.join(' ')}`
      );
    } catch (error) {
      logger.warn('Could not embed memory, it will be searchable by keyword only', {
        subchatId: entry.subchatId,
        error,
      });
    }

    await Summary.findOneAndUpdate(
      { subchatId: entry.subchatId },
      {
        $set: {
          userId: entry.userId,
          conversationId: entry.conversationId,
          title: entry.title.slice(0, 200),
          content: entry.summary.slice(0, 5000),
          keywords: entry.keywords.map((k) => k.slice(0, 50)),
          actions: entry.actions,
          artifacts: entry.artifacts,
          ...(embedding ? { embedding } : {}),
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    if (elasticService.isAvailable()) {
      try {
        const document: Omit<MemoryDocument, 'embedding'> = {
          summary: entry.summary,
          keywords: entry.keywords,
          actions: entry.actions,
          artifacts: entry.artifacts,
          conversationId: entry.conversationId,
          subchatId: entry.subchatId,
          userId: entry.userId,
          createdAt: entry.createdAt,
          mergedAt: entry.mergedAt,
        };
        await elasticService.upsertSummary(entry.subchatId, document, embedding);
      } catch (error) {
        logger.warn('Elasticsearch indexing failed, memory is still stored in MongoDB', {
          subchatId: entry.subchatId,
          error,
        });
      }
    }

    logger.info('Memory stored', { subchatId: entry.subchatId, hasEmbedding: !!embedding });
  }

  /** Find memories relevant to a query. Never throws: failures return no results. */
  async searchMemories(
    query: string,
    userId: string,
    options: MemorySearchOptions = {}
  ): Promise<MemorySearchResult[]> {
    const {
      topK = config.memory.topK,
      similarityThreshold = config.memory.similarityThreshold,
      excludeConversationId,
      useEmbeddings = true,
    } = options;

    if (!isObjectId(userId) || !query.trim()) return [];

    try {
      let queryEmbedding: number[] | undefined;
      if (useEmbeddings) {
        try {
          queryEmbedding = await llmService.createEmbedding(query);
        } catch (error) {
          logger.warn('Query embedding failed, falling back to keyword search', { error });
        }
      }

      if (elasticService.isAvailable()) {
        const hits = await elasticService.search(query, userId, {
          topK,
          embedding: queryEmbedding,
          similarityThreshold,
          conversationId: excludeConversationId,
        });
        if (hits.length > 0) {
          return hits.map((hit) => ({
            subchatId: hit.id,
            conversationId: hit.document.conversationId,
            score: hit.score,
            summary: hit.document.summary,
            keywords: hit.document.keywords ?? [],
            actions: hit.document.actions ?? [],
            artifacts: hit.document.artifacts ?? [],
            createdAt: hit.document.createdAt,
          }));
        }
        // Fall through to MongoDB so memories saved while Elasticsearch was down are still found.
      }

      return await this.searchMongo(query, userId, {
        topK,
        similarityThreshold,
        excludeConversationId,
        queryEmbedding,
      });
    } catch (error) {
      logger.error('Memory search failed', { userId, error });
      return [];
    }
  }

  private async searchMongo(
    query: string,
    userId: string,
    opts: {
      topK: number;
      similarityThreshold: number;
      excludeConversationId?: string;
      queryEmbedding?: number[];
    }
  ): Promise<MemorySearchResult[]> {
    const filter: Record<string, unknown> = { userId: new mongoose.Types.ObjectId(userId) };
    if (opts.excludeConversationId && isObjectId(opts.excludeConversationId)) {
      filter.conversationId = { $ne: new mongoose.Types.ObjectId(opts.excludeConversationId) };
    }

    const docs = await Summary.find(filter).select('+embedding').sort({ createdAt: -1 }).limit(300).lean();
    const queryTerms = new Set(tokenize(query));

    const scored = docs
      .map((doc) => {
        let score = 0;
        if (opts.queryEmbedding && doc.embedding && doc.embedding.length > 0) {
          const similarity = cosineSimilarity(opts.queryEmbedding, doc.embedding);
          if (similarity >= opts.similarityThreshold) score = similarity;
        }
        if (score === 0 && queryTerms.size > 0) {
          const haystack = new Set(
            tokenize(`${doc.title} ${doc.content} ${(doc.keywords ?? []).join(' ')}`)
          );
          let overlap = 0;
          queryTerms.forEach((term) => {
            if (haystack.has(term)) overlap++;
          });
          // Require at least two matching terms, or full coverage of a very short query.
          if (overlap >= 2 || (queryTerms.size === 1 && overlap === 1)) {
            score = Math.min(0.59, overlap / queryTerms.size);
          }
        }
        return { doc, score };
      })
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, opts.topK);

    return scored.map(({ doc, score }) => ({
      subchatId: doc.subchatId.toString(),
      conversationId: doc.conversationId.toString(),
      title: doc.title,
      score,
      summary: doc.content,
      keywords: doc.keywords ?? [],
      actions: doc.actions ?? [],
      artifacts: doc.artifacts ?? [],
      createdAt: doc.createdAt,
    }));
  }

  /** Paginated list of a user's memories (newest first). */
  async listMemories(
    userId: string,
    page = 1,
    limit = 20
  ): Promise<{ items: MemorySearchResult[]; total: number }> {
    if (!isObjectId(userId)) return { items: [], total: 0 };
    const filter = { userId: new mongoose.Types.ObjectId(userId) };
    const [docs, total] = await Promise.all([
      Summary.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Summary.countDocuments(filter),
    ]);
    return {
      total,
      items: docs.map((doc) => ({
        subchatId: doc.subchatId.toString(),
        conversationId: doc.conversationId.toString(),
        title: doc.title,
        score: 1,
        summary: doc.content,
        keywords: doc.keywords ?? [],
        actions: doc.actions ?? [],
        artifacts: doc.artifacts ?? [],
        createdAt: doc.createdAt,
      })),
    };
  }

  /** Delete a memory. Returns false when the user has no such memory. */
  async deleteMemory(userId: string, subchatId: string): Promise<boolean> {
    if (!isObjectId(userId) || !isObjectId(subchatId)) return false;
    const result = await Summary.deleteOne({
      subchatId,
      userId: new mongoose.Types.ObjectId(userId),
    });
    if (result.deletedCount === 0) return false;

    if (elasticService.isAvailable()) {
      try {
        await elasticService.deleteMemory(subchatId);
      } catch (error) {
        logger.warn('Failed to delete memory from Elasticsearch', { subchatId, error });
      }
    }
    return true;
  }

  /** Remove every memory belonging to a user (used on account deletion). */
  async deleteAllForUser(userId: string): Promise<number> {
    if (!isObjectId(userId)) return 0;
    const result = await Summary.deleteMany({ userId: new mongoose.Types.ObjectId(userId) });
    if (elasticService.isAvailable()) {
      try {
        await elasticService.cleanupMemories({ userId });
      } catch (error) {
        logger.warn('Failed to purge user memories from Elasticsearch', { userId, error });
      }
    }
    return result.deletedCount ?? 0;
  }

  /** Clean up old memories for a user. */
  async cleanupUserMemories(
    userId: string,
    options: { olderThanDays?: number; maxEntries?: number } = {}
  ): Promise<{ deleted: number }> {
    if (!isObjectId(userId)) return { deleted: 0 };
    const userObjectId = new mongoose.Types.ObjectId(userId);
    let deleted = 0;

    if (options.olderThanDays) {
      const cutoff = new Date(Date.now() - options.olderThanDays * 24 * 60 * 60 * 1000);
      const old = await Summary.find({ userId: userObjectId, createdAt: { $lt: cutoff } })
        .select('subchatId')
        .lean();
      for (const doc of old) {
        if (await this.deleteMemory(userId, doc.subchatId.toString())) deleted++;
      }
    }

    if (options.maxEntries) {
      const excess = await Summary.find({ userId: userObjectId })
        .sort({ createdAt: -1 })
        .skip(options.maxEntries)
        .select('subchatId')
        .lean();
      for (const doc of excess) {
        if (await this.deleteMemory(userId, doc.subchatId.toString())) deleted++;
      }
    }

    return { deleted };
  }

  async getUserMemoryStats(userId: string): Promise<{
    totalMemories: number;
    oldestMemory?: Date;
    newestMemory?: Date;
    averageKeywords: number;
    isElasticAvailable: boolean;
    hasVectorSupport: boolean;
  }> {
    const base = {
      isElasticAvailable: elasticService.isAvailable(),
      hasVectorSupport: elasticService.supportsVectorSearch(),
    };
    if (!isObjectId(userId)) {
      return { totalMemories: 0, averageKeywords: 0, ...base };
    }
    const docs = await Summary.find({ userId: new mongoose.Types.ObjectId(userId) })
      .select('keywords createdAt')
      .sort({ createdAt: 1 })
      .lean();
    const totalKeywords = docs.reduce((sum, d) => sum + (d.keywords?.length ?? 0), 0);
    return {
      totalMemories: docs.length,
      oldestMemory: docs[0]?.createdAt,
      newestMemory: docs[docs.length - 1]?.createdAt,
      averageKeywords: docs.length ? Math.round(totalKeywords / docs.length) : 0,
      ...base,
    };
  }

  /** Memory is always available because MongoDB is the source of truth. */
  isAvailable(): boolean {
    return true;
  }

  isElasticAvailable(): boolean {
    return elasticService.isAvailable();
  }

  supportsVectorSearch(): boolean {
    return true;
  }

  /** Connect the optional Elasticsearch index. Failure is non-fatal. */
  async initialize(): Promise<void> {
    if (!config.elastic.url) {
      logger.info('Elasticsearch not configured, memory will use MongoDB search');
      return;
    }
    try {
      await elasticService.initialize();
      logger.info('Memory service connected to Elasticsearch');
    } catch (error) {
      logger.warn('Elasticsearch unavailable, memory will use MongoDB search', { error });
    }
  }
}

export const memoryService = new MemoryService();
