import mongoose, { ClientSession } from 'mongoose';
import { logger } from './logger';

/** MongoDB reports this when transactions are used on a standalone server (no replica set). */
function transactionsUnsupported(error: unknown): boolean {
  const e = error as { code?: number; codeName?: string; message?: string };
  return (
    e?.code === 20 ||
    e?.codeName === 'IllegalOperation' ||
    /Transaction numbers are only allowed on a replica set member or mongos/i.test(e?.message ?? '')
  );
}

let warnedStandalone = false;

/**
 * Run `work` in a MongoDB transaction so that either all of its writes happen or none do.
 * MongoDB Atlas (a replica set) supports transactions. On a standalone local server the
 * work runs without one, which is still safe for the delete operations that use this
 * because each of them can simply be repeated.
 *
 * `work` may be called more than once if MongoDB retries a transient transaction error,
 * so it must not have side effects outside the database.
 */
export async function withTransaction<T>(work: (session: ClientSession | undefined) => Promise<T>): Promise<T> {
  const session = await mongoose.startSession();
  try {
    let result: T | undefined;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result as T;
  } catch (error) {
    if (!transactionsUnsupported(error)) throw error;
    if (!warnedStandalone) {
      warnedStandalone = true;
      logger.warn('MongoDB does not support transactions here (standalone server); running without one');
    }
    return work(undefined);
  } finally {
    await session.endSession();
  }
}
