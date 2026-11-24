import mongoose from 'mongoose';
import { Conversation, IConversation } from '../models/Conversation';
import { Message } from '../models/Message';
import { Subchat } from '../models/Subchat';
import { SubchatMessage } from '../models/SubchatMessage';
import { Summary } from '../models/Summary';
import { DocumentModel } from '../models/Document';
import { elasticService } from './elastic.service';
import { logger } from '../utils/logger';
import { toUserQueryId } from '../utils/ids';

/** Find a conversation owned by the given user, or null. Never throws on a malformed id. */
export async function findOwnedConversation(
  conversationId: string,
  userId: string
): Promise<IConversation | null> {
  if (!mongoose.Types.ObjectId.isValid(conversationId)) return null;
  return Conversation.findOne({ _id: conversationId, userId: toUserQueryId(userId) });
}

/**
 * Delete a conversation and everything that hangs off it: messages, sub-chats and
 * their messages, uploaded documents and long-term memories created from it.
 */
export async function deleteConversationCascade(
  conversationId: string
): Promise<{ messages: number; subchats: number; documents: number; memories: number }> {
  const id = new mongoose.Types.ObjectId(conversationId);

  const subchats = await Subchat.find({ conversationId: id }).select('_id').lean();
  const subchatIds = subchats.map((s) => s._id);
  const memoryDocs = await Summary.find({ conversationId: id }).select('subchatId').lean();

  if (subchatIds.length > 0) {
    await SubchatMessage.deleteMany({ subchatId: { $in: subchatIds } });
    await Subchat.deleteMany({ _id: { $in: subchatIds } });
  }

  const [messages, documents, memories] = await Promise.all([
    Message.deleteMany({ conversationId: id }),
    DocumentModel.deleteMany({ conversationId: id }),
    Summary.deleteMany({ conversationId: id }),
  ]);
  await Conversation.deleteOne({ _id: id });

  if (elasticService.isAvailable()) {
    for (const doc of memoryDocs) {
      try {
        await elasticService.deleteMemory(doc.subchatId.toString());
      } catch (error) {
        logger.warn('Failed to delete memory from Elasticsearch', { subchatId: doc.subchatId, error });
      }
    }
  }

  return {
    messages: messages.deletedCount ?? 0,
    subchats: subchatIds.length,
    documents: documents.deletedCount ?? 0,
    memories: memories.deletedCount ?? 0,
  };
}
