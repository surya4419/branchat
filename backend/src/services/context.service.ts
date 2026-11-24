import mongoose from 'mongoose';
import { Message } from '../models/Message';
import { Conversation, IConversation } from '../models/Conversation';
import { llmService } from './llm.service';
import { memoryService } from './memory.service';
import { documentService } from './document.service';
import { logger } from '../utils/logger';
import { LLMMessage } from '../types';
import { cosineSimilarity, truncate } from '../utils/text';
import { toUserQueryId } from '../utils/ids';

const LIMITS = {
  historyMessages: 40, // recent user/assistant messages sent to the model
  memoryHits: 5, // merged sub-chat memories from other conversations
  pastMessageHits: 6, // semantically similar messages from other conversations
  pastMessageScan: 500, // how many embedded past messages to rank
  pastMessageThreshold: 0.55,
  recentConversations: 3, // always-on digest of the latest other conversations
  documentChunks: 5,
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

    return messages.reverse().map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));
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
    query: string
  ): Promise<{ text: string | null; memories: number; pastMessages: number }> {
    const sections: string[] = [];
    let memories = 0;
    let pastMessages = 0;

    // 1. Long-term memory
    if (!scope.isGuest && scope.memoryOptIn) {
      const hits = await memoryService.searchMemories(query, scope.userId, {
        topK: LIMITS.memoryHits,
        excludeConversationId: conversationId,
      });
      if (hits.length > 0) {
        memories = hits.length;
        const lines = hits.map((h, i) => {
          const parts = [`${i + 1}. ${h.title ? `[${h.title}] ` : ''}${h.summary}`];
          if (h.actions.length) parts.push(`   Decisions/actions: ${h.actions.join('; ')}`);
          if (h.artifacts.length) parts.push(`   Artifacts: ${h.artifacts.join('; ')}`);
          return parts.join('\n');
        });
        sections.push(`LONG-TERM MEMORY (from the user's earlier sub-chats):\n${lines.join('\n')}`);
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
        const queryEmbedding = await llmService.createEmbedding(query);
        const candidates = await Message.find({
          conversationId: { $in: otherConversations.map((c) => c._id) },
          role: { $in: ['user', 'assistant'] },
          'embedding.0': { $exists: true },
        })
          .select('+embedding')
          .sort({ createdAt: -1 })
          .limit(LIMITS.pastMessageScan)
          .lean();

        const ranked = candidates
          .map((m) => ({ m, score: cosineSimilarity(queryEmbedding, m.embedding ?? []) }))
          .filter((x) => x.score >= LIMITS.pastMessageThreshold)
          .sort((a, b) => b.score - a.score)
          .slice(0, LIMITS.pastMessageHits);

        if (ranked.length > 0) {
          pastMessages = ranked.length;
          const lines = ranked.map(
            ({ m }) =>
              `- (${titleById.get(m.conversationId.toString()) ?? 'Earlier chat'}) ${
                m.role === 'user' ? 'User' : 'Assistant'
              }: ${truncate(m.content, 600)}`
          );
          sections.push(`RELEVANT EARLIER MESSAGES:\n${lines.join('\n')}`);
        }
      } catch (error) {
        logger.warn('Semantic search over past conversations failed', { error });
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

  /** Context from uploaded documents for this conversation (or all of the user's, with previous knowledge). */
  async getDocumentContext(
    conversation: IConversation,
    userId: string,
    query: string,
    isFirstMessage: boolean
  ): Promise<{ text: string | null; answerAllQuestions: boolean }> {
    try {
      const conversationId = conversation.id as string;
      const docs = await documentService.getConversationDocuments(conversationId);
      const answerAll = ANSWER_ALL_REGEX.test(query);

      if (docs.length > 0) {
        const latest = docs[docs.length - 1];

        if (answerAll) {
          return {
            answerAllQuestions: true,
            text: `DOCUMENT CONTEXT: The user uploaded a document containing questions and wants every question answered.\n\n[Document: ${latest.filename}]\n${latest.extractedText}\n\nInstructions: identify every question in the document, answer each one in order using your own knowledge (format "Question N: ... / Answer: ..."), do not skip any, and finish by confirming how many questions you answered.`,
          };
        }

        if (isFirstMessage) {
          return {
            answerAllQuestions: false,
            text: `DOCUMENT CONTEXT: The user uploaded "${latest.filename}". Full content:\n\n${latest.extractedText}`,
          };
        }

        const chunks = await documentService.searchDocuments(query, conversationId, LIMITS.documentChunks);
        if (chunks.length > 0) {
          const body = chunks.map((c, i) => `[Document ${i + 1}: ${c.filename}]\n${c.content}`).join('\n\n---\n\n');
          return {
            answerAllQuestions: false,
            text: `DOCUMENT CONTEXT: Relevant content from the user's uploaded documents:\n\n${body}`,
          };
        }
        return {
          answerAllQuestions: false,
          text: `DOCUMENT CONTEXT: The user uploaded "${latest.filename}". Preview:\n\n${truncate(latest.extractedText, 2000)}`,
        };
      }

      if (conversation.usePreviousKnowledge) {
        const chunks = await documentService.searchAllUserDocuments(query, userId, LIMITS.documentChunks);
        if (chunks.length > 0) {
          const body = chunks.map((c, i) => `[Document ${i + 1}: ${c.filename}]\n${c.content}`).join('\n\n---\n\n');
          return {
            answerAllQuestions: false,
            text: `DOCUMENT CONTEXT (from documents uploaded in earlier conversations):\n\n${body}`,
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
    isFirstMessage: boolean
  ): Promise<BuiltPrompt> {
    const conversationId = conversation.id as string;
    const parts: string[] = [BASE_SYSTEM_PROMPT];
    const meta = { subchatSummaries: 0, memories: 0, pastMessages: 0, documents: false };

    const merged = await this.getMergedSubchatContext(conversationId);
    if (merged.text) {
      parts.push(merged.text);
      meta.subchatSummaries = merged.count;
    }

    if (conversation.usePreviousKnowledge) {
      const previous = await this.getPreviousKnowledge(scope, conversationId, query);
      if (previous.text) parts.push(previous.text);
      meta.memories = previous.memories;
      meta.pastMessages = previous.pastMessages;
    } else {
      parts.push('This is a fresh chat. Answer using only this conversation and general knowledge.');
    }

    const docs = await this.getDocumentContext(conversation, scope.userId, query, isFirstMessage);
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
      const previous = await this.getPreviousKnowledge(scope, conversationId, query);
      if (previous.text) parts.push(previous.text);
      meta.memories = previous.memories;
      meta.pastMessages = previous.pastMessages;
    }

    const docs = await this.getDocumentContext(conversation, scope.userId, query, false);
    if (docs.text) {
      parts.push(docs.text);
      meta.documents = true;
    }

    return { systemPrompt: parts.join('\n\n'), answerAllQuestions: docs.answerAllQuestions, meta };
  }

  get subchatHistoryLimit(): number {
    return LIMITS.subchatHistoryMessages;
  }

  /** Generate and store an embedding for a message without blocking the request. */
  scheduleEmbedding(messageId: string, content: string, role: string): void {
    if (role === 'system' || content.length < 20) return;
    setImmediate(async () => {
      try {
        const embedding = await llmService.createEmbedding(content);
        await Message.updateOne({ _id: messageId }, { $set: { embedding } });
      } catch (error) {
        logger.warn('Failed to embed message', { messageId, error });
      }
    });
  }

  /** Embed all messages of a conversation that do not have an embedding yet. */
  async batchGenerateEmbeddings(conversationId: string): Promise<void> {
    const messages = await Message.find({
      conversationId,
      role: { $ne: 'system' },
      embedding: { $exists: false },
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
