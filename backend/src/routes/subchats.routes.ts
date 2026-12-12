import { Router } from 'express';
import { body, param, query } from 'express-validator';
import { subchatsController } from '../controllers/subchats.controller';
import { mergeController } from '../controllers/merge.controller';
import { authenticate, validateGuestMode, applyUserBasedRateLimit } from '../middleware/auth.middleware';
import { validationMiddleware } from '../middleware/validation.middleware';
import { llmLimiter, restrictedMessageLimiter } from '../middleware/rateLimiter';

const router = Router();

router.use(validateGuestMode);
router.use(authenticate);
router.use(applyUserBasedRateLimit);

/** POST /api/subchats - create a sub-chat branched from a message (optionally from selected text) */
router.post(
  '/',
  [
    body('conversationId').isMongoId().withMessage('Valid conversation ID is required'),
    body('parentMessageId').optional().isMongoId().withMessage('Parent message ID must be a valid ID'),
    body('contextMessage').optional().isString().isLength({ min: 1, max: 10000 }),
    body('title').optional().isString().trim().isLength({ min: 1, max: 200 }),
  ],
  validationMiddleware,
  subchatsController.createSubchat.bind(subchatsController)
);

/** GET /api/subchats?conversationId=... - sub-chats of a conversation */
router.get(
  '/',
  [query('conversationId').isMongoId().withMessage('Valid conversation ID is required')],
  validationMiddleware,
  subchatsController.listSubchats.bind(subchatsController)
);

/** GET /api/subchats/:id - sub-chat with its messages */
router.get(
  '/:id',
  [param('id').isMongoId().withMessage('Invalid sub-chat ID')],
  validationMiddleware,
  subchatsController.getSubchat.bind(subchatsController)
);

/** POST /api/subchats/:id/messages - send a message and get the reply (JSON or SSE with stream=true) */
router.post(
  '/:id/messages',
  llmLimiter,
  restrictedMessageLimiter,
  [
    param('id').isMongoId().withMessage('Invalid sub-chat ID'),
    body('content').isString().trim().isLength({ min: 1, max: 50000 }),
    body('stream').optional().isBoolean(),
  ],
  validationMiddleware,
  subchatsController.addMessage.bind(subchatsController)
);

/** POST /api/subchats/:id/merge - merge back into the parent conversation (saveContext true/false) */
router.post(
  '/:id/merge',
  llmLimiter,
  restrictedMessageLimiter,
  [param('id').isMongoId().withMessage('Invalid sub-chat ID'), body('saveContext').optional().isBoolean()],
  validationMiddleware,
  mergeController.mergeSubchat.bind(mergeController)
);

/** POST /api/subchats/:id/reopen - continue a merged sub-chat */
router.post(
  '/:id/reopen',
  [param('id').isMongoId().withMessage('Invalid sub-chat ID')],
  validationMiddleware,
  subchatsController.reopenSubchat.bind(subchatsController)
);

/** DELETE /api/subchats/:id - discard a sub-chat */
router.delete(
  '/:id',
  [param('id').isMongoId().withMessage('Invalid sub-chat ID')],
  validationMiddleware,
  subchatsController.deleteSubchat.bind(subchatsController)
);

export { router as subchatRoutes };
