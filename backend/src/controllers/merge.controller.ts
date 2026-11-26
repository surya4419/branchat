import { Request, Response } from 'express';
import { SubchatMessage } from '../models/SubchatMessage';
import { Message } from '../models/Message';
import { llmService, SummaryResult } from '../services/llm.service';
import { memoryService } from '../services/memory.service';
import { logger } from '../utils/logger';
import { fail, ok } from '../utils/http';
import { resolveScope } from '../utils/scope';
import { findOwnedSubchat, toSubchatDto } from './subchats.controller';

/** The text the parent conversation (and later chats) see for a merged sub-chat. */
export function formatSubchatContext(topic: string, result: SummaryResult): string {
  const lines = [`Sub-chat about: "${topic}"`, `Summary: ${result.summary}`];
  if (result.actions.length > 0) lines.push(`Decisions/actions: ${result.actions.join('; ')}`);
  if (result.artifacts.length > 0) lines.push(`Artifacts: ${result.artifacts.join('; ')}`);
  if (result.keywords.length > 0) lines.push(`Key topics: ${result.keywords.join(', ')}`);
  return lines.join('\n');
}

export class MergeController {
  /**
   * POST /api/subchats/:id/merge
   * Body: { saveContext?: boolean } (default true)
   *
   * saveContext=true   Summarise the sub-chat with the LLM, add the summary to the parent
   *                    conversation's context and (when allowed) to long-term memory.
   * saveContext=false  Close the sub-chat without adding anything to the parent conversation
   *                    or to memory.
   */
  async mergeSubchat(req: Request, res: Response): Promise<void> {
    try {
      const saveContext = req.body?.saveContext !== false;
      const scope = await resolveScope(req);

      const subchat = await findOwnedSubchat(req.params.id, scope.userId);
      if (!subchat) {
        fail(res, 404, 'SUBCHAT_NOT_FOUND', 'Sub-chat not found or access denied');
        return;
      }
      if (subchat.status === 'resolved') {
        fail(res, 409, 'SUBCHAT_ALREADY_RESOLVED', 'Sub-chat has already been merged');
        return;
      }
      if (subchat.status === 'cancelled') {
        fail(res, 409, 'SUBCHAT_CANCELLED', 'Cannot merge a discarded sub-chat');
        return;
      }

      const messages = await SubchatMessage.find({ subchatId: subchat._id, role: { $in: ['user', 'assistant'] } })
        .sort({ createdAt: 1 })
        .lean();
      if (!messages.some((m) => m.role === 'user')) {
        fail(res, 400, 'EMPTY_TRANSCRIPT', 'Cannot merge a sub-chat with no messages');
        return;
      }

      const topic = (subchat.contextMessage || subchat.title).replace(/\s+/g, ' ').trim().slice(0, 300);
      const parentFilter = {
        conversationId: subchat.conversationId,
        role: 'system' as const,
        'metadata.kind': 'subchat_summary',
        'metadata.subchatId': subchat._id,
      };

      let result: SummaryResult | null = null;
      let memoryStored = false;
      let removedEarlierContext = false;

      if (saveContext) {
        const transcript = messages
          .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
          .join('\n\n');

        try {
          result = await llmService.summarizeText(
            `The conversation is a focused sub-chat about: "${topic}"\n\n${transcript}`
          );
        } catch (error) {
          logger.error('Failed to summarise sub-chat', { subchatId: subchat.id, error });
          fail(res, 502, 'SUMMARY_GENERATION_FAILED', 'Failed to generate a summary of the sub-chat');
          return;
        }

        const context = formatSubchatContext(topic, result);
        const existing = await Message.findOne(parentFilter);
        if (existing) {
          existing.content = context;
          existing.metadata = { ...(existing.metadata ?? {}), selectedText: topic };
          await existing.save();
        } else {
          await Message.create({
            conversationId: subchat.conversationId,
            role: 'system',
            content: context,
            metadata: {
              kind: 'subchat_summary',
              subchatId: subchat._id,
              parentMessageId: subchat.parentMessageId,
              selectedText: topic,
            },
          });
        }

        subchat.summary = result.summary.slice(0, 5000);
        subchat.contextSaved = true;
        subchat.includeInMemory = true;

        if (!scope.isGuest && scope.memoryOptIn) {
          try {
            await memoryService.storeSubchatMemory({
              subchatId: subchat.id,
              conversationId: subchat.conversationId.toString(),
              userId: scope.userId,
              title: topic,
              summary: result.summary,
              keywords: result.keywords,
              actions: result.actions,
              artifacts: result.artifacts,
            });
            memoryStored = true;
          } catch (error) {
            // A memory failure must not undo a successful merge.
            logger.warn('Failed to store sub-chat in memory, merge continues', { subchatId: subchat.id, error });
          }
        }
      } else {
        // Merge without context: make sure nothing from an earlier merge remains in the parent chat or memory.
        const removed = await Message.deleteMany(parentFilter);
        removedEarlierContext = removed.deletedCount > 0;
        await memoryService.deleteSubchatMemory(scope.userId, subchat.id).catch(() => false);
        subchat.summary = '';
        subchat.contextSaved = false;
        subchat.includeInMemory = false;
      }

      subchat.status = 'resolved';
      await subchat.save();

      // Keep the parent chat's memory in step with its merged sub-chats (in the background).
      if (saveContext || removedEarlierContext) {
        void memoryService.summarizeConversationIfNeeded(
          subchat.conversationId.toString(),
          scope,
          saveContext ? 'subchat-merged' : 'subchat-removed'
        );
      }

      ok(res, {
        subchat: toSubchatDto(subchat),
        summary: result,
        contextSaved: saveContext,
        memoryStored,
      });
    } catch (error) {
      logger.error('Subchat merge failed', { subchatId: req.params.id, error });
      fail(res, 500, 'MERGE_FAILED', 'Failed to merge sub-chat');
    }
  }
}

export const mergeController = new MergeController();
