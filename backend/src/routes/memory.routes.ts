import { Router } from 'express';
import { body, param, query } from 'express-validator';
import { memoryController } from '../controllers/memory.controller';
import { authenticate, validateGuestMode, applyUserBasedRateLimit } from '../middleware/auth.middleware';
import { validationMiddleware } from '../middleware/validation.middleware';

const router = Router();

router.use(validateGuestMode);
router.use(authenticate);
router.use(applyUserBasedRateLimit);

/** POST /api/memory/retrieve - semantic search over the user's memories */
router.post(
  '/retrieve',
  [
    body('query').isString().trim().isLength({ min: 1, max: 2000 }),
    body('topK').optional().isInt({ min: 1, max: 20 }),
    body('excludeConversationId').optional().isMongoId(),
  ],
  validationMiddleware,
  memoryController.retrieveMemories.bind(memoryController)
);

/** GET /api/memory/list - the user's memories, newest first */
router.get(
  '/list',
  [query('page').optional().isInt({ min: 1 }), query('limit').optional().isInt({ min: 1, max: 50 })],
  validationMiddleware,
  memoryController.listMemories.bind(memoryController)
);

/** GET /api/memory/status */
router.get('/status', memoryController.getMemoryStatus.bind(memoryController));

/** DELETE /api/memory/:id */
router.delete(
  '/:id',
  [param('id').isMongoId()],
  validationMiddleware,
  memoryController.deleteMemory.bind(memoryController)
);

export { router as memoryRoutes };
