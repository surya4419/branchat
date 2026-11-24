import mongoose from 'mongoose';

/** Guest users have string ids like "guest_123_abc". Registered users have ObjectIds. */
export function isGuestId(userId: string): boolean {
  return userId.startsWith('guest_');
}

/** Convert a token user id to the form stored in the userId field of conversations and subchats. */
export function toUserQueryId(userId: string): mongoose.Types.ObjectId | string {
  return isGuestId(userId) ? userId : new mongoose.Types.ObjectId(userId);
}
