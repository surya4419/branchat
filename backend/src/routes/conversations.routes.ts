import { Router } from 'express';
import { body, param, query } from 'express-validator';
import { conversationsController } from '../controllers/conversations.controller';
import { authenticate, validateGuestMode, applyUserBasedRateLimit } from '../middleware/auth.middleware';
import { validationMiddleware } from '../middleware/validation.middleware';
import { llmLimiter, restrictedMessageLimiter } from '../middleware/rateLimiter';

const router = Router();

router.use(validateGuestMode);
router.use(authenticate);
router.use(applyUserBasedRateLimit);

/** GET /api/conversations - list the user's conversations */
router.get(
  '/',
  [
    query('page').optional().isInt({ min: 1 }).withMessage('Page must be a positive integer'),
    query('limit').optional().isInt({ min: 1, max: 100 }).withMessage('Limit must be between 1 and 100'),
    query('sortBy').optional().isIn(['createdAt', 'updatedAt', 'lastMessageAt']),
    query('sortOrder').optional().isIn(['asc', 'desc']),
  ],
  validationMiddleware,
  conversationsController.listConversations.bind(conversationsController)
);

/** POST /api/conversations - create a conversation (optionally using previous knowledge) */
router.post(
  '/',
  [
    body('title').optional().isString().trim().isLength({ min: 1, max: 200 }),
    body('usePreviousKnowledge').optional().isBoolean().withMessage('usePreviousKnowledge must be a boolean'),
  ],
  validationMiddleware,
  conversationsController.createConversation.bind(conversationsController)
);

/** GET /api/conversations/:id - conversation with its messages */
router.get(
  '/:id',
  [
    param('id').isMongoId().withMessage('Invalid conversation ID'),
    query('page').optional().isInt({ min: 1 }),
    query('limit').optional().isInt({ min: 1, max: 500 }),
  ],
  validationMiddleware,
  conversationsController.getConversation.bind(conversationsController)
);

/** POST /api/conversations/:id/messages - send a message and get the reply (JSON or SSE with stream=true) */
router.post(
  '/:id/messages',
  llmLimiter,
  restrictedMessageLimiter,
  [
    param('id').isMongoId().withMessage('Invalid conversation ID'),
    body('content').isString().trim().isLength({ min: 1, max: 50000 }),
    body('stream').optional().isBoolean(),
  ],
  validationMiddleware,
  conversationsController.addMessage.bind(conversationsController)
);

/** PATCH /api/conversations/:id - rename */
router.patch(
  '/:id',
  [
    param('id').isMongoId().withMessage('Invalid conversation ID'),
    body('title').isString().trim().isLength({ min: 1, max: 200 }),
  ],
  validationMiddleware,
  conversationsController.updateConversation.bind(conversationsController)
);

/** DELETE /api/conversations/:id - delete with all related data */
router.delete(
  '/:id',
  [param('id').isMongoId().withMessage('Invalid conversation ID')],
  validationMiddleware,
  conversationsController.deleteConversation.bind(conversationsController)
);

export { router as conversationRoutes };
