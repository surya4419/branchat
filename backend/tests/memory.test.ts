import request from 'supertest';
import mongoose from 'mongoose';
import { llm } from './fakeLlmSingleton';
import { fakeEmbedding } from './fakeLlm';
import { startHarness, register, guest, Harness, Session } from './harness';

jest.mock('../src/services/llm.service', () => ({
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  llmService: require('./fakeLlmSingleton').llm,
}));

let h: Harness;
let alice: Session;
let bob: Session;

const db = () => mongoose.connection;
const summaries = () => db().collection('summaries');
const systemPromptOf = (call: { messages?: { role: string; content: string }[] }) =>
  call.messages?.find((m) => m.role === 'system')?.content ?? '';
const lastCall = () => llm.calls[llm.calls.length - 1];
const oid = (id?: string) => new mongoose.Types.ObjectId(id);

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 5000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function createConversation(s: Session, usePreviousKnowledge: boolean, title = 'Chat') {
  const res = await request(h.app).post('/api/conversations').set(s.auth).send({ title, usePreviousKnowledge });
  expect(res.status).toBe(201);
  return res.body.data.id as string;
}

async function send(s: Session, conversationId: string, content: string) {
  const res = await request(h.app).post(`/api/conversations/${conversationId}/messages`).set(s.auth).send({ content });
  expect(res.status).toBe(201);
  return res.body.data;
}

const conversationMemory = (conversationId: string) =>
  summaries().findOne({ kind: 'conversation', conversationId: oid(conversationId) });

beforeAll(async () => {
  h = await startHarness(llm);
  alice = await register(h.app, 'alice@example.com');
  bob = await register(h.app, 'bob@example.com');
});

afterAll(async () => {
  await h.stop();
});

beforeEach(() => llm.reset());

describe('main chats are stored as memories', () => {
  it('remembers a chat after its very first question and answer', async () => {
    const id = await createConversation(alice, false, 'Kafka basics');
    await send(alice, id, 'What is a Kafka topic?');
    const memory = await waitFor(() => conversationMemory(id));

    expect(memory.kind).toBe('conversation');
    expect(memory.title).toBe('What is a Kafka topic?');
    expect(memory.content).toContain('Kafka topic');
    expect(memory.sourceMessageCount).toBe(2);
    expect(memory.actions.length).toBeGreaterThan(0);
    expect(memory.artifacts.length).toBeGreaterThan(0);
    expect(memory.embedding).toHaveLength(128);
    expect(String(memory.userId)).toBe(alice.userId);
  });

  it('skips pleasantries, then remembers the chat once something real is asked', async () => {
    const id = await createConversation(alice, false, 'Greeting');
    await send(alice, id, 'hi');
    await send(alice, id, 'thanks');
    await new Promise((r) => setTimeout(r, 300));
    expect(await conversationMemory(id)).toBeNull();
    expect(llm.calls.some((c) => c.kind === 'summary')).toBe(false);

    await send(alice, id, 'how do I configure nginx rate limiting?');
    const memory = await waitFor(() => conversationMemory(id));
    expect(memory.content).toContain('nginx rate limiting');
  });

  it('keeps a single rolling summary that is refreshed as the chat grows', async () => {
    const id = await createConversation(alice, false, 'Rolling');
    await send(alice, id, 'first question about sharding');
    const first = await waitFor(() => conversationMemory(id));
    expect(first.sourceMessageCount).toBe(2);
    expect(first.content).not.toContain('consensus');

    // Fewer than 6 new messages: the summary is left alone.
    for (const q of ['second about replication quorum', 'third about leader elections']) await send(alice, id, q);
    await new Promise((r) => setTimeout(r, 300));
    expect((await conversationMemory(id))!.sourceMessageCount).toBe(2);

    await send(alice, id, 'fourth about consensus protocols');
    const refreshed = await waitFor(async () => {
      const m = await conversationMemory(id);
      return m && m.sourceMessageCount >= 8 ? m : null;
    });
    expect(refreshed.content).toContain('consensus');
    expect(await summaries().countDocuments({ kind: 'conversation', conversationId: oid(id) })).toBe(1);
    // The update gets the earlier summary as input so nothing is forgotten.
    const update = llm.calls.filter((c) => c.kind === 'summary').pop()!;
    expect(update.text).toContain('Summary of the earlier part');
    expect(update.text).toContain('Discussed');
  });

  it('does not store memories for guests or users who turned memory off', async () => {
    const g = await guest(h.app);
    const gid = await createConversation(g, false);
    for (const q of ['one about caching', 'two about eviction']) await send(g, gid, q);

    const dave = await register(h.app, 'dave@example.com');
    await request(h.app).put('/api/auth/memory-settings').set(dave.auth).send({ memoryOptIn: false });
    const did = await createConversation(dave, false);
    for (const q of ['one about caching', 'two about eviction']) await send(dave, did, q);

    await new Promise((r) => setTimeout(r, 400));
    expect(await summaries().countDocuments({ conversationId: { $in: [oid(did)] } })).toBe(0);
    expect(llm.calls.some((c) => c.kind === 'summary')).toBe(false);
  });

  it('lets a later previous-knowledge chat recall an earlier chat through its memory, but not its own', async () => {
    const earlier = await createConversation(alice, false, 'Postgres tuning');
    await send(alice, earlier, 'How do I tune postgres shared buffers?');
    await send(alice, earlier, 'What about work mem for postgres sorting?');
    await waitFor(() => conversationMemory(earlier));

    const later = await createConversation(alice, true, 'PK chat');
    await send(alice, later, 'remind me about postgres shared buffers tuning');
    const prompt = systemPromptOf(lastCall());
    expect(prompt).toContain('LONG-TERM MEMORY');
    expect(prompt).toContain('[Chat: How do I tune postgres shared buffers?]');

    // A chat never sees its own memory (it already has the full history).
    for (const q of ['one about postgres', 'two about postgres']) await send(alice, later, q);
    await waitFor(() => conversationMemory(later));
    await send(alice, later, 'more about postgres shared buffers');
    expect(systemPromptOf(lastCall())).not.toContain(`Chat: remind me about postgres`);
  });

  it('shows conversation memories in the memory list and removes them with the conversation', async () => {
    const id = await createConversation(alice, false, 'Disposable');
    await send(alice, id, 'something memorable about otters');
    await send(alice, id, 'more about otters and rivers');
    const stored = await waitFor(() => conversationMemory(id));

    const list = await request(h.app).get('/api/memory/list').set(alice.auth);
    const entry = list.body.data.memories.find((m: any) => m.id === String(stored._id));
    expect(entry.kind).toBe('conversation');
    expect(entry.conversationId).toBe(id);

    const status = await request(h.app).get('/api/memory/status').set(alice.auth);
    expect(status.body.data.userStats.conversationMemories).toBeGreaterThan(0);

    const del = await request(h.app).delete(`/api/conversations/${id}`).set(alice.auth);
    expect(del.body.data.memories).toBe(1);
    expect(await conversationMemory(id)).toBeNull();
  });

  it('deleting a memory by id works for the owner only', async () => {
    const id = await createConversation(alice, false, 'Owned');
    await send(alice, id, 'about falcons in flight');
    await send(alice, id, 'more about falcons and diving');
    const stored = await waitFor(() => conversationMemory(id));

    expect((await request(h.app).delete(`/api/memory/${stored._id}`).set(bob.auth)).status).toBe(404);
    expect((await request(h.app).delete(`/api/memory/${stored._id}`).set(alice.auth)).status).toBe(200);
    expect(await conversationMemory(id)).toBeNull();
  });
});

describe("a chat's memory includes its merged sub-chats", () => {
  const summaryCalls = () => llm.calls.filter((c) => c.kind === 'summary');

  async function chatWithBranch(parentQuestion: string, branchTopic: string, branchQuestion: string) {
    const id = await createConversation(alice, false);
    const first = await send(alice, id, parentQuestion);
    await waitFor(() => conversationMemory(id));
    const sub = (
      await request(h.app)
        .post('/api/subchats')
        .set(alice.auth)
        .send({ conversationId: id, parentMessageId: first.assistantMessage.id, contextMessage: branchTopic })
    ).body.data.id as string;
    await request(h.app).post(`/api/subchats/${sub}/messages`).set(alice.auth).send({ content: branchQuestion });
    return { id, sub };
  }

  it('refreshes the parent chat memory as soon as a sub-chat is merged with context', async () => {
    const { id, sub } = await chatWithBranch('Teach me TLS basics please', 'certificate pinning', 'how does certificate pinning work');
    const before = await conversationMemory(id);
    expect(before!.content).not.toContain('certificate pinning');

    llm.reset();
    await request(h.app).post(`/api/subchats/${sub}/merge`).set(alice.auth).send({ saveContext: true });

    // No new chat message was needed: the merge itself triggered the refresh.
    const refreshed = await waitFor(async () => {
      const m = await conversationMemory(id);
      return m && m.content.includes('certificate pinning') ? m : null;
    });
    expect(refreshed.content).toContain('branches: certificate pinning');
    const input = summaryCalls().pop()!.text!;
    expect(input).toContain('Sub-chats the user branched off into and merged back into this chat');
    expect(input).toContain('Summary of the earlier part');
    // Still one memory for the chat, and a separate one for the sub-chat.
    expect(await summaries().countDocuments({ kind: 'conversation', conversationId: oid(id) })).toBe(1);
    expect(await summaries().countDocuments({ kind: 'subchat', subchatId: oid(sub) })).toBe(1);
  });

  it('rebuilds the parent chat memory without the branch when its context is removed', async () => {
    const { id, sub } = await chatWithBranch('Explain docker networking please', 'bridge networks', 'what is a bridge network exactly');
    await request(h.app).post(`/api/subchats/${sub}/merge`).set(alice.auth).send({ saveContext: true });
    await waitFor(async () => ((await conversationMemory(id))?.content.includes('bridge networks') ? true : null));

    llm.reset();
    await request(h.app).post(`/api/subchats/${sub}/reopen`).set(alice.auth);
    await request(h.app).post(`/api/subchats/${sub}/merge`).set(alice.auth).send({ saveContext: false });

    const rebuilt = await waitFor(async () => {
      const m = await conversationMemory(id);
      return m && !m.content.includes('bridge networks') ? m : null;
    });
    expect(rebuilt.content).toContain('docker networking');
    // A rebuild starts from the messages, not from the old summary that mentioned the branch.
    const input = summaryCalls().pop()!.text!;
    expect(input).not.toContain('Summary of the earlier part');
    expect(input).not.toContain('bridge networks');
  });

  it('rebuilds the parent chat memory when a merged sub-chat is discarded', async () => {
    const { id, sub } = await chatWithBranch('Explain graphql schemas please', 'schema stitching', 'how does schema stitching work');
    await request(h.app).post(`/api/subchats/${sub}/merge`).set(alice.auth).send({ saveContext: true });
    await waitFor(async () => ((await conversationMemory(id))?.content.includes('schema stitching') ? true : null));

    await request(h.app).post(`/api/subchats/${sub}/reopen`).set(alice.auth);
    expect((await request(h.app).delete(`/api/subchats/${sub}`).set(alice.auth)).status).toBe(200);

    await waitFor(async () => {
      const m = await conversationMemory(id);
      return m && !m.content.includes('schema stitching') ? m : null;
    });
  });

  it('merging without context never adds anything to the parent chat memory', async () => {
    const { id, sub } = await chatWithBranch('Explain redis eviction please', 'lru policy', 'how does the lru policy pick keys');
    llm.reset();
    await request(h.app).post(`/api/subchats/${sub}/merge`).set(alice.auth).send({ saveContext: false });
    await new Promise((r) => setTimeout(r, 300));
    // Nothing had been merged before, so there is nothing to remove and no summary call at all.
    expect(summaryCalls()).toHaveLength(0);
    expect((await conversationMemory(id))!.content).not.toContain('lru policy');
  });

  it('queues a merge that arrives while the chat is being summarised, instead of losing it', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { memoryService } = require('../src/services/memory.service');
    const id = await createConversation(alice, false);
    await send(alice, id, 'Explain consistent hashing please');
    await waitFor(() => conversationMemory(id));

    const original = llm.summarizeText;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    llm.summarizeText = async (text: string) => {
      await gate;
      return original(text);
    };
    llm.reset();
    const scope = { userId: alice.userId!, isGuest: false, memoryOptIn: true };
    const first = memoryService.summarizeConversationIfNeeded(id, scope, 'subchat-merged');
    await new Promise((r) => setTimeout(r, 50));
    expect(await memoryService.summarizeConversationIfNeeded(id, scope, 'subchat-removed')).toBe('skipped'); // busy: queued
    release();
    await first;
    await waitFor(async () => (summaryCalls().length === 2 ? true : null));
    llm.summarizeText = original;
    // The queued run was the stronger one (a rebuild), so it did not start from the old summary.
    expect(summaryCalls()[1].text).not.toContain('Summary of the earlier part');
  });

  it('labels a retrieved sub-chat memory with its parent chat, and lists the parent in the memory API', async () => {
    const { sub } = await chatWithBranch('Help me plan a home network', 'vlan tagging', 'how does vlan tagging separate traffic');
    await request(h.app).post(`/api/subchats/${sub}/merge`).set(alice.auth).send({ saveContext: true });

    const pk = await createConversation(alice, true, 'PK labels');
    await send(alice, pk, 'remind me how vlan tagging separates traffic');
    const replyCall = [...llm.calls].reverse().find((c) => c.kind === 'chat' || c.kind === 'stream')!;
    expect(systemPromptOf(replyCall)).toContain('[Sub-chat of "Help me plan a home network": vlan tagging]');

    const list = await request(h.app).get('/api/memory/list?limit=50').set(alice.auth);
    const entry = list.body.data.memories.find((m: any) => m.kind === 'subchat' && m.title === 'vlan tagging');
    expect(entry.conversationTitle).toBe('Help me plan a home network');
  });
});

describe('each question is embedded only once', () => {
  async function embeddingsOf(text: string, run: () => Promise<unknown>) {
    const spy = jest.spyOn(llm, 'createEmbedding');
    await run();
    await new Promise((r) => setTimeout(r, 300)); // let background storage finish
    const calls = spy.mock.calls.filter(([arg]) => arg === text).length;
    spy.mockRestore();
    return calls;
  }

  it('in a previous-knowledge chat: one call serves storage, memory search and past-message search', async () => {
    // Give the user some history so both searches really run.
    const earlier = await createConversation(alice, false, 'History');
    await send(alice, earlier, 'tell me about kubernetes pods scheduling');
    await waitFor(() => conversationMemory(earlier));

    const id = await createConversation(alice, true, 'PK once');
    const question = 'remind me how kubernetes schedules pods';
    expect(await embeddingsOf(question, () => send(alice, id, question))).toBe(1);

    // The newest call may be the background chat summary, so look at the reply's call.
    const replyCall = [...llm.calls].reverse().find((c) => c.kind === 'chat' || c.kind === 'stream')!;
    const prompt = systemPromptOf(replyCall);
    expect(prompt).toContain('LONG-TERM MEMORY');
    expect(prompt).toContain('RELEVANT EARLIER MESSAGES');

    // ...and that single embedding is what got stored on the message.
    const stored = await db().collection('messages').findOne({ conversationId: oid(id), role: 'user' });
    expect(stored!.embedding).toEqual(fakeEmbedding(question));
  });

  it('in a fresh chat: one call, used only for storage', async () => {
    const id = await createConversation(alice, false, 'Fresh once');
    const question = 'what is a fresh question about rust lifetimes';
    expect(await embeddingsOf(question, () => send(alice, id, question))).toBe(1);
  });

  it('in a sub-chat of a previous-knowledge chat: one call for both searches', async () => {
    const id = await createConversation(alice, true, 'PK sub');
    const first = await send(alice, id, 'start of a previous knowledge chat about clusters');
    const sub = (
      await request(h.app)
        .post('/api/subchats')
        .set(alice.auth)
        .send({ conversationId: id, parentMessageId: first.assistantMessage.id, contextMessage: 'clusters' })
    ).body.data.id;
    const question = 'how do kubernetes pods get scheduled in clusters';
    const calls = await embeddingsOf(question, () =>
      request(h.app).post(`/api/subchats/${sub}/messages`).set(alice.auth).send({ content: question })
    );
    expect(calls).toBe(1);
  });
});

describe('memory search has no recency cap and combines meaning with keywords', () => {
  const insertMemory = (over: Record<string, unknown>) => ({
    userId: oid(alice.userId),
    kind: 'subchat',
    conversationId: oid(),
    subchatId: oid(),
    title: 'filler',
    content: 'filler',
    keywords: [] as string[],
    actions: [] as string[],
    artifacts: [] as string[],
    sourceMessageCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  });

  it('finds the oldest of hundreds of memories', async () => {
    const needleText = 'sourdough hydration levels autolyse technique';
    const old = new Date('2020-01-01');
    const docs = [
      insertMemory({ title: 'bread', content: needleText, keywords: ['sourdough'], embedding: fakeEmbedding(needleText), createdAt: old, updatedAt: old }),
    ];
    for (let i = 0; i < 600; i++) {
      const text = `unrelated filler topic ${i} about gardening and weather`;
      docs.push(insertMemory({ title: `filler ${i}`, content: text, embedding: fakeEmbedding(text), createdAt: new Date(2024, 0, 1 + (i % 28)) }));
    }
    await summaries().insertMany(docs);

    const res = await request(h.app)
      .post('/api/memory/retrieve')
      .set(alice.auth)
      .send({ query: 'sourdough hydration autolyse', topK: 3 });
    expect(res.status).toBe(200);
    expect(res.body.data.memories[0].title).toBe('bread');
  });

  it('finds a memory that has no embedding through its keywords', async () => {
    await summaries().insertOne(
      insertMemory({ title: 'axolotl notes', content: 'axolotl regeneration limb research summary', keywords: ['axolotl', 'regeneration'] })
    );
    const res = await request(h.app)
      .post('/api/memory/retrieve')
      .set(alice.auth)
      .send({ query: 'axolotl regeneration' });
    expect(res.body.data.memories.map((m: any) => m.title)).toContain('axolotl notes');
  });

  it('finds old messages from past chats when a chat uses previous knowledge', async () => {
    const oldConversation = oid();
    await db().collection('conversations').insertOne({
      _id: oldConversation,
      userId: oid(alice.userId),
      title: 'Archive',
      usePreviousKnowledge: false,
      messageCount: 801,
      lastMessageAt: new Date('2020-01-02'),
      createdAt: new Date('2020-01-01'),
      updatedAt: new Date('2020-01-02'),
    });
    const target = 'the vintage typewriter ribbon replacement procedure uses cotton thread';
    const rows = [
      { conversationId: oldConversation, role: 'assistant', content: target, embedding: fakeEmbedding(target), createdAt: new Date('2020-01-01T00:00:00Z'), updatedAt: new Date() },
    ];
    for (let i = 0; i < 800; i++) {
      const content = `generic discussion message number ${i} covering assorted subjects`;
      rows.push({ conversationId: oldConversation, role: 'user', content, embedding: fakeEmbedding(content), createdAt: new Date(Date.UTC(2020, 0, 2, 0, 0, i)), updatedAt: new Date() });
    }
    await db().collection('messages').insertMany(rows);

    const id = await createConversation(alice, true, 'PK');
    await send(alice, id, 'how do I replace a typewriter ribbon?');
    const prompt = systemPromptOf(lastCall());
    expect(prompt).toContain('RELEVANT EARLIER MESSAGES');
    expect(prompt).toContain('cotton thread');
  });

  it('finds a past message that has no embedding through its keywords', async () => {
    const conversation = oid();
    await db().collection('conversations').insertOne({
      _id: conversation,
      userId: oid(alice.userId),
      title: 'Unembedded',
      usePreviousKnowledge: false,
      messageCount: 1,
      lastMessageAt: new Date('2020-02-01'),
      createdAt: new Date('2020-02-01'),
      updatedAt: new Date('2020-02-01'),
    });
    await db().collection('messages').insertOne({
      conversationId: conversation,
      role: 'assistant',
      content: 'The marmoset enclosure humidity should stay near seventy percent',
      createdAt: new Date('2020-02-01'),
      updatedAt: new Date('2020-02-01'),
    });

    const id = await createConversation(alice, true, 'PK 2');
    await send(alice, id, 'what humidity does the marmoset enclosure need?');
    expect(systemPromptOf(lastCall())).toContain('marmoset enclosure humidity');
  });

  it("never returns another user's memories", async () => {
    const res = await request(h.app).post('/api/memory/retrieve').set(bob.auth).send({ query: 'sourdough hydration autolyse' });
    expect(res.body.data.memories).toEqual([]);
  });
});
