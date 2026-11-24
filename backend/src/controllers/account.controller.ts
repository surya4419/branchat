import { Request, Response } from 'express';
import Joi from 'joi';
import { User } from '../models/User';
import { Conversation } from '../models/Conversation';
import { Message } from '../models/Message';
import { Subchat } from '../models/Subchat';
import { SubchatMessage } from '../models/SubchatMessage';
import { DocumentModel } from '../models/Document';
import { authService } from '../services/auth.service';
import { memoryService } from '../services/memory.service';
import { deleteConversationCascade } from '../services/conversation.service';
import { logger } from '../utils/logger';
import { fail, ok } from '../utils/http';
import { toUserQueryId } from '../utils/ids';

const profileSchema = Joi.object({ name: Joi.string().trim().min(1).max(100).required() });
const passwordSchema = Joi.object({
  currentPassword: Joi.string().required(),
  newPassword: Joi.string().min(8).max(200).required(),
});
const deleteSchema = Joi.object({ password: Joi.string().required() });

function registeredUserId(req: Request, res: Response): string | null {
  if (!req.user?.userId || req.user.isGuest) {
    fail(res, 403, 'GUEST_NOT_ALLOWED', 'This action requires a registered account');
    return null;
  }
  return req.user.userId;
}

export class AccountController {
  /** PUT /api/auth/profile */
  async updateProfile(req: Request, res: Response): Promise<void> {
    const userId = registeredUserId(req, res);
    if (!userId) return;
    const { error, value } = profileSchema.validate(req.body);
    if (error) {
      fail(res, 400, 'VALIDATION_ERROR', error.details[0].message);
      return;
    }
    try {
      const user = await User.findByIdAndUpdate(userId, { name: value.name }, { new: true });
      if (!user) {
        fail(res, 404, 'USER_NOT_FOUND', 'User not found');
        return;
      }
      ok(res, { user: { id: user.id, email: user.email, name: user.name, memoryOptIn: user.memoryOptIn } });
    } catch (err) {
      logger.error('Profile update failed', { error: err, userId });
      fail(res, 500, 'PROFILE_UPDATE_FAILED', 'Failed to update profile');
    }
  }

  /** POST /api/auth/change-password */
  async changePassword(req: Request, res: Response): Promise<void> {
    const userId = registeredUserId(req, res);
    if (!userId) return;
    const { error, value } = passwordSchema.validate(req.body);
    if (error) {
      fail(res, 400, 'VALIDATION_ERROR', error.details[0].message);
      return;
    }
    try {
      const user = await User.findById(userId).select('+password');
      if (!user || !user.password || !(await authService.comparePassword(value.currentPassword, user.password))) {
        fail(res, 401, 'INVALID_CREDENTIALS', 'Current password is incorrect');
        return;
      }
      user.password = await authService.hashPassword(value.newPassword);
      await user.save();
      ok(res, { message: 'Password updated' });
    } catch (err) {
      logger.error('Password change failed', { error: err, userId });
      fail(res, 500, 'PASSWORD_CHANGE_FAILED', 'Failed to change password');
    }
  }

  /** DELETE /api/auth/account - permanently removes the account and all of its data. */
  async deleteAccount(req: Request, res: Response): Promise<void> {
    const userId = registeredUserId(req, res);
    if (!userId) return;
    const { error, value } = deleteSchema.validate(req.body);
    if (error) {
      fail(res, 400, 'VALIDATION_ERROR', error.details[0].message);
      return;
    }
    try {
      const user = await User.findById(userId).select('+password');
      if (!user || !user.password || !(await authService.comparePassword(value.password, user.password))) {
        fail(res, 401, 'INVALID_CREDENTIALS', 'Password is incorrect');
        return;
      }

      const conversations = await Conversation.find({ userId: toUserQueryId(userId) }).select('_id').lean();
      for (const conv of conversations) {
        await deleteConversationCascade(conv._id.toString());
      }
      // Anything left over (for example documents without a conversation).
      await DocumentModel.deleteMany({ userId: toUserQueryId(userId) });
      await memoryService.deleteAllForUser(userId);
      await User.deleteOne({ _id: userId });

      logger.info('Account deleted', { userId, conversations: conversations.length });
      ok(res, { message: 'Account deleted' });
    } catch (err) {
      logger.error('Account deletion failed', { error: err, userId });
      fail(res, 500, 'ACCOUNT_DELETE_FAILED', 'Failed to delete account');
    }
  }

  /** GET /api/auth/export - all of the user's conversations and sub-chats as JSON. */
  async exportData(req: Request, res: Response): Promise<void> {
    const userId = req.user?.userId;
    if (!userId) {
      fail(res, 401, 'AUTHENTICATION_REQUIRED', 'Authentication is required');
      return;
    }
    try {
      const conversations = await Conversation.find({ userId: toUserQueryId(userId) }).sort({ createdAt: 1 }).lean();
      const exported = [];
      for (const conv of conversations) {
        const messages = await Message.find({ conversationId: conv._id, role: { $in: ['user', 'assistant'] } })
          .sort({ createdAt: 1 })
          .lean();
        const subchats = await Subchat.find({ conversationId: conv._id }).sort({ createdAt: 1 }).lean();
        const subchatsWithMessages = [];
        for (const sub of subchats) {
          const subMessages = await SubchatMessage.find({ subchatId: sub._id }).sort({ createdAt: 1 }).lean();
          subchatsWithMessages.push({
            selectedText: sub.contextMessage,
            status: sub.status,
            summary: sub.summary,
            contextSaved: sub.contextSaved,
            messages: subMessages.map((m) => ({ role: m.role, content: m.content, createdAt: m.createdAt })),
          });
        }
        exported.push({
          title: conv.title,
          usePreviousKnowledge: conv.usePreviousKnowledge,
          createdAt: conv.createdAt,
          messages: messages.map((m) => ({ role: m.role, content: m.content, createdAt: m.createdAt })),
          subchats: subchatsWithMessages,
        });
      }
      ok(res, { exportedAt: new Date().toISOString(), conversations: exported });
    } catch (err) {
      logger.error('Data export failed', { error: err, userId });
      fail(res, 500, 'EXPORT_FAILED', 'Failed to export data');
    }
  }
}

export const accountController = new AccountController();
