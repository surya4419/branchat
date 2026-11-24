import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import type { Express } from 'express';
import type { FakeLlm } from './fakeLlm';

export interface Harness {
  app: Express;
  llm: FakeLlm;
  stop: () => Promise<void>;
}

/**
 * Starts an in-memory MongoDB, points the app's config at it and loads the Express app.
 * Must be called from a test file that has mocked '../src/services/llm.service'
 * with the fake LLM returned by getFakeLlm().
 */
export async function startHarness(llm: FakeLlm): Promise<Harness> {
  const mongod = await MongoMemoryServer.create();

  process.env.NODE_ENV = 'test';
  process.env.MONGODB_URI = mongod.getUri('branchat-test');
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.JWT_SECRET = 'test-secret-test-secret';
  process.env.ALLOW_GUEST = 'true';
  process.env.RATE_LIMIT_MAX_REQUESTS = '100000';
  process.env.LLM_RATE_LIMIT_PER_MINUTE = '100000';
  process.env.ADMIN_API_KEY = 'admin-test-key';
  process.env.LOG_LEVEL = 'error';
  delete process.env.ELASTIC_URL;

  await mongoose.connect(process.env.MONGODB_URI);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const app = require('../src/app').default as Express;

  return {
    app,
    llm,
    stop: async () => {
      await mongoose.disconnect();
      await mongod.stop();
    },
  };
}

export interface Session {
  token: string;
  auth: { Authorization: string };
  userId?: string;
}

export async function register(app: Express, email: string, password = 'password123'): Promise<Session> {
  const res = await request(app).post('/api/auth/register').send({ email, password, name: email.split('@')[0] });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  const token = res.body.data.token as string;
  return { token, auth: { Authorization: `Bearer ${token}` }, userId: res.body.data.user.id };
}

export async function guest(app: Express): Promise<Session> {
  const res = await request(app).post('/api/auth/guest');
  if (res.status !== 200 && res.status !== 201) throw new Error(`guest failed: ${res.status} ${JSON.stringify(res.body)}`);
  const token = res.body.data.token as string;
  return { token, auth: { Authorization: `Bearer ${token}` } };
}

/** Parse a Server-Sent Events response body into [{event, data}]. */
export function parseSSE(body: string): { event: string; data: any }[] {
  return body
    .split('\n\n')
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? 'message';
      const data = /^data: (.*)$/m.exec(block)?.[1];
      return { event, data: data ? JSON.parse(data) : null };
    });
}

/** supertest helper that buffers a text/event-stream response as text. */
export function bufferText(res: any, cb: (err: Error | null, body: any) => void): void {
  res.setEncoding('utf8');
  let data = '';
  res.on('data', (chunk: string) => (data += chunk));
  res.on('end', () => cb(null, data));
}
