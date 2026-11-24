import { Request, Response } from 'express';
import { memoryService } from '../services/memory.service';
import { resolveScope } from '../utils/scope';
import { logger } from '../utils/logger';
import { fail, ok } from '../utils/http';

function toDto(memory: Awaited<ReturnType<typeof memoryService.searchMemories>>[number]) {
  return {
    id: memory.subchatId,
    conversationId: memory.conversationId,
    title: memory.title,
    summary: memory.summary,
    keywords: memory.keywords,
    actions: memory.actions,
    artifacts: memory.artifacts,
    score: memory.score,
    createdAt: memory.createdAt,
  };
}

export class MemoryController {
  /** POST /api/memory/retrieve  Body: { query, topK?, excludeConversationId? } */
  async retrieveMemories(req: Request, res: Response): Promise<void> {
    try {
      const scope = await resolveScope(req);
      if (scope.isGuest) {
        fail(res, 403, 'GUEST_NOT_ALLOWED', 'Guest users do not have access to memory features');
        return;
      }
      if (!scope.memoryOptIn) {
        fail(res, 403, 'MEMORY_OPT_IN_REQUIRED', 'Memory opt-in is required to access memory features');
        return;
      }

      const { query, topK, excludeConversationId } = req.body;
      const memories = await memoryService.searchMemories(String(query), scope.userId, {
        topK: topK ? Math.min(20, Number(topK)) : undefined,
        excludeConversationId,
      });

      ok(res, { memories: memories.map(toDto), query, totalResults: memories.length });
    } catch (error) {
      logger.error('Memory retrieval failed', { error, userId: req.user?.userId });
      fail(res, 500, 'MEMORY_RETRIEVAL_FAILED', 'Failed to retrieve memories');
    }
  }

  /** GET /api/memory/list */
  async listMemories(req: Request, res: Response): Promise<void> {
    try {
      const scope = await resolveScope(req);
      if (scope.isGuest) {
        fail(res, 403, 'GUEST_NOT_ALLOWED', 'Guest users do not have access to memory features');
        return;
      }

      const page = Math.max(1, parseInt(String(req.query.page)) || 1);
      const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit)) || 20));
      const { items, total } = await memoryService.listMemories(scope.userId, page, limit);

      ok(res, {
        memories: items.map(toDto),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      });
    } catch (error) {
      logger.error('Memory listing failed', { error, userId: req.user?.userId });
      fail(res, 500, 'MEMORY_LIST_FAILED', 'Failed to list memories');
    }
  }

  /** DELETE /api/memory/:id (id is the sub-chat the memory came from) */
  async deleteMemory(req: Request, res: Response): Promise<void> {
    try {
      const scope = await resolveScope(req);
      if (scope.isGuest) {
        fail(res, 403, 'GUEST_NOT_ALLOWED', 'Guest users do not have access to memory features');
        return;
      }
      const deleted = await memoryService.deleteMemory(scope.userId, req.params.id);
      if (!deleted) {
        fail(res, 404, 'MEMORY_NOT_FOUND', 'Memory entry not found');
        return;
      }
      ok(res, { deletedId: req.params.id });
    } catch (error) {
      logger.error('Memory deletion failed', { error, userId: req.user?.userId });
      fail(res, 500, 'MEMORY_DELETION_FAILED', 'Failed to delete memory');
    }
  }

  /** GET /api/memory/status */
  async getMemoryStatus(req: Request, res: Response): Promise<void> {
    try {
      const scope = await resolveScope(req);
      const userStats = !scope.isGuest ? await memoryService.getUserMemoryStats(scope.userId) : null;
      ok(res, {
        service: {
          available: memoryService.isAvailable(),
          elasticsearch: memoryService.isElasticAvailable(),
          userHasAccess: !scope.isGuest && scope.memoryOptIn,
          isGuest: scope.isGuest,
          memoryOptIn: scope.memoryOptIn,
        },
        userStats,
      });
    } catch (error) {
      logger.error('Memory status failed', { error, userId: req.user?.userId });
      fail(res, 500, 'MEMORY_STATUS_FAILED', 'Failed to retrieve memory status');
    }
  }
}

export const memoryController = new MemoryController();
