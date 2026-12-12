import { Request, Response } from 'express';
import Joi from 'joi';
import { User } from '../models/User';
import { Conversation } from '../models/Conversation';
import { Message } from '../models/Message';
import { Subchat } from '../models/Subchat';
import { SubchatMessage } from '../models/SubchatMessage';
import { DocumentModel } from '../models/Document';
import { DocumentChunkModel } from '../models/DocumentChunk';
import { authService } from '../services/auth.service';
import { memoryService } from '../services/memory.service';
import { deleteConversationCascade } from '../services/conversation.service';
import { logger } from '../utils/logger';
import { fail, ok } from '../utils/http';
import { toUserQueryId } from '../utils/ids';
import { withTransaction } from '../utils/transaction';

const profileSchema = Joi.object({ name: Joi.string().trim().min(1).max(100).required() });
const passwordSchema = Joi.object({
  currentPassword: Joi.string().required(),
  newPassword: Joi.string().min(8).max(200).required(),
});
const deleteSchema = Joi.object({ password: Joi.string().required() });

const DEMO_READ_ONLY = 'The demo account is shared, so its settings cannot be changed. Sign up for your own account.';

/** The user id for account changes: registered users only, and never the shared demo account. */
function registeredUserId(req: Request, res: Response): string | null {
  if (!req.user?.userId || req.user.isGuest) {
    fail(res, 403, 'GUEST_NOT_ALLOWED', 'This action requires a registered account');
    return null;
  }
  if (req.user.isDemo) {
    fail(res, 403, 'DEMO_READ_ONLY', DEMO_READ_ONLY);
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
      if (user?.isDemo) {
        fail(res, 403, 'DEMO_READ_ONLY', DEMO_READ_ONLY);
        return;
      }
      if (!user || !user.password || !(await authService.comparePassword(value.currentPassword, user.password))) {
        fail(res, 401, 'INVALID_CREDENTIALS', 'Current password is incorrect');
        return;
      }
      user.password = await authService.hashPassword(value.newPassword);
      // Revoke every session issued with the old password, then give this one a fresh token.
      user.tokenVersion = (user.tokenVersion ?? 0) + 1;
      await user.save();
      const token = authService.generateToken({
        userId: user.id,
        isGuest: false,
        memoryOptIn: user.memoryOptIn,
        tokenVersion: user.tokenVersion,
      });
      ok(res, { message: 'Password updated. Other sessions have been signed out.', token });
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
      if (user?.isDemo) {
        fail(res, 403, 'DEMO_READ_ONLY', DEMO_READ_ONLY);
        return;
      }
      if (!user || !user.password || !(await authService.comparePassword(value.password, user.password))) {
        fail(res, 401, 'INVALID_CREDENTIALS', 'Password is incorrect');
        return;
      }

      // All or nothing: if any step fails, the account and every piece of its data stay intact.
      const deletedConversations = await withTransaction(async (session) => {
        const opts = session ? { session } : {};
        const conversations = await Conversation.find({ userId: toUserQueryId(userId) }, '_id', opts).lean();
        for (const conv of conversations) {
          await deleteConversationCascade(conv._id.toString(), session);
        }
        // Anything left over (for example documents without a conversation).
        await DocumentChunkModel.deleteMany({ userId: toUserQueryId(userId) }, opts);
        await DocumentModel.deleteMany({ userId: toUserQueryId(userId) }, opts);
        await memoryService.deleteAllForUser(userId, session);
        await User.deleteOne({ _id: userId }, opts);
        return conversations.length;
      });

      logger.info('Account deleted', { userId, conversations: deletedConversations });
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
      // Four queries in total, however many conversations and sub-chats there are.
      const conversations = await Conversation.find({ userId: toUserQueryId(userId) }).sort({ createdAt: 1 }).lean();
      const conversationIds = conversations.map((c) => c._id);
      const [messages, subchats] = await Promise.all([
        Message.find({ conversationId: { $in: conversationIds }, role: { $in: ['user', 'assistant'] } })
          .sort({ createdAt: 1 })
          .select('conversationId role content createdAt')
          .lean(),
        Subchat.find({ conversationId: { $in: conversationIds } }).sort({ createdAt: 1 }).lean(),
      ]);
      const subMessages = await SubchatMessage.find({
        subchatId: { $in: subchats.map((s) => s._id) },
        role: { $in: ['user', 'assistant'] },
      })
        .sort({ createdAt: 1 })
        .select('subchatId role content createdAt')
        .lean();

      const group = <T, K>(items: T[], key: (item: T) => K) => {
        const map = new Map<string, T[]>();
        for (const item of items) {
          const k = String(key(item));
          const list = map.get(k);
          if (list) list.push(item);
          else map.set(k, [item]);
        }
        return map;
      };
      const messagesByConversation = group(messages, (m) => m.conversationId);
      const subchatsByConversation = group(subchats, (s) => s.conversationId);
      const messagesBySubchat = group(subMessages, (m) => m.subchatId);
      const plain = (m: { role: string; content: string; createdAt: Date }) => ({ role: m.role, content: m.content, createdAt: m.createdAt });

      const exported = conversations.map((conv) => ({
        title: conv.title,
        usePreviousKnowledge: conv.usePreviousKnowledge,
        createdAt: conv.createdAt,
        messages: (messagesByConversation.get(String(conv._id)) ?? []).map(plain),
        subchats: (subchatsByConversation.get(String(conv._id)) ?? []).map((sub) => ({
          selectedText: sub.contextMessage,
          status: sub.status,
          summary: sub.summary,
          contextSaved: sub.contextSaved,
          messages: (messagesBySubchat.get(String(sub._id)) ?? []).map(plain),
        })),
      }));
      ok(res, { exportedAt: new Date().toISOString(), conversations: exported });
    } catch (err) {
      logger.error('Data export failed', { error: err, userId });
      fail(res, 500, 'EXPORT_FAILED', 'Failed to export data');
    }
  }
}

export const accountController = new AccountController();
