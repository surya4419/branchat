import request from 'supertest';
import mongoose from 'mongoose';
import { llm } from './fakeLlmSingleton';
import { startHarness, register, guest, waitForDocument, Harness, Session } from './harness';
import { makePdf } from './pdf';

jest.mock('../src/services/llm.service', () => ({
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  llmService: require('./fakeLlmSingleton').llm,
}));

let h: Harness;
let alice: Session;

const db = () => mongoose.connection;
const oid = (id?: string) => new mongoose.Types.ObjectId(id);
const systemPromptOf = (call: { messages?: { role: string; content: string }[] }) =>
  call.messages?.find((m) => m.role === 'system')?.content ?? '';
const replyCall = () => [...llm.calls].reverse().find((c) => c.kind === 'chat' || c.kind === 'stream')!;

// App modules are loaded only after the harness has set the environment (see startHarness).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const appConfig = () => require('../src/config/environment').config;

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 5000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function newChat(s: Session, usePreviousKnowledge = false, title = 'Chat') {
  const res = await request(h.app).post('/api/conversations').set(s.auth).send({ title, usePreviousKnowledge });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

const postMessage = (s: Session, conversationId: string, content: string) =>
  request(h.app).post(`/api/conversations/${conversationId}/messages`).set(s.auth).send({ content });

async function send(s: Session, conversationId: string, content: string) {
  const res = await postMessage(s, conversationId, content);
  expect(res.status).toBe(201);
  return res.body.data;
}

async function demo(): Promise<Session & { user: any }> {
  const res = await request(h.app).post('/api/auth/demo');
  expect(res.status).toBe(200);
  const token = res.body.data.token as string;
  return { token, auth: { Authorization: `Bearer ${token}` }, userId: res.body.data.user.id, user: res.body.data.user };
}

beforeAll(async () => {
  h = await startHarness(llm);
  alice = await register(h.app, 'alice@example.com');
});

afterAll(async () => {
  await h.stop();
});

beforeEach(() => llm.reset());

// These run first: the limits count requests per visitor (IP address) for the whole file.
describe('limits for guests and the demo account', () => {
  const withLimits = async (limits: Partial<Record<'messagesPerHour' | 'uploadsPerHour' | 'sessionsPerHour', number>>, fn: () => Promise<void>) => {
    const saved = { ...appConfig().restrictedLimits };
    Object.assign(appConfig().restrictedLimits, limits);
    try {
      await fn();
    } finally {
      Object.assign(appConfig().restrictedLimits, saved);
    }
  };

  it('limits how many guest or demo sessions one address can start', async () => {
    await withLimits({ sessionsPerHour: 2 }, async () => {
      expect((await request(h.app).post('/api/auth/guest')).status).toBe(200);
      expect((await request(h.app).post('/api/auth/demo')).status).toBe(200);
      const third = await request(h.app).post('/api/auth/guest');
      expect(third.status).toBe(429);
      expect(third.body.error.code).toBe('SESSION_LIMIT_REACHED');
    });
  });

  it('limits messages per visitor, shared across guest and demo sessions, but not registered users', async () => {
    const g = await guest(h.app);
    const d = await demo();
    const gChat = await newChat(g);
    const dChat = await newChat(d);
    const aChat = await newChat(alice);
    await withLimits({ messagesPerHour: 2 }, async () => {
      await send(g, gChat, 'first guest question');
      await send(d, dChat, 'first demo question');
      const blocked = await postMessage(g, gChat, 'third question this hour');
      expect(blocked.status).toBe(429);
      expect(blocked.body.error.code).toBe('GUEST_LIMIT_REACHED');
      expect(blocked.body.error.message).toMatch(/Guest sessions allow 2 messages per hour/);
      const demoBlocked = await postMessage(d, dChat, 'another demo question');
      expect(demoBlocked.status).toBe(429);
      expect(demoBlocked.body.error.message).toMatch(/shared demo/);
      // A new guest session does not reset the count.
      const fresh = await guest(h.app);
      expect((await postMessage(fresh, await newChat(fresh), 'new session question')).status).toBe(429);
      // Registered users have their normal limits.
      await send(alice, aChat, 'registered users are not limited here');
    });
  });

  it('limits uploads for guests', async () => {
    const g = await guest(h.app);
    const chat = await newChat(g);
    const upload = () =>
      request(h.app)
        .post('/api/documents/upload')
        .set(g.auth)
        .field('conversationId', chat)
        .attach('file', makePdf(['A short page about limits.']), { filename: 'a.pdf', contentType: 'application/pdf' });
    await withLimits({ uploadsPerHour: 1 }, async () => {
      const first = await upload();
      expect(first.status).toBe(202);
      await waitForDocument(h.app, g.auth, first.body.data.document.id);
      const second = await upload();
      expect(second.status).toBe(429);
      expect(second.body.error.message).toMatch(/1 uploads per hour/);
    });
  });
});

describe('guest memory', () => {
  it('stores memories under the guest id and keeps them private to that guest', async () => {
    const g = await guest(h.app);
    const chat = await newChat(g, false, 'Guest chat');
    await send(g, chat, 'How should I cache API responses in Redis?');
    const memory = await waitFor(() => db().collection('summaries').findOne({ conversationId: oid(chat) }));
    expect(memory.userId).toMatch(/^guest_/);

    const list = await request(h.app).get('/api/memory/list').set(g.auth);
    expect(list.status).toBe(200);
    expect(list.body.data.memories.map((m: any) => m.conversationId)).toContain(chat);

    const other = await guest(h.app);
    const otherList = await request(h.app).get('/api/memory/list').set(other.auth);
    expect(otherList.body.data.memories).toHaveLength(0);
    expect((await request(h.app).delete(`/api/memory/${list.body.data.memories[0].id}`).set(other.auth)).status).toBe(404);

    // Guests cannot switch memory off (there is no account to store the setting).
    expect((await request(h.app).put('/api/auth/memory-settings').set(g.auth).send({ memoryOptIn: false })).status).toBe(403);
  });
});

describe('signing up keeps what was done as a guest', () => {
  it('moves chats, sub-chats, documents and memories to the new account', async () => {
    const g = await guest(h.app);
    const chat = await newChat(g, false, 'Tried as a guest');
    const sent = await send(g, chat, 'Explain how JWT refresh tokens work');
    await waitFor(() => db().collection('summaries').findOne({ conversationId: oid(chat) }));
    const sub = await request(h.app)
      .post('/api/subchats')
      .set(g.auth)
      .send({ conversationId: chat, parentMessageId: sent.assistantMessage.id, contextMessage: 'refresh tokens' });
    expect(sub.status).toBe(201);
    const up = await request(h.app)
      .post('/api/documents/upload')
      .set(g.auth)
      .field('conversationId', chat)
      .attach('file', makePdf(['Token rotation notes for the guest.']), { filename: 'notes.pdf', contentType: 'application/pdf' });
    await waitForDocument(h.app, g.auth, up.body.data.document.id);

    // The browser sends its guest token with the sign-up request.
    const res = await request(h.app)
      .post('/api/auth/register')
      .set(g.auth)
      .send({ email: 'former-guest@example.com', password: 'password123' });
    expect(res.status).toBe(201);
    expect(res.body.data.movedConversations).toBe(1);
    const user = { auth: { Authorization: `Bearer ${res.body.data.token}` } };

    const chats = await request(h.app).get('/api/conversations').set(user.auth);
    expect(chats.body.data.data.map((c: any) => c.id)).toContain(chat);
    const messages = await request(h.app).get(`/api/conversations/${chat}`).set(user.auth);
    expect(messages.status).toBe(200);
    expect(JSON.stringify(messages.body.data)).toContain('JWT refresh tokens');
    const docs = await request(h.app).get(`/api/documents/list?conversationId=${chat}`).set(user.auth);
    expect(docs.body.data.documents).toHaveLength(1);
    const memories = await request(h.app).get('/api/memory/list').set(user.auth);
    expect(memories.body.data.memories.length).toBeGreaterThan(0);
    const userId = oid(res.body.data.user.id);
    expect(await db().collection('subchats').countDocuments({ userId })).toBe(1);
    expect(await db().collection('documentchunks').countDocuments({ userId })).toBeGreaterThan(0);

    // Nothing is left under the guest id.
    const guestChats = await request(h.app).get('/api/conversations').set(g.auth);
    expect(guestChats.body.data.data).toHaveLength(0);
  });

  it('registers normally without a guest token, and ignores a registered user\'s token', async () => {
    const res = await request(h.app).post('/api/auth/register').set(alice.auth).send({ email: 'plain@example.com', password: 'password123' });
    expect(res.status).toBe(201);
    expect(res.body.data.movedConversations).toBe(0);
  });
});

describe('cleanup of expired guest sessions', () => {
  it('deletes the data of guests older than GUEST_DATA_TTL_HOURS and keeps current ones', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { guestService } = require('../src/services/guest.service');
    const ttlMs = appConfig().guest.dataTtlHours * 60 * 60 * 1000;
    const oldGuest = `guest_${Date.now() - ttlMs - 60_000}_old`;
    const conv = await db().collection('conversations').insertOne({
      userId: oldGuest,
      title: 'Old guest chat',
      usePreviousKnowledge: false,
      messageCount: 1,
      lastMessageAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db().collection('messages').insertOne({ conversationId: conv.insertedId, role: 'user', content: 'old', createdAt: new Date() });
    await db().collection('summaries').insertOne({ userId: oldGuest, kind: 'conversation', conversationId: conv.insertedId, title: 't', content: 'c' });

    const current = await guest(h.app);
    const keep = await newChat(current, false, 'Current guest chat');

    expect(await guestService.cleanupExpired()).toBe(1);
    expect(await db().collection('conversations').countDocuments({ userId: oldGuest })).toBe(0);
    expect(await db().collection('messages').countDocuments({ conversationId: conv.insertedId })).toBe(0);
    expect(await db().collection('summaries').countDocuments({ userId: oldGuest })).toBe(0);
    expect(await db().collection('conversations').countDocuments({ _id: oid(keep) })).toBe(1);
  });

  it('issues guest tokens that expire with the guest data', async () => {
    const g = await guest(h.app);
    const payload = JSON.parse(Buffer.from(g.token.split('.')[1], 'base64url').toString());
    expect(payload.exp - payload.iat).toBe(appConfig().guest.dataTtlHours * 3600);
    expect(payload.memoryOptIn).toBe(true);
  });
});

describe('shared demo account', () => {
  // Earlier tests chatted in the demo account; start these from the sample data.
  beforeAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    await require('../src/services/demo.service').demoService.reset();
  });

  it('signs in with one click to sample chats with a merged sub-chat and memories', async () => {
    const d = await demo();
    expect(d.user.isDemo).toBe(true);
    const chats = await request(h.app).get('/api/conversations').set(d.auth);
    const text = JSON.stringify(chats.body.data);
    expect(text).toContain('Choosing a database for the expense tracker');
    expect(text).toContain('Planning a 5-day trip to Kyoto');
    expect(text).toContain('Start here');

    const userId = oid(d.userId);
    const subchat = await db().collection('subchats').findOne({ userId });
    expect(subchat).toMatchObject({ status: 'resolved', contextSaved: true });
    const memories = await request(h.app).get('/api/memory/list').set(d.auth);
    expect(memories.body.data.memories.map((m: any) => m.kind).sort()).toEqual(['conversation', 'conversation', 'subchat']);

    const me = await request(h.app).get('/api/auth/me').set(d.auth);
    expect(me.body.data.user.isDemo).toBe(true);
  });

  it('recalls the sample chats through long-term memory in the welcome chat', async () => {
    const d = await demo();
    const welcome = await db().collection('conversations').findOne({ userId: oid(d.userId), title: /Start here/ });
    await send(d, welcome!._id.toString(), 'Which database did I choose for my expense tracker, and which indexes?');
    const prompt = systemPromptOf(replyCall());
    expect(prompt).toContain('LONG-TERM MEMORY');
    expect(prompt).toContain('MongoDB Atlas');
  });

  it('shows the merged sub-chat context in the database chat', async () => {
    const d = await demo();
    const dbChat = await db().collection('conversations').findOne({ userId: oid(d.userId), title: /expense tracker/ });
    await send(d, dbChat!._id.toString(), 'Remind me of the index rule from the branch');
    expect(systemPromptOf(replyCall())).toContain('ESR rule');
  });

  it('keeps account settings read-only', async () => {
    const d = await demo();
    const attempts = [
      request(h.app).post('/api/auth/change-password').set(d.auth).send({ currentPassword: 'x', newPassword: 'password123' }),
      request(h.app).delete('/api/auth/account').set(d.auth).send({ password: 'x' }),
      request(h.app).put('/api/auth/profile').set(d.auth).send({ name: 'Vandal' }),
      request(h.app).put('/api/auth/memory-settings').set(d.auth).send({ memoryOptIn: false }),
    ];
    for (const res of await Promise.all(attempts)) {
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('DEMO_READ_ONLY');
    }
    // Nobody can register the demo email or sign in to it with a password.
    const reg = await request(h.app).post('/api/auth/register').send({ email: appConfig().demo.email, password: 'password123' });
    expect(reg.status).toBe(409);
    const login = await request(h.app).post('/api/auth/login').send({ email: appConfig().demo.email, password: 'password123' });
    expect(login.status).toBe(401);
  });

  it('resets to the samples, reusing cached embeddings instead of calling Gemini again', async () => {
    const d = await demo();
    const chats = await request(h.app).get('/api/conversations').set(d.auth);
    for (const c of chats.body.data.data) {
      await request(h.app).delete(`/api/conversations/${c.id}`).set(d.auth);
    }
    await newChat(d, false, 'Left behind by a visitor');

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { demoService } = require('../src/services/demo.service');
    const spy = jest.spyOn(llm, 'createEmbeddings');
    const userId = await demoService.reset();
    expect(spy).not.toHaveBeenCalled(); // all sample embeddings came from the cache
    spy.mockRestore();

    expect(userId).toBe(d.userId); // same account, so open demo sessions keep working
    const titles = (await db().collection('conversations').find({ userId: oid(userId) }).toArray()).map((c) => c.title);
    expect(titles).toHaveLength(3);
    expect(titles).not.toContain('Left behind by a visitor');
    const embedded = await db().collection('messages').countDocuments({ conversationId: { $exists: true }, embedding: { $exists: true } });
    expect(embedded).toBeGreaterThanOrEqual(8);
    expect((await request(h.app).get('/api/conversations').set(d.auth)).status).toBe(200);
  });
});
