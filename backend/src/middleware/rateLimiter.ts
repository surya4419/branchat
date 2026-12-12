import rateLimit from 'express-rate-limit';
import type { Request } from 'express';
import { config } from '../config/environment';
import { fail } from '../utils/http';

// General API rate limiter
export const apiLimiter = rateLimit({
  windowMs: config.rateLimit.windowMs,
  max: config.rateLimit.maxRequests,
  message: {
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many requests from this IP, please try again later.',
      timestamp: new Date().toISOString(),
    },
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Stricter rate limiter for LLM endpoints
export const llmLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: config.rateLimit.llmPerMinute,
  message: {
    error: {
      code: 'LLM_RATE_LIMIT_EXCEEDED',
      message: 'Too many AI requests, please wait before trying again.',
      timestamp: new Date().toISOString(),
    },
  },
  standardHeaders: true,
  legacyHeaders: false,
});

// Auth rate limiter
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20, // failed attempts per window
  skipSuccessfulRequests: true,
  message: {
    error: {
      code: 'AUTH_RATE_LIMIT_EXCEEDED',
      message: 'Too many authentication attempts, please try again later.',
      timestamp: new Date().toISOString(),
    },
  },
  standardHeaders: true,
  legacyHeaders: false,
});
// ------------------------------------------------------------------ guests and the demo account

/** Guests and the shared demo account get smaller limits, to protect the Gemini quota. */
const isRestricted = (req: Request) => !!req.user && (req.user.isGuest || req.user.isDemo === true);

/**
 * Counted per visitor (IP address), not per account: the demo is one account shared by everyone,
 * and a new guest session is one click away, so neither would be a real limit.
 */
const visitorKey = (req: Request) => `visitor:${req.ip}`;

const restrictedMessage = (req: Request, what: string, perHour: number) =>
  req.user?.isDemo
    ? `The shared demo allows ${perHour} ${what} per hour for each visitor. Sign up for your own account to keep going.`
    : `Guest sessions allow ${perHour} ${what} per hour. Sign up for a free account to keep going.`;

/** AI requests (chat and sub-chat messages, merges, transcription). Use after authenticate. */
export const restrictedMessageLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: () => config.restrictedLimits.messagesPerHour,
  skip: (req) => !isRestricted(req),
  keyGenerator: visitorKey,
  handler: (req, res) =>
    fail(res, 429, 'GUEST_LIMIT_REACHED', restrictedMessage(req, 'messages', config.restrictedLimits.messagesPerHour)),
  standardHeaders: true,
  legacyHeaders: false,
});

/** Document uploads. Use after authenticate. */
export const restrictedUploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: () => config.restrictedLimits.uploadsPerHour,
  skip: (req) => !isRestricted(req),
  keyGenerator: visitorKey,
  handler: (req, res) =>
    fail(res, 429, 'GUEST_LIMIT_REACHED', restrictedMessage(req, 'uploads', config.restrictedLimits.uploadsPerHour)),
  standardHeaders: true,
  legacyHeaders: false,
});

/** Starting guest or demo sessions, per IP address. */
export const sessionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: () => config.restrictedLimits.sessionsPerHour,
  handler: (_req, res) => fail(res, 429, 'SESSION_LIMIT_REACHED', 'Too many new sessions from this address. Please try again later.'),
  standardHeaders: true,
  legacyHeaders: false,
});
