import mongoose, { ClientSession } from 'mongoose';
import { Conversation, IConversation } from '../models/Conversation';
import { Message } from '../models/Message';
import { Subchat } from '../models/Subchat';
import { SubchatMessage } from '../models/SubchatMessage';
import { Summary } from '../models/Summary';
import { DocumentModel } from '../models/Document';
import { DocumentChunkModel } from '../models/DocumentChunk';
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
 * Pass a session to make this part of a transaction (see utils/transaction).
 */
export async function deleteConversationCascade(
  conversationId: string,
  session?: ClientSession
): Promise<{ messages: number; subchats: number; documents: number; memories: number }> {
  const id = new mongoose.Types.ObjectId(conversationId);
  const opts = session ? { session } : {};

  const subchats = await Subchat.find({ conversationId: id }, '_id', opts).lean();
  const subchatIds = subchats.map((s) => s._id);

  if (subchatIds.length > 0) {
    await SubchatMessage.deleteMany({ subchatId: { $in: subchatIds } }, opts);
    await Subchat.deleteMany({ _id: { $in: subchatIds } }, opts);
  }

  // Sequential, because operations in one transaction must not run in parallel on the same session.
  const messages = await Message.deleteMany({ conversationId: id }, opts);
  await DocumentChunkModel.deleteMany({ conversationId: id }, opts);
  const documents = await DocumentModel.deleteMany({ conversationId: id }, opts);
  const memories = await Summary.deleteMany({ conversationId: id }, opts);
  await Conversation.deleteOne({ _id: id }, opts);

  return {
    messages: messages.deletedCount ?? 0,
    subchats: subchatIds.length,
    documents: documents.deletedCount ?? 0,
    memories: memories.deletedCount ?? 0,
  };
}
