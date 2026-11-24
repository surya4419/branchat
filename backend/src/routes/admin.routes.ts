import { Router } from 'express';
import { adminController } from '../controllers/admin.controller';
import { authenticate, requireAuth, requireAdmin } from '../middleware/auth.middleware';

const router = Router();

// All admin routes require authentication (no guest access)
router.use(authenticate);
router.use(requireAuth);
// ...and the admin API key (ADMIN_API_KEY) sent as the x-admin-key header
router.use(requireAdmin);

/**
 * @route GET /api/admin/usage
 * @desc Get system usage statistics with date range filtering
 * @access Private (registered users with the admin API key)
 * @query startDate - Start date in ISO format (optional)
 * @query endDate - End date in ISO format (optional)  
 * @query days - Number of days back from now (optional, default: 30)
 */
router.get('/usage', adminController.getUsageStats.bind(adminController));

/**
 * @route POST /api/admin/memory/cleanup
 * @desc Clean up old and orphaned memory entries
 * @access Private (registered users with the admin API key)
 * @query olderThanDays - Delete entries older than this many days (optional, default: 90)
 * @query dryRun - If 'true', simulate cleanup without deleting (optional)
 */
router.post('/memory/cleanup', adminController.cleanupMemory.bind(adminController));

/**
 * @route GET /api/admin/health
 * @desc Get system health and metrics overview
 * @access Private (registered users with the admin API key)
 */
router.get('/health', adminController.getSystemHealth.bind(adminController));

/**
 * @route GET /api/admin/tokens
 * @desc Get current token usage statistics
 * @access Private (registered users with the admin API key)
 */
router.get('/tokens', adminController.getTokenStats.bind(adminController));

export { router as adminRoutes };