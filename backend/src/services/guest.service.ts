import mongoose, { ClientSession } from 'mongoose';
import { Conversation } from '../models/Conversation';
import { Subchat } from '../models/Subchat';
import { DocumentModel } from '../models/Document';
import { DocumentChunkModel } from '../models/DocumentChunk';
import { Summary } from '../models/Summary';
import { config } from '../config/environment';
import { deleteConversationCascade } from './conversation.service';
import { isGuestId } from '../utils/ids';
import { logger } from '../utils/logger';
import { withTransaction } from '../utils/transaction';

/** Everything a user owns is found through these collections (messages hang off conversations and sub-chats). */
const OWNED = [Conversation, Subchat, DocumentModel, DocumentChunkModel, Summary] as const;

/** How often expired guest data is looked for. */
const CLEANUP_EVERY_MS = 6 * 60 * 60 * 1000;

/** When a guest session started, from its id ("guest_<milliseconds>_<random>"), or null. */
export function guestCreatedAt(guestId: string): number | null {
  if (!isGuestId(guestId)) return null;
  const ms = Number(guestId.split('_')[1]);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

class GuestService {
  private timer: NodeJS.Timeout | null = null;

  /**
   * Give a guest's chats, sub-chats, documents and memories to a new account (used at sign-up,
   * so trying the app as a guest is not lost). Returns how many conversations moved.
   */
  async moveGuestData(guestId: string, userId: string): Promise<number> {
    if (!isGuestId(guestId) || !mongoose.Types.ObjectId.isValid(userId)) return 0;
    const owner = new mongoose.Types.ObjectId(userId);
    return withTransaction(async (session) => {
      const opts = session ? { session } : {};
      let conversations = 0;
      // One after another: operations in one transaction must not run in parallel.
      for (const model of OWNED) {
        const result = await (model as mongoose.Model<any>).updateMany({ userId: guestId }, { $set: { userId: owner } }, opts);
        if (model === Conversation) conversations = result.modifiedCount;
      }
      return conversations;
    });
  }

  /** Delete everything a guest owns. */
  async deleteGuestData(guestId: string, session?: ClientSession): Promise<void> {
    if (!isGuestId(guestId)) return;
    const opts = session ? { session } : {};
    const conversations = await Conversation.find({ userId: guestId }, '_id', opts).lean();
    for (const c of conversations) await deleteConversationCascade(c._id.toString(), session);
    // Anything left over that is not attached to a conversation any more.
    for (const model of OWNED) await (model as mongoose.Model<any>).deleteMany({ userId: guestId }, opts);
  }

  /**
   * Delete the data of guest sessions older than GUEST_DATA_TTL_HOURS. Their tokens have expired
   * by then (guest tokens are issued with the same lifetime), so nobody can reach the data anyway.
   */
  async cleanupExpired(now = Date.now()): Promise<number> {
    const cutoff = now - config.guest.dataTtlHours * 60 * 60 * 1000;
    const ids = new Set<string>();
    for (const model of OWNED) {
      const found: unknown[] = await (model as mongoose.Model<any>).distinct('userId', { userId: { $regex: /^guest_/ } });
      for (const id of found) if (typeof id === 'string') ids.add(id);
    }
    let deleted = 0;
    for (const id of ids) {
      const created = guestCreatedAt(id);
      if (created === null || created > cutoff) continue;
      try {
        await withTransaction((session) => this.deleteGuestData(id, session));
        deleted++;
      } catch (error) {
        logger.warn('Could not delete expired guest data', { guestId: id, error });
      }
    }
    if (deleted > 0) logger.info('Deleted expired guest sessions', { deleted });
    return deleted;
  }

  /** Clean up now and then every few hours. The timer does not keep the process alive. */
  startCleanup(): void {
    if (this.timer) return;
    const run = () => void this.cleanupExpired().catch((error) => logger.warn('Guest cleanup failed', { error }));
    run();
    this.timer = setInterval(run, CLEANUP_EVERY_MS);
    this.timer.unref();
  }
}

export const guestService = new GuestService();
