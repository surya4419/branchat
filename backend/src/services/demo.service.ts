import crypto from 'crypto';
import mongoose from 'mongoose';
import { User } from '../models/User';
import { Conversation } from '../models/Conversation';
import { Message } from '../models/Message';
import { Subchat } from '../models/Subchat';
import { SubchatMessage } from '../models/SubchatMessage';
import { Summary } from '../models/Summary';
import { DocumentModel } from '../models/Document';
import { DocumentChunkModel } from '../models/DocumentChunk';
import { config } from '../config/environment';
import { llmService, SummaryResult } from './llm.service';
import { memoryService } from './memory.service';
import { deleteConversationCascade } from './conversation.service';
import { formatSubchatContext } from '../controllers/merge.controller';
import { logger } from '../utils/logger';

/*
 * The shared demo account. Anyone can sign in to it with one click, so it is pre-filled with
 * sample chats that show every feature (a merged sub-chat, long-term memory, a chat that uses
 * previous knowledge) and is reset to that state on every server start.
 *
 * The sample data needs embeddings for search. They are cached in MongoDB (collection
 * demo_embedding_cache), so only the very first reset calls Gemini (one batch request);
 * later resets reuse the cache and make no Gemini calls at all.
 */

const CACHE_COLLECTION = 'demo_embedding_cache';
const HOUR = 60 * 60 * 1000;

interface SampleMemory extends SummaryResult {
  title: string;
}

// ------------------------------------------------------------------ sample data

const DATABASE_CHAT = {
  title: 'Choosing a database for the expense tracker',
  messages: [
    {
      role: 'user' as const,
      content: "I'm building a small expense tracker with React and Node. Should I use PostgreSQL or MongoDB?",
    },
    {
      role: 'assistant' as const,
      content:
        'Both work well for an expense tracker.\n\n- **PostgreSQL** fits if you want a strict schema, joins between users, categories and transactions, and SQL reports such as monthly totals per category.\n- **MongoDB** fits if each expense is a self-contained document and its shape may change (receipts, tags, split payments).\n\nSince you are on Node and want to move fast, **MongoDB Atlas** (free tier) is a good start. Store one document per expense with `userId`, `amount`, `category` and `date`, and add an index on { userId, date } so "my expenses, newest first" stays fast.',
    },
    { role: 'user' as const, content: "Let's go with MongoDB Atlas. Which indexes do I need?" },
    {
      role: 'assistant' as const,
      content:
        'Start with two compound indexes:\n\n```js\ndb.expenses.createIndex({ userId: 1, date: -1 })            // the main list\ndb.expenses.createIndex({ userId: 1, category: 1, date: -1 }) // filter by category\n```\n\nThe monthly report (sum per category for one user and month) can use the second index. Add more only when a slow query shows up in the Atlas profiler.',
    },
  ],
};

/** A sub-chat branched from the first answer above, then merged back with context. */
const INDEX_SUBCHAT = {
  selectedText: 'add an index on { userId, date }',
  messages: [
    { role: 'user' as const, content: 'Why does the order of fields in a compound index matter?' },
    {
      role: 'assistant' as const,
      content:
        'MongoDB can use a compound index only for queries that use a **prefix** of its fields. { userId: 1, date: -1 } serves "one user\'s expenses, newest first", but a query on `date` alone cannot use it.\n\nA good rule is **ESR**: put fields you match exactly (Equality) first, then the field you Sort by, then fields you filter by a Range. For "user X, newest first, amount over 50": `{ userId: 1, date: -1, amount: 1 }`.',
    },
  ],
  summary: {
    summary:
      'Compound index field order matters because MongoDB only uses an index for a prefix of its fields. The ESR rule orders fields as Equality, then Sort, then Range. { userId: 1, date: -1 } serves one user\'s expenses newest first; a query on date alone cannot use it.',
    actions: ['Design compound indexes with the ESR rule (equality, sort, range)'],
    artifacts: ['db.expenses.createIndex({ userId: 1, date: -1, amount: 1 })'],
    keywords: ['mongodb', 'compound index', 'esr rule', 'index order'],
  },
};

const DATABASE_MEMORY: SampleMemory = {
  title: DATABASE_CHAT.title,
  summary:
    'The user is building an expense tracker with React and Node and chose MongoDB Atlas over PostgreSQL to move fast, storing one document per expense (userId, amount, category, date). Indexes: { userId: 1, date: -1 } for the main list and { userId: 1, category: 1, date: -1 } for category filters and monthly reports. In a sub-chat they learned the ESR rule for ordering compound index fields.',
  actions: ['Chose MongoDB Atlas for the expense tracker', 'Create the two compound indexes on the expenses collection'],
  artifacts: ['db.expenses.createIndex({ userId: 1, date: -1 })', 'db.expenses.createIndex({ userId: 1, category: 1, date: -1 })'],
  keywords: ['expense tracker', 'mongodb atlas', 'postgresql', 'indexes', 'esr rule'],
};

const TRIP_CHAT = {
  title: 'Planning a 5-day trip to Kyoto',
  messages: [
    { role: 'user' as const, content: 'Plan a 5-day trip to Kyoto in April on a mid-range budget.' },
    {
      role: 'assistant' as const,
      content:
        'A 5-day plan for Kyoto in April (cherry blossom season, so book early):\n\n1. **Higashiyama**: Kiyomizu-dera, Sannenzaka, Gion in the evening.\n2. **Arashiyama**: bamboo grove, Tenryu-ji, a boat on the Hozu river.\n3. **Fushimi Inari** early in the morning, then Tofuku-ji.\n4. **Northern Kyoto**: Kinkaku-ji, Ryoan-ji, Nishiki Market.\n5. **Philosopher\'s Path** and Ginkaku-ji, then shopping.\n\nBudget: about 15,000 yen per person per day for a business hotel, food and transport. Buy an ICOCA card for buses and trains.',
    },
    { role: 'user' as const, content: 'Make day 3 a day trip to Nara instead.' },
    {
      role: 'assistant' as const,
      content:
        'Day 3 is now **Nara**: take the Kintetsu line from Kyoto (about 40 minutes), see Todai-ji and its giant Buddha, feed the deer in Nara Park and walk to Kasuga Taisha. Fushimi Inari moves to the early morning of day 5, before the Philosopher\'s Path.',
    },
  ],
};

const TRIP_MEMORY: SampleMemory = {
  title: TRIP_CHAT.title,
  summary:
    'The user is planning a 5-day mid-range trip to Kyoto in April (cherry blossom season), budget about 15,000 yen per person per day. Plan: day 1 Higashiyama and Gion, day 2 Arashiyama, day 3 a day trip to Nara (Todai-ji, Nara Park, Kasuga Taisha by the Kintetsu line), day 4 northern Kyoto and Nishiki Market, day 5 Fushimi Inari early then the Philosopher\'s Path.',
  actions: ['Day 3 changed to a day trip to Nara', 'Buy an ICOCA card', 'Book the hotel early'],
  artifacts: ['5-day Kyoto itinerary'],
  keywords: ['kyoto', 'japan trip', 'nara', 'itinerary', 'budget'],
};

const WELCOME = {
  title: 'Start here: ask about my earlier chats',
  content:
    'Welcome to the shared BranChat demo. This chat uses **previous knowledge**, so it can recall the other sample chats through long-term memory. Try:\n\n- "Which database did I choose for my expense tracker, and which indexes?"\n- "What is on day 3 of my Kyoto trip?"\n\nThen open **Choosing a database for the expense tracker** to see a sub-chat that was branched from an answer and merged back.\n\nThis account is shared by everyone trying the demo and is reset when the server restarts. Sign up to get your own private space.',
};

// ------------------------------------------------------------------ helpers

const memoryEmbeddingText = (m: SampleMemory) =>
  memoryService.embeddingText({ title: m.title, summary: m.summary, keywords: m.keywords, artifacts: m.artifacts });

/**
 * Insert a document with a chosen creation time (Mongoose's timestamps would otherwise set
 * "now"), after validating it against its schema.
 */
async function insertAt(model: mongoose.Model<any>, data: Record<string, unknown>, at: Date): Promise<mongoose.Types.ObjectId> {
  const doc = new model(data);
  await doc.validate();
  const raw = doc.toObject({ virtuals: false, transform: false, depopulate: true });
  raw.createdAt = at;
  raw.updatedAt = at;
  await model.collection.insertOne(raw);
  return doc._id;
}

const cacheKey = (text: string) =>
  crypto.createHash('sha256').update(`${config.gemini.embeddingModel}|${config.gemini.embeddingDimensions}|${text}`).digest('hex');

class DemoService {
  private resetting: Promise<string> | null = null;

  /**
   * Embeddings for the sample texts: from the cache where possible, otherwise from Gemini in one
   * batch request (then cached). Texts that cannot be embedded come back undefined and are
   * found by keywords only.
   */
  private async embeddings(texts: string[]): Promise<Map<string, number[]>> {
    const cache = mongoose.connection.collection<{ _id: string; embedding: number[] }>(CACHE_COLLECTION);
    const keys = texts.map(cacheKey);
    const found = await cache.find({ _id: { $in: keys } }).toArray();
    const byKey = new Map(found.map((d) => [d._id, d.embedding]));

    const missing = texts.filter((_, i) => !byKey.has(keys[i]));
    if (missing.length > 0) {
      const vectors = await llmService.createEmbeddings(missing).catch(() => [] as Array<number[] | undefined>);
      for (let i = 0; i < missing.length; i++) {
        const vector = vectors[i];
        if (!vector) continue;
        const key = cacheKey(missing[i]);
        byKey.set(key, vector);
        await cache.updateOne({ _id: key }, { $set: { embedding: vector } }, { upsert: true });
      }
      logger.info('Demo embeddings computed', { requested: missing.length, embedded: vectors.filter(Boolean).length });
    }
    return new Map(texts.map((t, i) => [t, byKey.get(keys[i])]).filter((e): e is [string, number[]] => !!e[1]));
  }

  /** The demo user, created if needed. Refuses to take over a real account with the demo email. */
  private async demoUser() {
    const email = config.demo.email.toLowerCase();
    let user = await User.findOne({ email });
    if (user && !user.isDemo) {
      throw new Error(`DEMO_EMAIL ${email} belongs to a real account; choose another DEMO_EMAIL`);
    }
    if (!user) {
      // A random password nobody knows: the demo is only entered through POST /api/auth/demo.
      const bcrypt = await import('bcryptjs');
      user = await User.create({
        email,
        name: 'Demo',
        password: await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10),
        isDemo: true,
        memoryOptIn: true,
      });
    }
    if (!user.memoryOptIn || user.name !== 'Demo') {
      user.memoryOptIn = true;
      user.name = 'Demo';
      await user.save();
    }
    return user;
  }

  /** Delete everything in the demo account and write the sample data again. Returns the user id. */
  reset(): Promise<string> {
    // Two resets at once (for example startup and a first visitor) would duplicate the samples.
    this.resetting ??= this.doReset().finally(() => {
      this.resetting = null;
    });
    return this.resetting;
  }

  private async doReset(): Promise<string> {
    const user = await this.demoUser();
    const userId = user._id;

    for (const c of await Conversation.find({ userId }, '_id').lean()) {
      await deleteConversationCascade(c._id.toString());
    }
    for (const model of [Subchat, DocumentModel, DocumentChunkModel, Summary] as mongoose.Model<any>[]) {
      await model.deleteMany({ userId });
    }

    const embeddable = [
      ...DATABASE_CHAT.messages.map((m) => m.content),
      ...TRIP_CHAT.messages.map((m) => m.content),
      memoryEmbeddingText(DATABASE_MEMORY),
      memoryEmbeddingText(TRIP_MEMORY),
      memoryEmbeddingText({ title: INDEX_SUBCHAT.selectedText, ...INDEX_SUBCHAT.summary }),
    ];
    const vectors = await this.embeddings(embeddable);
    const now = Date.now();
    const at = (hoursAgo: number, plusSeconds = 0) => new Date(now - hoursAgo * HOUR + plusSeconds * 1000);

    // Chat 1: the database decision, with a merged sub-chat.
    const dbChatId = await insertAt(
      Conversation,
      { userId, title: DATABASE_CHAT.title, usePreviousKnowledge: false, messageCount: 4, lastMessageAt: at(48, 40) },
      at(48)
    );
    const dbMessageIds: mongoose.Types.ObjectId[] = [];
    for (const [i, m] of DATABASE_CHAT.messages.entries()) {
      dbMessageIds.push(
        await insertAt(Message, { conversationId: dbChatId, role: m.role, content: m.content, embedding: vectors.get(m.content) }, at(48, i * 10))
      );
    }

    const subchatId = await insertAt(
      Subchat,
      {
        conversationId: dbChatId,
        userId,
        parentMessageId: dbMessageIds[1],
        contextMessage: INDEX_SUBCHAT.selectedText,
        title: INDEX_SUBCHAT.selectedText,
        status: 'resolved',
        contextSaved: true,
        includeInMemory: true,
        summary: INDEX_SUBCHAT.summary.summary,
        messageCount: INDEX_SUBCHAT.messages.length,
        resolvedAt: at(47, 30),
      },
      at(47)
    );
    for (const [i, m] of INDEX_SUBCHAT.messages.entries()) {
      await insertAt(SubchatMessage, { subchatId, role: m.role, content: m.content }, at(47, i * 10));
    }
    // The merged context the parent chat sees on every reply, exactly as a real merge writes it.
    await insertAt(
      Message,
      {
        conversationId: dbChatId,
        role: 'system',
        content: formatSubchatContext(INDEX_SUBCHAT.selectedText, INDEX_SUBCHAT.summary),
        metadata: { kind: 'subchat_summary', subchatId, parentMessageId: dbMessageIds[1], selectedText: INDEX_SUBCHAT.selectedText },
      },
      at(47, 30)
    );

    // Chat 2: the trip plan.
    const tripChatId = await insertAt(
      Conversation,
      { userId, title: TRIP_CHAT.title, usePreviousKnowledge: false, messageCount: 4, lastMessageAt: at(24, 40) },
      at(24)
    );
    for (const [i, m] of TRIP_CHAT.messages.entries()) {
      await insertAt(Message, { conversationId: tripChatId, role: m.role, content: m.content, embedding: vectors.get(m.content) }, at(24, i * 10));
    }

    // Long-term memory of both chats and of the merged sub-chat.
    const memory = (conversationId: mongoose.Types.ObjectId, kind: 'conversation' | 'subchat', m: SampleMemory, extra: Record<string, unknown>, when: Date) =>
      insertAt(
        Summary,
        {
          userId,
          kind,
          conversationId,
          title: m.title,
          content: m.summary,
          keywords: m.keywords,
          actions: m.actions,
          artifacts: m.artifacts,
          embedding: vectors.get(memoryEmbeddingText(m)),
          ...extra,
        },
        when
      );
    await memory(dbChatId, 'conversation', DATABASE_MEMORY, { sourceMessageCount: 4, summarizedUpTo: at(48, 30) }, at(47, 40));
    await memory(dbChatId, 'subchat', { title: INDEX_SUBCHAT.selectedText, ...INDEX_SUBCHAT.summary }, { subchatId }, at(47, 30));
    await memory(tripChatId, 'conversation', TRIP_MEMORY, { sourceMessageCount: 4, summarizedUpTo: at(24, 30) }, at(24, 40));

    // Chat 3: where visitors start. It uses previous knowledge, so it can recall chats 1 and 2.
    const welcomeId = await insertAt(
      Conversation,
      { userId, title: WELCOME.title, usePreviousKnowledge: true, messageCount: 1, lastMessageAt: at(0) },
      at(0)
    );
    await insertAt(Message, { conversationId: welcomeId, role: 'assistant', content: WELCOME.content }, at(0));

    logger.info('Demo account reset', { userId: userId.toString(), embedded: vectors.size, of: embeddable.length });
    return userId.toString();
  }

  /** The demo user's id, writing the sample data first if the account does not exist yet. */
  async getDemoUserId(): Promise<string> {
    if (this.resetting) return this.resetting;
    const user = await User.findOne({ email: config.demo.email.toLowerCase(), isDemo: true }).select('_id').lean();
    return user ? user._id.toString() : this.reset();
  }
}

export const demoService = new DemoService();
