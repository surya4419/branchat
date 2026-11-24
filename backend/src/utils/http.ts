import { Response } from 'express';

/** Send the standard error envelope used by every endpoint. */
export function fail(res: Response, status: number, code: string, message: string, details?: unknown): void {
  res.status(status).json({
    success: false,
    error: {
      code,
      message,
      timestamp: new Date().toISOString(),
      ...(details !== undefined ? { details } : {}),
    },
  });
}

/** Send the standard success envelope. */
export function ok<T>(res: Response, data: T, status = 200): void {
  res.status(status).json({ success: true, data, timestamp: new Date().toISOString() });
}
