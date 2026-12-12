import mongoose from 'mongoose';
import { Message } from '../models/Message';
import { Conversation, IConversation } from '../models/Conversation';
import { llmService } from './llm.service';
import { memoryService } from './memory.service';
import { documentService } from './document.service';
import { logger } from '../utils/logger';
import { LLMMessage } from '../types';
import { HybridRanker } from '../utils/ranking';
import { truncate } from '../utils/text';
import { pageLabel } from '../utils/chunking';
import type { DocumentChunk } from './document.service';
import { toUserQueryId } from '../utils/ids';

const LIMITS = {
  historyMessages: 40, // recent user/assistant messages sent to the model
  historyFullMessages: 10, // the newest messages are always sent in full
  historyOlderMaxChars: 4000, // older messages are cut to this length so long answers cannot bloat the prompt
  memoryHits: 5, // merged sub-chat memories from other conversations
  pastMessageHits: 6, // best-matching messages from other conversations
  pastMessageThreshold: 0.55,
  recentConversations: 3, // always-on digest of the latest other conversations
  documentChunks: 5,
  firstMessageChunks: 8, // excerpts sent with the overview on the first message about a long document
  fullTextMaxChars: 30_000, // documents up to this length are sent in full on the first message (about 8,000 tokens)
  answerAllMaxChars: 300_000, // cap for "answer every question in the document"
  subchatHistoryMessages: 30,
};

export const BASE_SYSTEM_PROMPT = `You are BranChat, an AI assistant. When asked who you are, say you are BranChat.
You can see the full conversation history provided to you. Use it to stay consistent, refer back to earlier topics, and build on previous answers.
Format answers in Markdown when it helps readability.`;

export interface UserScope {
  userId: string;
  isGuest: boolean;
  memoryOptIn: boolean;
}

/** Messages shorter than this are not worth storing an embedding for. */
const MIN_EMBED_LENGTH = 20;

/**
 * The embedding of one piece of text, computed at most once and shared by everything that
 * needs it during a request (storing it on the message, memory search, past-message search).
 * Resolves to undefined if the embedding call fails, so callers fall back to keyword search.
 */
export type SharedEmbedding = Promise<number[] | undefined>;

/**
 * Keep the newest `keepFull` messages intact and cut every older one to `maxChars`,
 * so a few very long answers cannot make the prompt huge. Input and output are in
 * chronological order (oldest first).
 */
export function capHistory(
  messages: LLMMessage[],
  keepFull: number = LIMITS.historyFullMessages,
  maxChars: number = LIMITS.historyOlderMaxChars
): LLMMessage[] {
  const firstFull = Math.max(0, messages.length - keepFull);
  return messages.map((m, i) =>
    i >= firstFull || m.content.length <= maxChars
      ? m
      : { ...m, content: `${m.content.slice(0, maxChars)}\n\n[... earlier message shortened ...]` }
  );
}

export interface BuiltPrompt {
  systemPrompt: string;
  /** True when the user asked to answer every question in an uploaded document. */
  answerAllQuestions: boolean;
  meta: {
    subchatSummaries: number;
    memories: number;
    pastMessages: number;
    documents: boolean;
  };
}

const ANSWER_ALL_REGEX = /answer.*question|give.*answer|provide.*answer|solve.*question/i;

export class ContextService {
  /** Recent user/assistant messages in chronological order (system messages excluded). */
  async getHistory(conversationId: string, limit = LIMITS.historyMessages): Promise<LLMMessage[]> {
    const messages = await Message.find({
      conversationId,
      role: { $in: ['user', 'assistant'] },
    })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    return capHistory(messages.reverse().map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })));
  }

  /**
   * Summaries of sub-chats merged into this conversation with context saved.
   * Stored as system messages in the conversation so every later turn can see them.
   */
  async getMergedSubchatContext(conversationId: string): Promise<{ text: string | null; count: number }> {
    const summaries = await Message.find({
      conversationId,
      role: 'system',
      'metadata.kind': 'subchat_summary',
    })
      .sort({ createdAt: 1 })
      .lean();

    if (summaries.length === 0) return { text: null, count: 0 };

    const body = summaries.map((m, i) => `${i + 1}. ${m.content}`).join('\n\n');
    return {
      count: summaries.length,
      text: `SUB-CHAT CONTEXT: The user explored side topics in focused sub-chats and merged the results into this conversation. Treat these findings as part of what has been discussed:\n\n${body}`,
    };
  }

  /**
   * Knowledge from the user's other conversations: long-term memories (merged
   * sub-chat summaries, including artifacts), semantically similar past
   * messages, and a short digest of the most recent conversations.
   */
  async getPreviousKnowledge(
    scope: UserScope,
    conversationId: string,
    query: string,
    queryEmbedding: SharedEmbedding = this.embedOnce(query)
  ): Promise<{ text: string | null; memories: number; pastMessages: number }> {
    const sections: string[] = [];
    // One embedding of the question, used for both searches below.
    const embedding = await queryEmbedding;
    let memories = 0;
    let pastMessages = 0;

    // 1. Long-term memory (registered users who allow it, and guests for their own session)
    if (scope.memoryOptIn) {
      const hits = await memoryService.searchMemories(query, scope.userId, {
        topK: LIMITS.memoryHits,
        excludeConversationId: conversationId,
        queryEmbedding: embedding ?? null,
      });
      if (hits.length > 0) {
        memories = hits.length;
        const lines = hits.map((h, i) => {
          const label =
            h.kind === 'conversation'
              ? `Chat: ${h.title}`
              : `Sub-chat of "${h.conversationTitle ?? 'an earlier chat'}": ${h.title}`;
          const parts = [`${i + 1}. [${label}] ${h.summary}`];
          if (h.actions.length) parts.push(`   Decisions/actions: ${h.actions.join('; ')}`);
          if (h.artifacts.length) parts.push(`   Artifacts: ${h.artifacts.join('; ')}`);
          return parts.join('\n');
        });
        sections.push(`LONG-TERM MEMORY (summaries of the user's earlier chats and sub-chats):\n${lines.join('\n')}`);
      }
    }

    // 2. Semantically similar messages from other conversations
    const otherConversations = await Conversation.find({
      userId: toUserQueryId(scope.userId),
      _id: { $ne: new mongoose.Types.ObjectId(conversationId) },
    })
      .sort({ lastMessageAt: -1 })
      .select('_id title lastMessageAt')
      .limit(200)
      .lean();

    if (otherConversations.length > 0) {
      const titleById = new Map(otherConversations.map((c) => [c._id.toString(), c.title]));
      try {
        // Every user and assistant message from the user's other conversations is considered,
        // streamed in batches so memory use stays flat however long the history is.
        const ranker = new HybridRanker<{ role: string; content: string; conversationId: string }>({
          query,
          queryEmbedding: embedding,
          k: LIMITS.pastMessageHits,
          semanticThreshold: LIMITS.pastMessageThreshold,
        });
        const cursor = Message.find({
          conversationId: { $in: otherConversations.map((c) => c._id) },
          role: { $in: ['user', 'assistant'] },
        })
          .select('+embedding role content conversationId')
          .lean()
          .cursor({ batchSize: 200 });
        for await (const m of cursor) {
          ranker.add({ role: m.role, content: m.content, conversationId: m.conversationId.toString() }, m.embedding, m.content);
        }

        const ranked = ranker.results();
        if (ranked.length > 0) {
          pastMessages = ranked.length;
          const lines = ranked.map(
            ({ item }) =>
              `- (${titleById.get(item.conversationId) ?? 'Earlier chat'}) ${item.role === 'user' ? 'User' : 'Assistant'}: ${truncate(item.content, 600)}`
          );
          sections.push(`RELEVANT EARLIER MESSAGES:\n${lines.join('\n')}`);
        }
      } catch (error) {
        logger.warn('Search over past conversations failed', { error });
      }

      // 3. Digest of the latest conversations (helps with "what did we talk about?" questions)
      const digests: string[] = [];
      for (const conv of otherConversations.slice(0, LIMITS.recentConversations)) {
        const recent = await Message.find({
          conversationId: conv._id,
          role: { $in: ['user', 'assistant'] },
        })
          .sort({ createdAt: -1 })
          .limit(2)
          .lean();
        if (recent.length === 0) continue;
        const lines = recent
          .reverse()
          .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${truncate(m.content, 240)}`);
        digests.push(
          `"${conv.title}" (${new Date(conv.lastMessageAt).toLocaleDateString('en-US')})\n${lines.join('\n')}`
        );
      }
      if (digests.length > 0) {
        sections.push(`RECENT CONVERSATIONS:\n${digests.join('\n---\n')}`);
      }
    }

    if (sections.length === 0) return { text: null, memories, pastMessages };

    return {
      memories,
      pastMessages,
      text: `PREVIOUS KNOWLEDGE: The user chose to let this chat draw on their earlier conversations. Use the information below when it is relevant, and say so when you rely on it. Ignore it when it is not relevant.\n\n${sections.join('\n\n')}`,
    };
  }

  /**
   * Context from uploaded documents: this conversation's documents, or, in a chat that uses
   * previous knowledge and has none, the user's documents from earlier chats.
   * `getEmbedding` returns the question's shared embedding; it is only called if a search runs.
   */
  async getDocumentContext(
    conversation: IConversation,
    userId: string,
    query: string,
    isFirstMessage: boolean,
    getEmbedding: () => SharedEmbedding = () => this.embedOnce(query)
  ): Promise<{ text: string | null; answerAllQuestions: boolean }> {
    try {
      const conversationId = conversation.id as string;
      // Newest first, without the full text: it is loaded below only when the prompt uses it.
      const all = await documentService.getConversationDocuments(conversationId);
      const docs = all.filter((d) => d.status === 'ready');
      const processing = all.filter((d) => d.status === 'processing').map((d) => `"${d.filename}"`);
      // Tell the model about files that are not ready, so it does not pretend to have read them.
      const pendingNote = processing.length
        ? `\n\nNote: ${processing.join(', ')} ${processing.length === 1 ? 'is' : 'are'} still being processed and cannot be read yet. If the user asks about ${processing.length === 1 ? 'it' : 'them'}, say so and ask them to try again in a moment.`
        : '';
      const answerAll = ANSWER_ALL_REGEX.test(query);
      const formatChunks = (chunks: DocumentChunk[]) =>
        chunks
          .map((c, i) => {
            const where = pageLabel(c.pageStart, c.pageEnd);
            return `[Excerpt ${i + 1}: ${c.filename}${where ? `, ${where}` : ''}]\n${c.content}`;
          })
          .join('\n\n---\n\n');
      const search = async (k: number) =>
        documentService.searchDocuments(query, conversationId, k, (await getEmbedding()) ?? null);

      if (docs.length > 0) {
        const latest = docs[0];

        if (answerAll) {
          const cut = latest.textLength > LIMITS.answerAllMaxChars;
          const text = await documentService.getDocumentText(latest.id, LIMITS.answerAllMaxChars);
          return {
            answerAllQuestions: true,
            text: `DOCUMENT CONTEXT: The user uploaded a document containing questions and wants every question answered.\n\n[Document: ${latest.filename}]\n${text}${cut ? '\n\n[The document continues but was too long to include in full. Answer the questions shown, then tell the user the rest was cut off.]' : ''}\n\nInstructions: identify every question in the document, answer each one in order using your own knowledge (format "Question N: ... / Answer: ..."), do not skip any, and finish by confirming how many questions you answered.${pendingNote}`,
          };
        }

        if (isFirstMessage && latest.textLength <= LIMITS.fullTextMaxChars) {
          const text = await documentService.getDocumentText(latest.id);
          return {
            answerAllQuestions: false,
            text: `DOCUMENT CONTEXT: The user uploaded "${latest.filename}". Full content (pages are marked "--- Page N ---"; cite page numbers when you use them):\n\n${text}${pendingNote}`,
          };
        }

        // A long document's first message, or any later message: the overview (if any) plus the best excerpts.
        const chunks = await search(isFirstMessage ? LIMITS.firstMessageChunks : LIMITS.documentChunks);
        const overview =
          isFirstMessage && latest.overview
            ? `Overview of "${latest.filename}"${latest.pageCount ? ` (${latest.pageCount} pages)` : ''}:\n${latest.overview}\n\n`
            : '';
        if (chunks.length > 0 || overview) {
          return {
            answerAllQuestions: false,
            text: `DOCUMENT CONTEXT: ${overview}${chunks.length ? `The most relevant excerpts from the user's uploaded documents (cite the file and page when you use them):\n\n${formatChunks(chunks)}` : ''}${pendingNote}`,
          };
        }
        const beginning = latest.overview ? '' : truncate(await documentService.getDocumentText(latest.id, 2001), 2000);
        return {
          answerAllQuestions: false,
          text: `DOCUMENT CONTEXT: The user uploaded "${latest.filename}". Nothing in it matched this question closely; here is ${latest.overview ? 'an overview' : 'its beginning'}:\n\n${latest.overview ?? beginning}${pendingNote}`,
        };
      }

      if (pendingNote) {
        return { answerAllQuestions: false, text: `DOCUMENT CONTEXT:${pendingNote}` };
      }

      if (conversation.usePreviousKnowledge) {
        const embedding = await getEmbedding();
        const chunks = await documentService.searchAllUserDocuments(query, userId, LIMITS.documentChunks, embedding ?? null);
        if (chunks.length > 0) {
          return {
            answerAllQuestions: false,
            text: `DOCUMENT CONTEXT (excerpts from documents uploaded in earlier conversations):\n\n${formatChunks(chunks)}`,
          };
        }
      }
    } catch (error) {
      logger.warn('Failed to build document context', { error });
    }
    return { text: null, answerAllQuestions: false };
  }

  /** System prompt for a normal chat turn. */
  async buildChatPrompt(
    conversation: IConversation,
    scope: UserScope,
    query: string,
    isFirstMessage: boolean,
    queryEmbedding?: SharedEmbedding
  ): Promise<BuiltPrompt> {
    const conversationId = conversation.id as string;
    const parts: string[] = [BASE_SYSTEM_PROMPT];
    const meta = { subchatSummaries: 0, memories: 0, pastMessages: 0, documents: false };
    // The question's embedding is computed at most once and only if a search needs it.
    let shared = queryEmbedding;
    const getEmbedding = () => (shared ??= this.embedOnce(query));

    const merged = await this.getMergedSubchatContext(conversationId);
    if (merged.text) {
      parts.push(merged.text);
      meta.subchatSummaries = merged.count;
    }

    if (conversation.usePreviousKnowledge) {
      const previous = await this.getPreviousKnowledge(scope, conversationId, query, getEmbedding());
      if (previous.text) parts.push(previous.text);
      meta.memories = previous.memories;
      meta.pastMessages = previous.pastMessages;
    } else {
      parts.push('This is a fresh chat. Answer using only this conversation and general knowledge.');
    }

    const docs = await this.getDocumentContext(conversation, scope.userId, query, isFirstMessage, getEmbedding);
    if (docs.text) {
      parts.push(docs.text);
      meta.documents = true;
    }

    return { systemPrompt: parts.join('\n\n'), answerAllQuestions: docs.answerAllQuestions, meta };
  }

  /** System prompt for a sub-chat branched from a message in a conversation. */
  async buildSubchatPrompt(params: {
    conversation: IConversation;
    scope: UserScope;
    selectedText?: string;
    parentMessageId?: string;
    query: string;
  }): Promise<BuiltPrompt> {
    const { conversation, scope, selectedText, parentMessageId, query } = params;
    const conversationId = conversation.id as string;
    const meta = { subchatSummaries: 0, memories: 0, pastMessages: 0, documents: false };
    // Sub-chat messages are not stored with embeddings, so embed the question only if a search needs it.
    let shared: SharedEmbedding | undefined;
    const getEmbedding = () => (shared ??= this.embedOnce(query));
    const parts: string[] = [
      `${BASE_SYSTEM_PROMPT}\n\nYou are now in a focused SUB-CHAT. The user branched off from the main conversation to explore one point in depth. Stay focused on that point, go deeper than the main answer did, and keep answers clear and well organised.`,
    ];

    if (parentMessageId && mongoose.Types.ObjectId.isValid(parentMessageId)) {
      const parent = await Message.findOne({ _id: parentMessageId, conversationId }).lean();
      if (parent) {
        parts.push(
          `PARENT MESSAGE (${parent.role}) the sub-chat branched from:\n${truncate(parent.content, 6000)}`
        );
      }
    }
    if (selectedText) {
      parts.push(`SELECTED TEXT the user wants to explore:\n"${truncate(selectedText, 4000)}"`);
    }

    const recent = await this.getHistory(conversationId, 8);
    if (recent.length > 0) {
      parts.push(
        `RECENT MAIN CONVERSATION (for background):\n${recent
          .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${truncate(m.content, 800)}`)
          .join('\n')}`
      );
    }

    const merged = await this.getMergedSubchatContext(conversationId);
    if (merged.text) {
      parts.push(merged.text);
      meta.subchatSummaries = merged.count;
    }

    if (conversation.usePreviousKnowledge) {
      const previous = await this.getPreviousKnowledge(scope, conversationId, query, getEmbedding());
      if (previous.text) parts.push(previous.text);
      meta.memories = previous.memories;
      meta.pastMessages = previous.pastMessages;
    }

    const docs = await this.getDocumentContext(conversation, scope.userId, query, false, getEmbedding);
    if (docs.text) {
      parts.push(docs.text);
      meta.documents = true;
    }

    return { systemPrompt: parts.join('\n\n'), answerAllQuestions: docs.answerAllQuestions, meta };
  }

  get subchatHistoryLimit(): number {
    return LIMITS.subchatHistoryMessages;
  }

  /**
   * Start embedding a text now and return the pending result. It runs in the background:
   * callers only wait if and when they need the numbers. Never rejects.
   */
  embedOnce(text: string): SharedEmbedding {
    if (!text.trim()) return Promise.resolve(undefined);
    return llmService.createEmbedding(text).catch((error) => {
      logger.warn('Embedding failed', { error });
      return undefined;
    });
  }

  /**
   * Store a message's embedding once it is ready, without blocking the request.
   * Pass the embedding already computed for this text (for example by the search) to avoid a second call.
   */
  storeEmbedding(messageId: string, content: string, role: string, embedding?: SharedEmbedding): void {
    if (role === 'system' || content.length < MIN_EMBED_LENGTH) return;
    const pending = embedding ?? this.embedOnce(content);
    void pending.then(async (vector) => {
      if (!vector) return;
      try {
        await Message.updateOne({ _id: messageId }, { $set: { embedding: vector } });
      } catch (error) {
        logger.warn('Failed to store message embedding', { messageId, error });
      }
    });
  }

  /** Embed the messages of a conversation that have no embedding yet (or all of them with force). */
  async batchGenerateEmbeddings(conversationId: string, force = false): Promise<void> {
    const messages = await Message.find({
      conversationId,
      role: { $ne: 'system' },
      ...(force ? {} : { embedding: { $exists: false } }),
    })
      .select('_id content role')
      .lean();

    for (const msg of messages) {
      if (msg.content.length < 20) continue;
      try {
        const embedding = await llmService.createEmbedding(msg.content);
        await Message.updateOne({ _id: msg._id }, { $set: { embedding } });
      } catch (error) {
        logger.warn('Failed to embed message during batch run', { messageId: msg._id, error });
      }
    }
  }
}

export const contextService = new ContextService();
