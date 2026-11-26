import request from 'supertest';
import mongoose from 'mongoose';
import { llm } from './fakeLlmSingleton';
import { startHarness, register, Harness } from './harness';

jest.mock('../src/services/llm.service', () => ({
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  llmService: require('./fakeLlmSingleton').llm,
}));

let h: Harness;
const db = () => mongoose.connection;
const oid = (id?: string) => new mongoose.Types.ObjectId(id);

beforeAll(async () => {
  h = await startHarness(llm);
});

afterAll(async () => {
  await h.stop();
});

describe('session revocation', () => {
  it('a password change signs out every other session and keeps the current one', async () => {
    const laptop = await register(h.app, 'rev@example.com');
    const phoneLogin = await request(h.app).post('/api/auth/login').send({ email: 'rev@example.com', password: 'password123' });
    const phone = { Authorization: `Bearer ${phoneLogin.body.data.token}` };
    expect((await request(h.app).get('/api/conversations').set(phone)).status).toBe(200);

    const change = await request(h.app)
      .post('/api/auth/change-password')
      .set(laptop.auth)
      .send({ currentPassword: 'password123', newPassword: 'brand-new-pass' });
    expect(change.status).toBe(200);
    const freshToken = change.body.data.token as string;
    expect(freshToken).toBeTruthy();

    // Both old tokens are now rejected, including the laptop's own old one.
    const oldPhone = await request(h.app).get('/api/conversations').set(phone);
    expect(oldPhone.status).toBe(401);
    expect(oldPhone.body.error.code).toBe('TOKEN_REVOKED');
    expect((await request(h.app).get('/api/conversations').set(laptop.auth)).status).toBe(401);

    // The token returned by the password change keeps the current session signed in.
    expect((await request(h.app).get('/api/conversations').set({ Authorization: `Bearer ${freshToken}` })).status).toBe(200);

    // A new login works with the new password.
    const relogin = await request(h.app).post('/api/auth/login').send({ email: 'rev@example.com', password: 'brand-new-pass' });
    expect((await request(h.app).get('/api/auth/me').set({ Authorization: `Bearer ${relogin.body.data.token}` })).status).toBe(200);
  });

  it('tokens of a deleted account stop working immediately', async () => {
    const s = await register(h.app, 'gone@example.com');
    expect((await request(h.app).delete('/api/auth/account').set(s.auth).send({ password: 'password123' })).status).toBe(200);
    const after = await request(h.app).get('/api/conversations').set(s.auth);
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('USER_NOT_FOUND');
  });

  it('tokens issued before tokenVersion existed are still accepted', async () => {
    const s = await register(h.app, 'legacy@example.com');
    // Simulate an account created by the previous version, which had no tokenVersion field.
    await db().collection('users').updateOne({ _id: oid(s.userId) }, { $unset: { tokenVersion: '' } });
    expect((await request(h.app).get('/api/conversations').set(s.auth)).status).toBe(200);
  });
});

describe('account deletion is all or nothing', () => {
  it('leaves the account and all its data intact if a step fails', async () => {
    const s = await register(h.app, 'atomic@example.com');
    const conv = await request(h.app).post('/api/conversations').set(s.auth).send({ title: 'Keep me', usePreviousKnowledge: false });
    const id = conv.body.data.id as string;
    await request(h.app).post(`/api/conversations/${id}/messages`).set(s.auth).send({ content: 'something worth keeping' });
    const messagesBefore = await db().collection('messages').countDocuments({ conversationId: oid(id) });
    expect(messagesBefore).toBe(2);

    // Make the very last step (deleting the user) fail after the conversation was already deleted.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { User } = require('../src/models/User');
    const spy = jest.spyOn(User, 'deleteOne').mockImplementationOnce(() => {
      throw new Error('simulated failure');
    });
    const res = await request(h.app).delete('/api/auth/account').set(s.auth).send({ password: 'password123' });
    spy.mockRestore();

    expect(res.status).toBe(500);
    // The transaction rolled back: nothing was deleted.
    expect(await db().collection('users').countDocuments({ _id: oid(s.userId) })).toBe(1);
    expect(await db().collection('conversations').countDocuments({ _id: oid(id) })).toBe(1);
    expect(await db().collection('messages').countDocuments({ conversationId: oid(id) })).toBe(messagesBefore);

    // Retrying succeeds and removes everything.
    expect((await request(h.app).delete('/api/auth/account').set(s.auth).send({ password: 'password123' })).status).toBe(200);
    expect(await db().collection('conversations').countDocuments({ _id: oid(id) })).toBe(0);
  });
});

describe('export', () => {
  it('exports many conversations with a fixed number of queries', async () => {
    const s = await register(h.app, 'export-many@example.com');
    for (let i = 0; i < 5; i++) {
      const conv = await request(h.app).post('/api/conversations').set(s.auth).send({ title: `C${i}`, usePreviousKnowledge: false });
      await request(h.app).post(`/api/conversations/${conv.body.data.id}/messages`).set(s.auth).send({ content: `question number ${i}` });
    }

    // Let background work started by those messages (embeddings, chat summaries) finish first.
    for (let i = 0; i < 100; i++) {
      if ((await db().collection('summaries').countDocuments({ userId: oid(s.userId) })) === 5) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    await new Promise((r) => setTimeout(r, 200));

    const reads: string[] = [];
    mongoose.set('debug', ((collection: string, method: string) => {
      if (method === 'find' || method === 'findOne') reads.push(`${collection}.${method}`);
    }) as never);
    const res = await request(h.app).get('/api/auth/export').set(s.auth);
    mongoose.set('debug', false);

    expect(res.status).toBe(200);
    expect(res.body.data.conversations).toHaveLength(5);
    expect(res.body.data.conversations.every((c: any) => c.messages.length === 2)).toBe(true);
    // The token check, then one read each for conversations, messages, sub-chats and sub-chat messages,
    // whatever the number of conversations (the old code made 1 + 2 per conversation + 1 per sub-chat).
    expect(reads.sort()).toEqual(
      ['conversations.find', 'messages.find', 'subchatmessages.find', 'subchats.find', 'users.findOne'].sort()
    );
  });
});

describe('admin cleanup dry run', () => {
  const admin = (s: { auth: Record<string, string> }) => ({ ...s.auth, 'x-admin-key': 'admin-test-key' });

  it('reports what would be deleted without deleting it', async () => {
    const s = await register(h.app, 'admin@example.com');
    const old = new Date('2020-01-01');
    await db().collection('summaries').insertMany([
      { userId: oid(s.userId), kind: 'subchat', conversationId: oid(), subchatId: oid(), title: 'orphan', content: 'x', createdAt: new Date(), updatedAt: new Date() },
      { userId: oid(s.userId), kind: 'conversation', conversationId: oid(), title: 'old orphan', content: 'x', createdAt: old, updatedAt: old },
    ]);
    const before = await db().collection('summaries').countDocuments();

    const dry = await request(h.app).post('/api/admin/memory/cleanup?olderThanDays=30&dryRun=true').set(admin(s));
    expect(dry.status).toBe(200);
    expect(dry.body.data.dryRun).toBe(true);
    expect(dry.body.data.deletedEntries).toBe(2);
    expect(await db().collection('summaries').countDocuments()).toBe(before);

    const real = await request(h.app).post('/api/admin/memory/cleanup?olderThanDays=30').set(admin(s));
    expect(real.body.data.dryRun).toBe(false);
    expect(real.body.data.deletedEntries).toBe(2);
    expect(await db().collection('summaries').countDocuments()).toBe(before - 2);
  });
});

describe('voice transcription responses', () => {
  it('uses the standard response and error envelopes', async () => {
    const s = await register(h.app, 'voice@example.com');
    const wav = Buffer.alloc(44 + 3200);
    wav.write('RIFF', 0); wav.writeUInt32LE(36 + 3200, 4); wav.write('WAVE', 8); wav.write('fmt ', 12);
    wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24);
    wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(3200, 40);
    for (let i = 0; i < 1600; i++) wav.writeInt16LE(Math.round(Math.sin(i / 5) * 8000), 44 + i * 2); // a loud tone, not silence

    const okRes = await request(h.app).post('/api/ai/transcribe').set(s.auth).attach('audio', wav, { filename: 'a.wav', contentType: 'audio/wav' });
    expect(okRes.status).toBe(200);
    expect(okRes.body.success).toBe(true);
    expect(okRes.body.data.text).toContain('transcript of');

    const missing = await request(h.app).post('/api/ai/transcribe').set(s.auth);
    expect(missing.body.error.code).toBe('AUDIO_REQUIRED');

    const badType = await request(h.app).post('/api/ai/transcribe').set(s.auth).attach('audio', Buffer.from('x'), { filename: 'x.txt', contentType: 'text/plain' });
    expect(badType.status).toBe(400);
    expect(badType.body.error.code).toBe('UNSUPPORTED_AUDIO');

    const original = llm.transcribeAudio;
    llm.transcribeAudio = async () => {
      throw new Error('Audio transcription failed: model down');
    };
    const failed = await request(h.app).post('/api/ai/transcribe').set(s.auth).attach('audio', wav, { filename: 'a.wav', contentType: 'audio/wav' });
    llm.transcribeAudio = original;
    expect(failed.status).toBe(502);
    expect(failed.body.error.code).toBe('TRANSCRIPTION_FAILED');
  });
});
