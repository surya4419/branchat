import mongoose, { ClientSession } from 'mongoose';
import { Summary, ISummary, MemoryKind } from '../models/Summary';
import { Message } from '../models/Message';
import { Conversation } from '../models/Conversation';
import { llmService } from './llm.service';
import { logger } from '../utils/logger';
import { config } from '../config/environment';
import { HybridRanker } from '../utils/ranking';
import { truncate, tokenize } from '../utils/text';
import { isGuestId, toUserQueryId } from '../utils/ids';

export interface MemoryEntry {
  /** Set for sub-chat memories. */
  subchatId: string;
  conversationId: string;
  userId: string;
  title: string;
  summary: string;
  keywords: string[];
  actions: string[];
  artifacts: string[];
}

export interface MemorySearchOptions {
  topK?: number;
  similarityThreshold?: number;
  excludeConversationId?: string;
  useEmbeddings?: boolean;
  /**
   * The query's embedding if the caller already has it, so it is not computed again.
   * Pass null when embedding was tried and failed (search then uses keywords only).
   */
  queryEmbedding?: number[] | null;
}

export interface MemorySearchResult {
  /** Memory id (use this to delete it). */
  id: string;
  kind: MemoryKind;
  conversationId: string;
  /** Title of the chat the memory belongs to (for a sub-chat memory: its parent chat). */
  conversationTitle?: string;
  subchatId?: string;
  title: string;
  /** Cosine similarity when the memory matched by meaning, otherwise the keyword score. */
  score: number;
  summary: string;
  keywords: string[];
  actions: string[];
  artifacts: string[];
  createdAt: Date;
}

/** A conversation is first summarised after its first exchange (one question and one answer). */
export const FIRST_CONVERSATION_SUMMARY_AT = 2;
/** After that it is re-summarised each time this many new messages have been added. */
export const CONVERSATION_RESUMMARY_EVERY = 6;
/** Pleasantries like "hi" or "thanks" are not worth a summary: the user needs this many meaningful words. */
const MIN_MEANINGFUL_WORDS = 2;
/** At most this many new messages are fed to the summariser per update. */
const MAX_MESSAGES_PER_UPDATE = 40;
const MAX_LIST_ITEMS = 15;

/**
 * Why a chat summary is being written:
 * - message: a reply was added (summarise only when enough new messages have accumulated)
 * - subchat-merged: a sub-chat was merged with context (refresh now so the summary includes it)
 * - subchat-removed: a merged sub-chat's context was removed (rebuild so the summary no longer mentions it)
 */
export type SummaryTrigger = 'message' | 'subchat-merged' | 'subchat-removed';
const TRIGGER_PRIORITY: Record<SummaryTrigger, number> = { message: 0, 'subchat-merged': 1, 'subchat-removed': 2 };

type Scope = { userId: string; isGuest: boolean; memoryOptIn: boolean };

const isObjectId = (id: string) => mongoose.Types.ObjectId.isValid(id);
const toObjectId = (id: string) => new mongoose.Types.ObjectId(id);
/** A registered user's id or a guest id: both can own memories. */
const isOwnerId = (id: string) => isGuestId(id) || isObjectId(id);

const toResult = (doc: ISummary | (Record<string, any> & { _id: mongoose.Types.ObjectId }), score: number): MemorySearchResult => ({
  id: doc._id.toString(),
  kind: doc.kind,
  conversationId: doc.conversationId.toString(),
  subchatId: doc.subchatId?.toString(),
  title: doc.title,
  score,
  summary: doc.content,
  keywords: doc.keywords ?? [],
  actions: doc.actions ?? [],
  artifacts: doc.artifacts ?? [],
  createdAt: doc.createdAt,
});

const unique = (...lists: string[][]) => Array.from(new Set(lists.flat())).slice(0, MAX_LIST_ITEMS);

/**
 * Long-term memory, stored in MongoDB.
 *
 * Two kinds of memory exist: a rolling summary of each main conversation, and the summary of
 * every sub-chat merged with context. Each carries a Gemini embedding and is found with hybrid
 * search (meaning plus keywords, fused by rank).
 */
export class MemoryService {
  private summarising = new Set<string>();
  private pending = new Map<string, { trigger: SummaryTrigger; scope: Scope }>();

  private async embed(text: string): Promise<number[] | undefined> {
    try {
      return await llmService.createEmbedding(text);
    } catch (error) {
      logger.warn('Could not embed memory, it will be searchable by keyword only', { error });
      return undefined;
    }
  }

  /** The text a memory's embedding is made from. */
  embeddingText(entry: { title: string; summary: string; keywords: string[]; artifacts: string[] }): string {
    return `${entry.title}\n${entry.summary}\n${entry.keywords.join(' ')}\n${entry.artifacts.join(' ')}`;
  }

  // ----------------------------------------------------------------- write

  /** Store (or update) the memory for a sub-chat merged with context. */
  async storeSubchatMemory(entry: MemoryEntry): Promise<void> {
    if (!isOwnerId(entry.userId)) return;

    const embedding = await this.embed(this.embeddingText(entry));
    await Summary.findOneAndUpdate(
      { kind: 'subchat', subchatId: entry.subchatId },
      {
        $set: {
          userId: toUserQueryId(entry.userId),
          kind: 'subchat',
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
    logger.info('Sub-chat memory stored', { subchatId: entry.subchatId, hasEmbedding: !!embedding });
  }

  /**
   * Create or refresh the rolling summary of a main conversation, including the sub-chats merged
   * into it with context. Safe to call after every reply: for 'message' it does nothing until enough
   * new messages have accumulated. Never throws. Only one summary per conversation runs at a time;
   * a merge or removal that arrives meanwhile is queued and runs right after.
   */
  async summarizeConversationIfNeeded(
    conversationId: string,
    scope: Scope,
    trigger: SummaryTrigger = 'message'
  ): Promise<'created' | 'updated' | 'skipped'> {
    if (!scope.memoryOptIn || !isOwnerId(scope.userId) || !isObjectId(conversationId)) return 'skipped';

    if (this.summarising.has(conversationId)) {
      // A new message is picked up by the next reply anyway. Sub-chat changes must not be lost.
      if (trigger !== 'message') {
        const queued = this.pending.get(conversationId);
        if (!queued || TRIGGER_PRIORITY[trigger] > TRIGGER_PRIORITY[queued.trigger]) {
          this.pending.set(conversationId, { trigger, scope });
        }
      }
      return 'skipped';
    }

    this.summarising.add(conversationId);
    try {
      return await this.writeConversationSummary(conversationId, scope, trigger);
    } catch (error) {
      logger.warn('Failed to summarise conversation into memory', { conversationId, trigger, error });
      return 'skipped';
    } finally {
      this.summarising.delete(conversationId);
      const next = this.pending.get(conversationId);
      if (next) {
        this.pending.delete(conversationId);
        void this.summarizeConversationIfNeeded(conversationId, next.scope, next.trigger);
      }
    }
  }

  private async writeConversationSummary(
    conversationId: string,
    scope: Scope,
    trigger: SummaryTrigger
  ): Promise<'created' | 'updated' | 'skipped'> {
    const conversationObjectId = toObjectId(conversationId);
    const chatFilter = { conversationId: conversationObjectId, role: { $in: ['user', 'assistant'] } };
    const total = await Message.countDocuments(chatFilter);
    const existing = await Summary.findOne({ kind: 'conversation', conversationId: conversationObjectId });

    // A removal rebuilds from scratch: the old summary may mention the removed sub-chat.
    const rebuild = trigger === 'subchat-removed';
    if (rebuild && !existing) return 'skipped';
    if (total === 0) return 'skipped';

    if (trigger === 'message') {
      const covered = existing?.sourceMessageCount ?? 0;
      const due = existing ? total - covered >= CONVERSATION_RESUMMARY_EVERY : total >= FIRST_CONVERSATION_SUMMARY_AT;
      if (!due) return 'skipped';
      if (!existing) {
        const userText = (await Message.find({ ...chatFilter, role: 'user' }).limit(5).select('content').lean())
          .map((m) => m.content)
          .join(' ');
        if (tokenize(userText).length < MIN_MEANINGFUL_WORDS) return 'skipped';
      }
    }

    const conversation = await Conversation.findById(conversationObjectId).select('title userId').lean();
    if (!conversation) return 'skipped';

    const continueFrom = rebuild ? undefined : existing?.summarizedUpTo;
    const newMessages = (
      await Message.find({ ...chatFilter, ...(continueFrom ? { createdAt: { $gt: continueFrom } } : {}) })
        .sort({ createdAt: -1 })
        .limit(MAX_MESSAGES_PER_UPDATE)
        .lean()
    ).reverse();
    if (trigger === 'message' && newMessages.length === 0) return 'skipped';

    // Every sub-chat currently merged into this chat with context.
    const branches = await Message.find({
      conversationId: conversationObjectId,
      role: 'system',
      'metadata.kind': 'subchat_summary',
    })
      .sort({ createdAt: 1 })
      .select('content')
      .lean();

    const useEarlierSummary = !!existing && !rebuild;
    const transcript = newMessages
      .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${truncate(m.content, 1500)}`)
      .join('\n\n');
    const sections = [`This is the main conversation titled "${conversation.title}".`];
    if (useEarlierSummary) sections.push(`Summary of the earlier part:\n${existing!.content}`);
    if (transcript) sections.push(useEarlierSummary ? `New messages since then:\n\n${transcript}` : transcript);
    if (branches.length > 0) {
      sections.push(
        `Sub-chats the user branched off into and merged back into this chat:\n${branches
          .map((b, i) => `${i + 1}. ${truncate(b.content, 1500)}`)
          .join('\n\n')}`
      );
    }
    sections.push(
      `Write one ${useEarlierSummary ? 'updated ' : ''}summary that covers the whole conversation${
        branches.length > 0 ? ', including what was learned in its sub-chats' : ''
      }.`
    );

    const result = await llmService.summarizeText(sections.join('\n\n'));
    // On a rebuild the old lists are dropped too, since they may come from the removed sub-chat.
    const prior = useEarlierSummary ? existing! : null;
    const entry = {
      title: conversation.title,
      summary: result.summary,
      keywords: unique(result.keywords, prior?.keywords ?? []),
      artifacts: unique(result.artifacts, prior?.artifacts ?? []),
      actions: unique(result.actions, prior?.actions ?? []),
    };
    const embedding = await this.embed(this.embeddingText(entry));

    // The chat may have been deleted while the summary was being written.
    if (!(await Conversation.exists({ _id: conversationObjectId }))) return 'skipped';

    await Summary.findOneAndUpdate(
      { kind: 'conversation', conversationId: conversationObjectId },
      {
        $set: {
          userId: toUserQueryId(scope.userId),
          kind: 'conversation',
          conversationId: conversationObjectId,
          title: entry.title.slice(0, 200),
          content: entry.summary.slice(0, 5000),
          keywords: entry.keywords.map((k) => k.slice(0, 50)),
          actions: entry.actions,
          artifacts: entry.artifacts,
          sourceMessageCount: total,
          summarizedUpTo: newMessages.length > 0 ? newMessages[newMessages.length - 1].createdAt : existing?.summarizedUpTo,
          ...(embedding ? { embedding } : {}),
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    logger.info('Conversation memory saved', { conversationId, trigger, messages: total, branches: branches.length });
    return existing ? 'updated' : 'created';
  }

  /** Add the title of each memory's chat (one query for all of them). */
  private async withConversationTitles(results: MemorySearchResult[]): Promise<MemorySearchResult[]> {
    if (results.length === 0) return results;
    const ids = Array.from(new Set(results.map((r) => r.conversationId))).filter(isObjectId).map(toObjectId);
    const conversations = await Conversation.find({ _id: { $in: ids } }).select('title').lean();
    const titles = new Map(conversations.map((c) => [c._id.toString(), c.title]));
    return results.map((r) => ({ ...r, conversationTitle: titles.get(r.conversationId) }));
  }

  // ----------------------------------------------------------------- search

  /**
   * Find memories relevant to a query using hybrid search over all of the user's memories
   * (no recency cap). Never throws: failures return no results.
   */
  async searchMemories(query: string, userId: string, options: MemorySearchOptions = {}): Promise<MemorySearchResult[]> {
    const {
      topK = config.memory.topK,
      similarityThreshold = config.memory.similarityThreshold,
      excludeConversationId,
      useEmbeddings = true,
    } = options;

    if (!isOwnerId(userId) || !query.trim()) return [];

    try {
      let queryEmbedding: number[] | undefined = options.queryEmbedding ?? undefined;
      if (useEmbeddings && options.queryEmbedding === undefined) {
        try {
          queryEmbedding = await llmService.createEmbedding(query);
        } catch (error) {
          logger.warn('Query embedding failed, falling back to keyword search', { error });
        }
      }

      const filter: Record<string, unknown> = { userId: toUserQueryId(userId) };
      if (excludeConversationId && isObjectId(excludeConversationId)) {
        filter.conversationId = { $ne: toObjectId(excludeConversationId) };
      }

      const ranker = new HybridRanker<ISummary>({ query, queryEmbedding, k: topK, semanticThreshold: similarityThreshold });
      const cursor = Summary.find(filter).select('+embedding').lean().cursor({ batchSize: 200 });
      for await (const doc of cursor) {
        ranker.add(
          doc as unknown as ISummary,
          doc.embedding,
          `${doc.title} ${doc.content} ${(doc.keywords ?? []).join(' ')} ${(doc.artifacts ?? []).join(' ')}`
        );
      }

      return await this.withConversationTitles(ranker.results().map((r) => toResult(r.item, r.semantic || r.keyword)));
    } catch (error) {
      logger.error('Memory search failed', { userId, error });
      return [];
    }
  }

  // --------------------------------------------------------------- manage

  /** Paginated list of a user's memories (newest first). */
  async listMemories(userId: string, page = 1, limit = 20): Promise<{ items: MemorySearchResult[]; total: number }> {
    if (!isOwnerId(userId)) return { items: [], total: 0 };
    const filter = { userId: toUserQueryId(userId) };
    const [docs, total] = await Promise.all([
      Summary.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Summary.countDocuments(filter),
    ]);
    return { total, items: await this.withConversationTitles(docs.map((doc) => toResult(doc, 1))) };
  }

  /** Delete a memory by its id. Returns false when the user has no such memory. */
  async deleteMemory(userId: string, memoryId: string): Promise<boolean> {
    if (!isOwnerId(userId) || !isObjectId(memoryId)) return false;
    const result = await Summary.deleteOne({ _id: toObjectId(memoryId), userId: toUserQueryId(userId) });
    return result.deletedCount > 0;
  }

  /** Delete the memory created from a sub-chat, if any. */
  async deleteSubchatMemory(userId: string, subchatId: string): Promise<boolean> {
    if (!isOwnerId(userId) || !isObjectId(subchatId)) return false;
    const result = await Summary.deleteOne({ kind: 'subchat', subchatId: toObjectId(subchatId), userId: toUserQueryId(userId) });
    return result.deletedCount > 0;
  }

  /** Remove every memory belonging to a user (used on account deletion). */
  async deleteAllForUser(userId: string, session?: ClientSession): Promise<number> {
    if (!isOwnerId(userId)) return 0;
    const result = await Summary.deleteMany({ userId: toUserQueryId(userId) }, session ? { session } : {});
    return result.deletedCount ?? 0;
  }

  async getUserMemoryStats(userId: string): Promise<{
    totalMemories: number;
    conversationMemories: number;
    subchatMemories: number;
    oldestMemory?: Date;
    newestMemory?: Date;
  }> {
    if (!isOwnerId(userId)) return { totalMemories: 0, conversationMemories: 0, subchatMemories: 0 };
    const docs = await Summary.find({ userId: toUserQueryId(userId) }).select('kind createdAt').sort({ createdAt: 1 }).lean();
    return {
      totalMemories: docs.length,
      conversationMemories: docs.filter((d) => d.kind === 'conversation').length,
      subchatMemories: docs.filter((d) => d.kind === 'subchat').length,
      oldestMemory: docs[0]?.createdAt,
      newestMemory: docs[docs.length - 1]?.createdAt,
    };
  }

  /** Re-embed every memory, for example after changing the embedding model. */
  async reembedAll(): Promise<number> {
    let count = 0;
    const cursor = Summary.find({}).lean().cursor({ batchSize: 50 });
    for await (const doc of cursor) {
      const embedding = await this.embed(
        this.embeddingText({
          title: doc.title,
          summary: doc.content,
          keywords: doc.keywords ?? [],
          artifacts: doc.artifacts ?? [],
        })
      );
      if (embedding) {
        await Summary.updateOne({ _id: doc._id }, { $set: { embedding } });
        count++;
      }
    }
    return count;
  }
}

export const memoryService = new MemoryService();
