import Joi from 'joi';
import dotenv from 'dotenv';

// Load environment variables
dotenv.config();

// Environment validation schema
const envSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'production', 'test').default('development'),
  PORT: Joi.number().default(3001),

  // Database
  MONGODB_URI: Joi.string().required(),

  // Gemini AI
  GEMINI_API_KEY: Joi.string().required(),
  GEMINI_MODEL: Joi.string().default('gemini-3.8-flash'),
  // Used for summaries (chat memories and sub-chat merges). Gemini quotas are per model, so a
  // lighter model here keeps the main model's quota for replies.
  GEMINI_SUMMARY_MODEL: Joi.string().default('gemini-3.5-flash-lite'),
  // Dedicated speech-to-text model used for voice input.
  GEMINI_TRANSCRIBE_MODEL: Joi.string().default('gemini-3.5-transcribe'),
  // BCP-47 language of voice input (for example en-US, en-GB, en-IN). Empty = auto-detect.
  TRANSCRIBE_LANGUAGE: Joi.string().allow('').default('en-US'),
  GEMINI_EMBEDDING_MODEL: Joi.string().default('gemini-embedding-001'),
  EMBEDDING_DIMENSIONS: Joi.number().integer().min(128).max(3072).default(768),

  // JWT
  JWT_SECRET: Joi.string().min(16).required(),
  JWT_EXPIRES_IN: Joi.string().default('7d'),

  // Rate Limiting
  RATE_LIMIT_WINDOW_MS: Joi.number().default(900000), // 15 minutes
  RATE_LIMIT_MAX_REQUESTS: Joi.number().default(100),
  LLM_RATE_LIMIT_PER_MINUTE: Joi.number().default(30),

  // Guest Mode
  ALLOW_GUEST: Joi.boolean().default(true),
  // Guest sessions (and their chats, documents and memories) last this long, then are deleted.
  GUEST_DATA_TTL_HOURS: Joi.number().integer().min(1).default(168),
  // Per-user limits for guests and the shared demo account, to protect the Gemini quota.
  GUEST_MESSAGES_PER_HOUR: Joi.number().integer().min(1).default(20),
  GUEST_UPLOADS_PER_HOUR: Joi.number().integer().min(1).default(3),
  // New guest or demo sessions one IP address may start per hour.
  GUEST_SESSIONS_PER_HOUR: Joi.number().integer().min(1).default(10),

  // Shared demo account, pre-filled with sample chats and reset on every server start
  DEMO_ENABLED: Joi.boolean().default(true),
  // example.com is reserved for examples, so it can never be a real person's address.
  DEMO_EMAIL: Joi.string().email().default('demo@example.com'),

  // CORS
  CORS_ORIGIN: Joi.string().default('http://localhost:5173'),

  // Logging
  LOG_LEVEL: Joi.string().valid('error', 'warn', 'info', 'debug').default('info'),

  // Memory Settings
  MEMORY_TOP_K: Joi.number().default(5),
  MEMORY_SIMILARITY_THRESHOLD: Joi.number().default(0.6),

  // LLM Settings
  MAX_TOKENS: Joi.number().default(8192),
  // Leave unset to use the model's own default temperature.
  TEMPERATURE: Joi.number().min(0).max(2).optional(),

  // Admin
  ADMIN_API_KEY: Joi.string().optional().allow('')
}).unknown();

// Validate environment variables
const { error, value: envVars } = envSchema.validate(process.env);

if (error) {
  throw new Error(`Config validation error: ${error.message}`);
}

export const config = {
  env: envVars.NODE_ENV as string,
  port: envVars.PORT as number,
  database: {
    uri: envVars.MONGODB_URI as string,
  },
  gemini: {
    apiKey: envVars.GEMINI_API_KEY as string,
    model: envVars.GEMINI_MODEL as string,
    summaryModel: envVars.GEMINI_SUMMARY_MODEL as string,
    transcribeModel: envVars.GEMINI_TRANSCRIBE_MODEL as string,
    transcribeLanguage: envVars.TRANSCRIBE_LANGUAGE as string,
    embeddingModel: envVars.GEMINI_EMBEDDING_MODEL as string,
    embeddingDimensions: envVars.EMBEDDING_DIMENSIONS as number,
    maxTokens: envVars.MAX_TOKENS as number,
    temperature: envVars.TEMPERATURE as number | undefined,
  },
  jwt: {
    secret: envVars.JWT_SECRET as string,
    expiresIn: envVars.JWT_EXPIRES_IN as string,
  },
  rateLimit: {
    windowMs: envVars.RATE_LIMIT_WINDOW_MS as number,
    maxRequests: envVars.RATE_LIMIT_MAX_REQUESTS as number,
    llmPerMinute: envVars.LLM_RATE_LIMIT_PER_MINUTE as number,
  },
  cors: {
    origin: envVars.CORS_ORIGIN as string,
  },
  guest: {
    allowed: envVars.ALLOW_GUEST as boolean,
    dataTtlHours: envVars.GUEST_DATA_TTL_HOURS as number,
  },
  /** Limits for guests and the demo account. Read on every request, so tests can change them. */
  restrictedLimits: {
    messagesPerHour: envVars.GUEST_MESSAGES_PER_HOUR as number,
    uploadsPerHour: envVars.GUEST_UPLOADS_PER_HOUR as number,
    sessionsPerHour: envVars.GUEST_SESSIONS_PER_HOUR as number,
  },
  demo: {
    enabled: envVars.DEMO_ENABLED as boolean,
    email: envVars.DEMO_EMAIL as string,
  },
  logging: {
    level: envVars.LOG_LEVEL as string,
  },
  memory: {
    topK: envVars.MEMORY_TOP_K as number,
    similarityThreshold: envVars.MEMORY_SIMILARITY_THRESHOLD as number,
  },
  admin: {
    apiKey: (envVars.ADMIN_API_KEY || undefined) as string | undefined,
  },
};

export default config;
