import { Request, Response } from 'express';
import { Conversation } from '../models/Conversation';
import { Message } from '../models/Message';
import { llmService } from '../services/llm.service';
import { contextService } from '../services/context.service';
import { memoryService } from '../services/memory.service';
import { findOwnedConversation, deleteConversationCascade } from '../services/conversation.service';
import { logger } from '../utils/logger';
import { fail, ok } from '../utils/http';
import { openSSE } from '../utils/sse';
import { toUserQueryId } from '../utils/ids';
import { resolveScope } from '../utils/scope';
import { withTransaction } from '../utils/transaction';
import { LLMMessage, PaginatedResponse } from '../types';

function toConversationDto(conv: any) {
  return {
    id: conv.id,
    title: conv.title,
    usePreviousKnowledge: conv.usePreviousKnowledge,
    messageCount: conv.messageCount,
    lastMessageAt: conv.lastMessageAt,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
  };
}

function toMessageDto(msg: any) {
  return {
    id: msg.id ?? msg._id?.toString(),
    role: msg.role,
    content: msg.content,
    metadata: msg.metadata,
    createdAt: msg.createdAt,
  };
}

export class ConversationsController {
  /** POST /api/conversations */
  async createConversation(req: Request, res: Response): Promise<void> {
    try {
      const { title, usePreviousKnowledge = false } = req.body;
      const conversation = await Conversation.create({
        userId: toUserQueryId(req.user!.userId as string),
        title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 200) : 'New Conversation',
        usePreviousKnowledge: Boolean(usePreviousKnowledge),
      });

      ok(res, toConversationDto(conversation), 201);
    } catch (error) {
      logger.error('Failed to create conversation', { error, userId: req.user?.userId });
      fail(res, 500, 'CONVERSATION_CREATION_FAILED', 'Failed to create conversation');
    }
  }

  /** GET /api/conversations/:id */
  async getConversation(req: Request, res: Response): Promise<void> {
    try {
      const { id } = req.params;
      const { page = 1, limit = 100 } = req.query as any;

      const conversation = await findOwnedConversation(id, req.user!.userId as string);
      if (!conversation) {
        fail(res, 404, 'CONVERSATION_NOT_FOUND', 'Conversation not found or access denied');
        return;
      }

      const pageNum = Math.max(1, parseInt(page as string) || 1);
      const limitNum = Math.min(500, Math.max(1, parseInt(limit as string) || 100));
      // System messages hold internal context (merged sub-chat summaries) and are never shown.
      const filter = { conversationId: conversation._id, role: { $in: ['user', 'assistant'] } };

      const [messages, total] = await Promise.all([
        Message.find(filter)
          .sort({ createdAt: 1 })
          .skip((pageNum - 1) * limitNum)
          .limit(limitNum),
        Message.countDocuments(filter),
      ]);
      const totalPages = Math.ceil(total / limitNum);

      const paginated: PaginatedResponse<any> = {
        data: messages.map(toMessageDto),
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages,
          hasNext: pageNum < totalPages,
          hasPrev: pageNum > 1,
        },
      };

      ok(res, { conversation: toConversationDto(conversation), messages: paginated });
    } catch (error) {
      logger.error('Failed to get conversation', { error, conversationId: req.params.id });
      fail(res, 500, 'CONVERSATION_RETRIEVAL_FAILED', 'Failed to retrieve conversation');
    }
  }

  /**
   * POST /api/conversations/:id/messages
   * Body: { content: string, stream?: boolean }
   * With stream=true the reply is sent as Server-Sent Events:
   *   user_message, token*, assistant_message | error
   */
  async addMessage(req: Request, res: Response): Promise<void> {
    const { id } = req.params;
    const content = typeof req.body.content === 'string' ? req.body.content.trim() : '';
    const stream = req.body.stream === true;

    if (!content) {
      fail(res, 400, 'INVALID_MESSAGE_CONTENT', 'Message content is required and must be a non-empty string');
      return;
    }

    let sse: ReturnType<typeof openSSE> | null = null;
    try {
      const scope = await resolveScope(req);
      const conversation = await findOwnedConversation(id, scope.userId);
      if (!conversation) {
        fail(res, 404, 'CONVERSATION_NOT_FOUND', 'Conversation not found or access denied');
        return;
      }

      // Only user messages are accepted from clients. Assistant and system messages are created by the server.
      const priorCount = await Message.countDocuments({
        conversationId: conversation._id,
        role: { $in: ['user', 'assistant'] },
      });
      const userMessage = await Message.create({
        conversationId: conversation._id,
        role: 'user',
        content,
      });
      // Embed the question once. The same result is stored on the message (for future searches)
      // and, in previous-knowledge chats, used right away to search memories and past messages.
      const questionEmbedding = contextService.embedOnce(content);
      contextService.storeEmbedding(userMessage.id, content, 'user', questionEmbedding);

      const conversationUpdate: Record<string, unknown> = { lastMessageAt: new Date() };
      if (priorCount === 0) {
        const flat = content.replace(/\s+/g, ' ').trim();
        conversationUpdate.title = flat.slice(0, 50) + (flat.length > 50 ? '...' : '');
      }
      await Conversation.updateOne({ _id: conversation._id }, { $set: conversationUpdate, $inc: { messageCount: 1 } });
      const title = (conversationUpdate.title as string | undefined) ?? conversation.title;

      if (stream) {
        sse = openSSE(res);
        sse.send('user_message', toMessageDto(userMessage));
      }

      let assistantMessage: any = null;
      let llmError: string | null = null;

      try {
        const prompt = await contextService.buildChatPrompt(conversation, scope, content, priorCount === 0, questionEmbedding);
        const history = await contextService.getHistory(conversation.id);
        const messages: LLMMessage[] = [{ role: 'system', content: prompt.systemPrompt }, ...history];
        const options = { maxTokens: prompt.answerAllQuestions ? 16000 : undefined };
        const started = Date.now();

        let reply = '';
        if (sse) {
          for await (const token of llmService.chatCompletionStream(messages, options)) {
            reply += token;
            sse.send('token', { content: token });
            if (sse.closed) break;
          }
        } else {
          reply = await llmService.chatCompletion(messages, options);
        }

        if (reply.trim()) {
          assistantMessage = await Message.create({
            conversationId: conversation._id,
            role: 'assistant',
            content: reply,
            metadata: {
              processingTime: Date.now() - started,
              tokens: Math.ceil(reply.length / 4),
              memoryUsed: prompt.meta.memories + prompt.meta.pastMessages > 0,
              memoryCount: prompt.meta.memories + prompt.meta.pastMessages,
            },
          });
          contextService.storeEmbedding(assistantMessage.id, reply, 'assistant');
          await Conversation.updateOne(
            { _id: conversation._id },
            { $set: { lastMessageAt: new Date() }, $inc: { messageCount: 1 } }
          );
          // Keep a rolling summary of this chat in long-term memory (runs in the background).
          void memoryService.summarizeConversationIfNeeded(conversation.id, scope);
        }
      } catch (error) {
        llmError = error instanceof Error ? error.message : 'Failed to generate a response';
        logger.error('Failed to generate LLM response', { error, conversationId: id });
      }

      if (sse) {
        if (assistantMessage) {
          sse.send('assistant_message', { ...toMessageDto(assistantMessage), conversationTitle: title });
        } else {
          sse.send('error', { message: llmError ?? 'The model returned an empty response' });
        }
        sse.end();
        return;
      }

      ok(
        res,
        {
          userMessage: toMessageDto(userMessage),
          assistantMessage: assistantMessage ? toMessageDto(assistantMessage) : null,
          llmError,
          conversation: { id: conversation.id, title },
        },
        201
      );
    } catch (error) {
      logger.error('Failed to add message', { error, conversationId: id, userId: req.user?.userId });
      if (sse) {
        sse.send('error', { message: 'Failed to add message to conversation' });
        sse.end();
        return;
      }
      fail(res, 500, 'MESSAGE_CREATION_FAILED', 'Failed to add message to conversation');
    }
  }

  /** GET /api/conversations */
  async listConversations(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user!.userId as string;
      const { page = 1, limit = 50, sortBy = 'lastMessageAt', sortOrder = 'desc' } = req.query as any;
      const pageNum = Math.max(1, parseInt(page as string) || 1);
      const limitNum = Math.min(100, Math.max(1, parseInt(limit as string) || 50));

      const [conversations, total] = await Promise.all([
        Conversation.findByUserId(userId, { page: pageNum, limit: limitNum, sortBy, sortOrder }),
        Conversation.countDocuments({ userId: toUserQueryId(userId) }),
      ]);
      const totalPages = Math.ceil(total / limitNum);

      const body: PaginatedResponse<any> = {
        data: conversations.map(toConversationDto),
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages,
          hasNext: pageNum < totalPages,
          hasPrev: pageNum > 1,
        },
      };
      ok(res, body);
    } catch (error) {
      logger.error('Failed to list conversations', { error, userId: req.user?.userId });
      fail(res, 500, 'CONVERSATIONS_LISTING_FAILED', 'Failed to retrieve conversations');
    }
  }

  /** PATCH /api/conversations/:id */
  async updateConversation(req: Request, res: Response): Promise<void> {
    try {
      const conversation = await findOwnedConversation(req.params.id, req.user!.userId as string);
      if (!conversation) {
        fail(res, 404, 'CONVERSATION_NOT_FOUND', 'Conversation not found or access denied');
        return;
      }
      conversation.title = String(req.body.title).trim();
      await conversation.save();
      ok(res, { id: conversation.id, title: conversation.title, updatedAt: conversation.updatedAt });
    } catch (error) {
      logger.error('Failed to update conversation', { error, conversationId: req.params.id });
      fail(res, 500, 'CONVERSATION_UPDATE_FAILED', 'Failed to update conversation');
    }
  }

  /** DELETE /api/conversations/:id */
  async deleteConversation(req: Request, res: Response): Promise<void> {
    try {
      const conversation = await findOwnedConversation(req.params.id, req.user!.userId as string);
      if (!conversation) {
        fail(res, 404, 'CONVERSATION_NOT_FOUND', 'Conversation not found or access denied');
        return;
      }
      const deleted = await withTransaction((session) => deleteConversationCascade(conversation.id, session));
      ok(res, { deletedConversationId: conversation.id, ...deleted });
    } catch (error) {
      logger.error('Failed to delete conversation', { error, conversationId: req.params.id });
      fail(res, 500, 'CONVERSATION_DELETE_FAILED', 'Failed to delete conversation');
    }
  }
}

export const conversationsController = new ConversationsController();
