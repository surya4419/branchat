import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { Subchat, ISubchat } from '../models/Subchat';
import { SubchatMessage } from '../models/SubchatMessage';
import { Message } from '../models/Message';
import { llmService } from '../services/llm.service';
import { contextService, capHistory } from '../services/context.service';
import { memoryService } from '../services/memory.service';
import { findOwnedConversation } from '../services/conversation.service';
import { logger } from '../utils/logger';
import { fail, ok } from '../utils/http';
import { openSSE } from '../utils/sse';
import { toUserQueryId } from '../utils/ids';
import { resolveScope } from '../utils/scope';
import { truncate } from '../utils/text';
import { LLMMessage } from '../types';

export function toSubchatDto(subchat: ISubchat) {
  return {
    id: subchat.id,
    conversationId: subchat.conversationId.toString(),
    parentMessageId: subchat.parentMessageId?.toString() ?? null,
    selectedText: subchat.contextMessage ?? '',
    title: subchat.title,
    status: subchat.status,
    summary: subchat.summary ?? '',
    contextSaved: subchat.contextSaved,
    messageCount: subchat.messageCount,
    createdAt: subchat.createdAt,
    resolvedAt: subchat.resolvedAt ?? null,
  };
}

function toSubchatMessageDto(msg: any) {
  return {
    id: msg.id ?? msg._id?.toString(),
    role: msg.role,
    content: msg.content,
    createdAt: msg.createdAt,
  };
}

/** Find a sub-chat owned by the user, or null. */
export async function findOwnedSubchat(subchatId: string, userId: string): Promise<ISubchat | null> {
  if (!mongoose.Types.ObjectId.isValid(subchatId)) return null;
  return Subchat.findOne({ _id: subchatId, userId: toUserQueryId(userId) });
}

export class SubchatsController {
  /**
   * POST /api/subchats
   * Body: { conversationId, parentMessageId?, contextMessage? (the selected text), title? }
   */
  async createSubchat(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user!.userId as string;
      const { conversationId, parentMessageId, contextMessage, title } = req.body;

      const conversation = await findOwnedConversation(conversationId, userId);
      if (!conversation) {
        fail(res, 404, 'CONVERSATION_NOT_FOUND', 'Conversation not found or access denied');
        return;
      }

      let parentId: mongoose.Types.ObjectId | undefined;
      let parentPreview = '';
      const selectedText: string | undefined = typeof contextMessage === 'string' ? contextMessage : undefined;
      if (parentMessageId) {
        const parent = await Message.findOne({ _id: parentMessageId, conversationId: conversation._id });
        if (!parent) {
          fail(res, 404, 'PARENT_MESSAGE_NOT_FOUND', 'Parent message not found in this conversation');
          return;
        }
        parentId = parent._id;
        parentPreview = parent.content;
      }

      // Branching from a whole message (no selection) uses the start of that message as the topic.
      const topic = (selectedText || parentPreview).replace(/\s+/g, ' ').trim();
      const subchat = await Subchat.create({
        conversationId: conversation._id,
        userId: toUserQueryId(userId),
        parentMessageId: parentId,
        contextMessage: selectedText,
        title: title || (topic ? truncate(topic, 50) : 'New Sub-chat'),
        status: 'active',
      });

      ok(res, toSubchatDto(subchat), 201);
    } catch (error) {
      logger.error('Failed to create subchat', { error, userId: req.user?.userId });
      fail(res, 500, 'SUBCHAT_CREATION_FAILED', 'Failed to create sub-chat');
    }
  }

  /** GET /api/subchats?conversationId=... - sub-chats with content, for rendering cards under messages. */
  async listSubchats(req: Request, res: Response): Promise<void> {
    try {
      const userId = req.user!.userId as string;
      const conversation = await findOwnedConversation(String(req.query.conversationId), userId);
      if (!conversation) {
        fail(res, 404, 'CONVERSATION_NOT_FOUND', 'Conversation not found or access denied');
        return;
      }

      const subchats = await Subchat.find({
        conversationId: conversation._id,
        status: { $in: ['active', 'resolved'] },
        messageCount: { $gt: 0 },
      }).sort({ createdAt: 1 });

      ok(res, { subchats: subchats.map(toSubchatDto) });
    } catch (error) {
      logger.error('Failed to list subchats', { error });
      fail(res, 500, 'SUBCHAT_LIST_FAILED', 'Failed to list sub-chats');
    }
  }

  /** GET /api/subchats/:id */
  async getSubchat(req: Request, res: Response): Promise<void> {
    try {
      const subchat = await findOwnedSubchat(req.params.id, req.user!.userId as string);
      if (!subchat) {
        fail(res, 404, 'SUBCHAT_NOT_FOUND', 'Sub-chat not found or access denied');
        return;
      }
      const messages = await SubchatMessage.find({ subchatId: subchat._id }).sort({ createdAt: 1 }).limit(500);
      ok(res, { subchat: toSubchatDto(subchat), messages: messages.map(toSubchatMessageDto) });
    } catch (error) {
      logger.error('Failed to get subchat', { error, subchatId: req.params.id });
      fail(res, 500, 'SUBCHAT_RETRIEVAL_FAILED', 'Failed to retrieve sub-chat');
    }
  }

  /**
   * POST /api/subchats/:id/messages
   * Body: { content, stream? }. With stream=true the reply is sent as Server-Sent Events.
   */
  async addMessage(req: Request, res: Response): Promise<void> {
    const content = typeof req.body.content === 'string' ? req.body.content.trim() : '';
    const stream = req.body.stream === true;
    let sse: ReturnType<typeof openSSE> | null = null;

    try {
      const scope = await resolveScope(req);
      const subchat = await findOwnedSubchat(req.params.id, scope.userId);
      if (!subchat) {
        fail(res, 404, 'SUBCHAT_NOT_FOUND', 'Sub-chat not found or access denied');
        return;
      }
      if (subchat.status !== 'active') {
        fail(res, 409, 'SUBCHAT_NOT_ACTIVE', 'This sub-chat is merged. Reopen it to continue.');
        return;
      }
      if (!content) {
        fail(res, 400, 'INVALID_MESSAGE_CONTENT', 'Message content is required');
        return;
      }

      const conversation = await findOwnedConversation(subchat.conversationId.toString(), scope.userId);
      if (!conversation) {
        fail(res, 404, 'CONVERSATION_NOT_FOUND', 'Parent conversation no longer exists');
        return;
      }

      const userMessage = await SubchatMessage.create({ subchatId: subchat._id, role: 'user', content });
      await Subchat.updateOne({ _id: subchat._id }, { $inc: { messageCount: 1 } });

      if (stream) {
        sse = openSSE(res);
        sse.send('user_message', toSubchatMessageDto(userMessage));
      }

      let assistantMessage: any = null;
      let llmError: string | null = null;

      try {
        const prompt = await contextService.buildSubchatPrompt({
          conversation,
          scope,
          selectedText: subchat.contextMessage,
          parentMessageId: subchat.parentMessageId?.toString(),
          query: content,
        });
        const recent = await SubchatMessage.find({ subchatId: subchat._id })
          .sort({ createdAt: -1 })
          .limit(contextService.subchatHistoryLimit)
          .lean();
        const history: LLMMessage[] = capHistory(
          recent
            .reverse()
            .filter((m) => m.role === 'user' || m.role === 'assistant')
            .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }))
        );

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
          assistantMessage = await SubchatMessage.create({
            subchatId: subchat._id,
            role: 'assistant',
            content: reply,
            metadata: { processingTime: Date.now() - started, tokens: Math.ceil(reply.length / 4) },
          });
          await Subchat.updateOne({ _id: subchat._id }, { $inc: { messageCount: 1 } });
        }
      } catch (error) {
        llmError = error instanceof Error ? error.message : 'Failed to generate a response';
        logger.error('Failed to generate sub-chat response', { error, subchatId: subchat.id });
      }

      if (sse) {
        if (assistantMessage) sse.send('assistant_message', toSubchatMessageDto(assistantMessage));
        else sse.send('error', { message: llmError ?? 'The model returned an empty response' });
        sse.end();
        return;
      }

      ok(
        res,
        {
          userMessage: toSubchatMessageDto(userMessage),
          assistantMessage: assistantMessage ? toSubchatMessageDto(assistantMessage) : null,
          llmError,
        },
        201
      );
    } catch (error) {
      logger.error('Failed to add subchat message', { error, subchatId: req.params.id });
      if (sse) {
        sse.send('error', { message: 'Failed to add message to sub-chat' });
        sse.end();
        return;
      }
      fail(res, 500, 'SUBCHAT_MESSAGE_FAILED', 'Failed to add message to sub-chat');
    }
  }

  /** POST /api/subchats/:id/reopen - make a merged sub-chat editable again. */
  async reopenSubchat(req: Request, res: Response): Promise<void> {
    try {
      const subchat = await findOwnedSubchat(req.params.id, req.user!.userId as string);
      if (!subchat) {
        fail(res, 404, 'SUBCHAT_NOT_FOUND', 'Sub-chat not found or access denied');
        return;
      }
      if (subchat.status === 'cancelled') {
        fail(res, 409, 'SUBCHAT_CANCELLED', 'A discarded sub-chat cannot be reopened');
        return;
      }
      // The previously merged summary stays in the parent conversation until the sub-chat is merged again.
      subchat.status = 'active';
      await subchat.save();
      ok(res, toSubchatDto(subchat));
    } catch (error) {
      logger.error('Failed to reopen subchat', { error, subchatId: req.params.id });
      fail(res, 500, 'SUBCHAT_REOPEN_FAILED', 'Failed to reopen sub-chat');
    }
  }

  /** DELETE /api/subchats/:id - discard a sub-chat and anything it contributed to the parent conversation. */
  async deleteSubchat(req: Request, res: Response): Promise<void> {
    try {
      const scope = await resolveScope(req);
      const userId = scope.userId;
      const subchat = await findOwnedSubchat(req.params.id, userId);
      if (!subchat) {
        fail(res, 404, 'SUBCHAT_NOT_FOUND', 'Sub-chat not found or access denied');
        return;
      }

      const removedContext = await Message.deleteMany({
        conversationId: subchat.conversationId,
        role: 'system',
        'metadata.kind': 'subchat_summary',
        'metadata.subchatId': subchat._id,
      });
      await memoryService.deleteSubchatMemory(userId, subchat.id).catch(() => false);
      await SubchatMessage.deleteMany({ subchatId: subchat._id });
      await Subchat.deleteOne({ _id: subchat._id });

      if (removedContext.deletedCount > 0) {
        // Its context was part of the parent chat's memory; rebuild that without it.
        void memoryService.summarizeConversationIfNeeded(subchat.conversationId.toString(), scope, 'subchat-removed');
      }

      ok(res, { deletedSubchatId: subchat.id });
    } catch (error) {
      logger.error('Failed to delete subchat', { error, subchatId: req.params.id });
      fail(res, 500, 'SUBCHAT_DELETE_FAILED', 'Failed to discard sub-chat');
    }
  }
}

export const subchatsController = new SubchatsController();
