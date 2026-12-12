import { Request } from 'express';
import { User } from '../models/User';
import { UserScope } from '../services/context.service';
import { isGuestId } from './ids';

/**
 * Build the per-request user scope. For registered users the memory opt-in flag
 * is read from the database so a settings change applies immediately, instead of
 * relying on the value baked into the JWT at login time. Guests always have memory:
 * it lives only as long as their session (see guest.service).
 */
export async function resolveScope(req: Request): Promise<UserScope> {
  const userId = req.user!.userId as string;
  const isGuest = req.user?.isGuest ?? isGuestId(userId);

  if (isGuest) {
    return { userId, isGuest: true, memoryOptIn: true };
  }

  const user = await User.findById(userId).select('memoryOptIn').lean();
  return { userId, isGuest: false, memoryOptIn: user?.memoryOptIn ?? false };
}
