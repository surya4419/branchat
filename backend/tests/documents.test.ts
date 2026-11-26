import request from 'supertest';
import mongoose from 'mongoose';
import { llm } from './fakeLlmSingleton';
import { startHarness, register, waitForDocument, Harness, Session } from './harness';
import { makePdf } from './pdf';
import { chunkPages, splitPageMarkers, pageLabel } from '../src/utils/chunking';

jest.mock('../src/services/llm.service', () => ({
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  llmService: require('./fakeLlmSingleton').llm,
}));

let h: Harness;
let alice: Session;
let bob: Session;
const db = () => mongoose.connection;
const oid = (id?: string) => new mongoose.Types.ObjectId(id);
const systemPromptOf = (call: { messages?: { role: string; content: string }[] }) =>
  call.messages?.find((m) => m.role === 'system')?.content ?? '';
const replyCall = () => [...llm.calls].reverse().find((c) => c.kind === 'chat' || c.kind === 'stream')!;

// Filler makes each page about 900 characters, like real pages, so pages end up in separate chunks.
const FILLER = ' Lorem ipsum dolor sit amet consectetur adipiscing elit sed eiusmod tempor.'.repeat(11);
const PAGE_FACTS = [
  'Chapter one introduces the company handbook and its purpose.',
  'Vacation policy: employees receive twenty five days of paid leave each year.',
  'Security policy: laptops must use full disk encryption at all times.',
  'The office dog is named Biscuit and loves carrots.',
];
const PAGES = PAGE_FACTS.map((fact) => fact + FILLER);

async function newChat(s: Session) {
  const res = await request(h.app).post('/api/conversations').set(s.auth).send({ title: 'Docs', usePreviousKnowledge: false });
  return res.body.data.id as string;
}

/** Upload a PDF and wait until background processing has finished. */
async function upload(s: Session, conversationId: string, pages: string[], filename = 'handbook.pdf') {
  const res = await request(h.app)
    .post('/api/documents/upload')
    .set(s.auth)
    .field('conversationId', conversationId)
    .attach('file', makePdf(pages), { filename, contentType: 'application/pdf' });
  expect(res.status).toBe(202);
  const document = await waitForDocument(h.app, s.auth, res.body.data.document.id);
  return { status: document.status === 'ready' ? 200 : 500, body: { data: { document } } };
}

async function send(s: Session, conversationId: string, content: string) {
  const res = await request(h.app).post(`/api/conversations/${conversationId}/messages`).set(s.auth).send({ content });
  expect(res.status).toBe(201);
  return res.body.data;
}

beforeAll(async () => {
  h = await startHarness(llm);
  alice = await register(h.app, 'alice@example.com');
  bob = await register(h.app, 'bob@example.com');
});

afterAll(async () => {
  await h.stop();
});

beforeEach(() => llm.reset());

describe('chunking', () => {
  const sentences = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => `${prefix} sentence ${i} has some words in it.`).join(' ');

  it('overlaps neighbouring chunks within a page and loses no text', () => {
    const text = sentences('Only page', 60);
    const chunks = chunkPages([{ page: 1, text }], 300, 100);
    expect(chunks.length).toBeGreaterThan(5);
    for (const c of chunks) {
      expect(c.content.length).toBeLessThanOrEqual(300 + 100);
      expect([c.pageStart, c.pageEnd]).toEqual([1, 1]);
    }
    for (let i = 1; i < chunks.length; i++) {
      const firstSentence = chunks[i].content.split(/(?<=\.)\s/)[0];
      expect(chunks[i - 1].content).toContain(firstSentence); // starts with the end of the previous chunk
    }
    for (const s of text.split(/(?<=\.)\s/)) expect(chunks.some((c) => c.content.includes(s))).toBe(true);
  });

  it('starts a new chunk at a page break once a chunk is half full, so citations are clean', () => {
    const pages = [1, 2, 3].map((p) => ({ page: p, text: sentences(`Page ${p}`, 18) })); // about 800 characters each
    const chunks = chunkPages(pages, 1000, 200);
    expect(chunks.map((c) => [c.pageStart, c.pageEnd])).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
    ]);
  });

  it('lets short pages share a chunk and records the page range', () => {
    const pages = [1, 2, 3].map((p) => ({ page: p, text: `Short page ${p}.` }));
    const chunks = chunkPages(pages, 1000, 200);
    expect(chunks).toHaveLength(1);
    expect([chunks[0].pageStart, chunks[0].pageEnd]).toEqual([1, 3]);
  });

  it('cuts a single over-long sentence and handles text without pages', () => {
    const chunks = chunkPages([{ text: 'x'.repeat(2500) }], 1000, 200);
    expect(chunks.map((c) => c.content.length)).toEqual([1000, 1000, 500]);
    expect(chunks[0].pageStart).toBeUndefined();
  });

  it('splits Gemini page markers back into pages and formats page labels', () => {
    const pages = splitPageMarkers('--- Page 1 ---\nfirst page\n\n--- Page 2 ---\nsecond page');
    expect(pages).toEqual([
      { page: 1, text: 'first page' },
      { page: 2, text: 'second page' },
    ]);
    expect(splitPageMarkers('no markers at all')).toEqual([{ text: 'no markers at all' }]);
    expect(pageLabel(3, 3)).toBe('page 3');
    expect(pageLabel(3, 4)).toBe('pages 3-4');
    expect(pageLabel(undefined, undefined)).toBe('');
  });
});

describe('uploading', () => {
  it('reads every page, stores page-numbered chunks with embeddings, and keeps the full text', async () => {
    const id = await newChat(alice);
    const res = await upload(alice, id, PAGES);
    expect(res.status).toBe(200);
    const doc = res.body.data.document;
    expect(doc.pageCount).toBe(4);
    expect(doc.embeddedChunks).toBe(doc.totalChunks);

    const stored = await db().collection('documents').findOne({ _id: oid(doc.id) });
    expect(stored!.chunks).toBeUndefined(); // chunks live in their own collection now
    for (const [i, line] of PAGE_FACTS.entries()) {
      expect(stored!.extractedText).toContain(`--- Page ${i + 1} ---`);
      expect(stored!.extractedText).toContain(line);
    }

    const chunks = await db().collection('documentchunks').find({ documentId: oid(doc.id) }).toArray();
    expect(chunks).toHaveLength(doc.totalChunks);
    expect(chunks.every((c) => Array.isArray(c.embedding) && c.embedding.length === 128)).toBe(true);
    expect(chunks.every((c) => c.pageStart >= 1 && c.pageEnd <= 4)).toBe(true);
    expect(String(chunks[0].userId)).toBe(alice.userId);
  });

  it('still stores the document when embedding fails, searchable by keywords', async () => {
    const id = await newChat(alice);
    const original = llm.createEmbeddings;
    llm.createEmbeddings = async (texts: string[]) => texts.map(() => undefined) as never;
    const res = await upload(alice, id, PAGES);
    llm.createEmbeddings = original;

    expect(res.status).toBe(200);
    expect(res.body.data.document.embeddedChunks).toBe(0);
    const search = await request(h.app)
      .post('/api/documents/search')
      .set(alice.auth)
      .send({ query: 'disk encryption laptops', conversationId: id });
    expect(search.body.data.results[0].content).toContain('full disk encryption');
    expect(search.body.data.results[0].pageStart).toBe(3);
  });
});

describe('answering from documents', () => {
  it('first message sees the whole document; later messages see the matching excerpt with its page', async () => {
    const id = await newChat(alice);
    await upload(alice, id, PAGES);

    await send(alice, id, 'Give me an overview of this handbook');
    const first = systemPromptOf(replyCall());
    for (const line of PAGE_FACTS) expect(first).toContain(line);

    await send(alice, id, 'How many days of paid vacation leave do employees get?');
    const later = systemPromptOf(replyCall());
    expect(later).toContain('twenty five days of paid leave');
    expect(later).toMatch(/handbook\.pdf, pages? 2/);
    expect(later).not.toContain('Biscuit'); // only the relevant excerpts, not the whole document
  });

  it('uses the newest document, not the oldest, for the first message', async () => {
    const id = await newChat(alice);
    await upload(alice, id, ['Old document about apples.'], 'old.pdf');
    await new Promise((r) => setTimeout(r, 20));
    await upload(alice, id, ['New document about oranges.'], 'new.pdf');

    await send(alice, id, 'What is in the file I just uploaded?');
    const prompt = systemPromptOf(replyCall());
    expect(prompt).toContain('"new.pdf"');
    expect(prompt).toContain('oranges');
    expect(prompt).not.toContain('apples');
  });

  it('reuses the question embedding for the document search (one embedding call)', async () => {
    const id = await newChat(alice);
    await upload(alice, id, PAGES);
    await send(alice, id, 'Overview please of the whole handbook');

    const question = 'What does the security policy say about laptops?';
    const spy = jest.spyOn(llm, 'createEmbedding');
    await send(alice, id, question);
    await new Promise((r) => setTimeout(r, 200));
    expect(spy.mock.calls.filter(([t]) => t === question)).toHaveLength(1);
    spy.mockRestore();
    expect(systemPromptOf(replyCall())).toContain('full disk encryption');
  });

  it('still searches documents uploaded before chunks had their own collection', async () => {
    const id = await newChat(alice);
    await db().collection('documents').insertOne({
      conversationId: oid(id),
      userId: oid(alice.userId),
      filename: 'legacy.pdf',
      fileType: '.pdf',
      extractedText: 'Legacy text. The parking garage closes at midnight on weekdays.',
      chunks: [
        { id: 'l0', chunkIndex: 0, content: 'Legacy text.' },
        { id: 'l1', chunkIndex: 1, content: 'The parking garage closes at midnight on weekdays.' },
      ],
      totalChunks: 2,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await send(alice, id, 'Hello, this is my first message here');
    await send(alice, id, 'When does the parking garage close?');
    expect(systemPromptOf(replyCall())).toContain('closes at midnight');
    // Its text length was filled in once, so later lists do not need the text.
    const stored = await db().collection('documents').findOne({ filename: 'legacy.pdf', conversationId: oid(id) });
    expect(stored!.textLength).toBe('Legacy text. The parking garage closes at midnight on weekdays.'.length);
  });
  it('loads the full text only for the messages that use it, never for later messages', async () => {
    const id = await newChat(alice);
    await upload(alice, id, PAGES);
    // Loaded here, not at the top: importing it early would read the config before the harness sets it.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { documentService } = require('../src/services/document.service');
    const spy = jest.spyOn(documentService, 'getDocumentText');
    await send(alice, id, 'Summarise this document for me please');
    expect(spy).toHaveBeenCalledTimes(1); // first message, short document: sent in full
    expect(systemPromptOf(replyCall())).toContain('Biscuit');
    await send(alice, id, 'What does the vacation policy say about paid leave?');
    await send(alice, id, 'Do laptops need full disk encryption?');
    expect(spy).toHaveBeenCalledTimes(1); // later messages: excerpts only, no full text loaded
    expect(systemPromptOf(replyCall())).toContain('full disk encryption');
    spy.mockRestore();
    const [listed] = await documentService.getConversationDocuments(id);
    expect(listed.extractedText).toBeUndefined();
    expect(listed.textLength).toBeGreaterThan(3000);
  });

  it("previous-knowledge chats can use documents from the user's other chats, never another user's", async () => {
    const id = await newChat(bob);
    await upload(bob, id, ['Bob secret: the vault code is kept in the blue binder.'], 'bob.pdf');

    const aliceChat = (
      await request(h.app).post('/api/conversations').set(alice.auth).send({ title: 'PK', usePreviousKnowledge: true })
    ).body.data.id;
    await send(alice, aliceChat, 'where is the vault code kept in the blue binder');
    expect(systemPromptOf(replyCall())).not.toContain('vault code');

    const bobPk = (await request(h.app).post('/api/conversations').set(bob.auth).send({ title: 'PK', usePreviousKnowledge: true })).body.data.id;
    await send(bob, bobPk, 'where is the vault code kept in the blue binder');
    expect(systemPromptOf(replyCall())).toContain('vault code is kept in the blue binder');
  });
});

describe('long documents', () => {
  // About 40 pages of 900 characters: over the 30,000-character full-text limit.
  const LONG = Array.from({ length: 40 }, (_, i) =>
    i === 27 ? `Appendix: the emergency contact number is 555 0199.${FILLER}` : `Section ${i + 1} general information.${FILLER}`
  );

  it('gets an overview at upload; the first message gets the overview and excerpts, not the full text', async () => {
    const id = await newChat(alice);
    const doc = (await upload(alice, id, LONG, 'manual.pdf')).body.data.document;
    expect(doc.status).toBe('ready');
    expect(doc.hasOverview).toBe(true);
    expect(doc.pageCount).toBe(40);

    await send(alice, id, 'What is the emergency contact number in the appendix?');
    const prompt = systemPromptOf(replyCall());
    expect(prompt).toContain('Overview of "manual.pdf" (40 pages)');
    expect(prompt).toContain('555 0199');
    expect(prompt).toMatch(/manual\.pdf, page 28/);
    expect(prompt).not.toContain('Section 3 general information'); // not the whole document
    expect(prompt.length).toBeLessThan(20_000);
  });

  it('short documents still go in full on the first message', async () => {
    const id = await newChat(alice);
    const doc = (await upload(alice, id, PAGES)).body.data.document;
    expect(doc.hasOverview).toBe(false);
  });
});

describe('scanned PDFs', () => {
  const blankPages = (n: number) => Array.from({ length: n }, () => '');

  it('are read with Gemini in ranges of 10 pages, keeping the original page numbers', async () => {
    const id = await newChat(alice);
    const doc = (await upload(alice, id, blankPages(25), 'scan.pdf')).body.data.document;
    expect(doc.status).toBe('ready');
    expect(doc.pageCount).toBe(25);
    expect(llm.calls.filter((c) => c.kind === 'extract').map((c) => c.text)).toEqual(['10', '10', '5']);

    const stored = await db().collection('documents').findOne({ _id: oid(doc.id) });
    expect(stored!.extractedText).toContain('--- Page 25 ---');
    expect(stored!.extractedText).toContain('--- Page 11 ---\nscanned text of local page 1 of 10');
  });

  it('re-read a range in halves when Gemini cuts its answer off, so no page is lost', async () => {
    llm.maxPagesPerExtraction = 3;
    const id = await newChat(alice);
    const doc = (await upload(alice, id, blankPages(10), 'scan.pdf')).body.data.document;
    llm.maxPagesPerExtraction = Infinity;

    expect(doc.status).toBe('ready');
    const stored = await db().collection('documents').findOne({ _id: oid(doc.id) });
    for (let p = 1; p <= 10; p++) expect(stored!.extractedText).toContain(`--- Page ${p} ---`);
    // 10 was cut off, then 5 and 5 were cut off, then 3/2 and 3/2 fit (pages 1-3, 4-5, 6-8, 9-10).
    expect(llm.calls.filter((c) => c.kind === 'extract').map((c) => c.text)).toEqual(['10', '5', '3', '2', '5', '3', '2']);
  });
});

describe('background processing', () => {
  it('returns at once; the model is told a file is still processing until it is ready', async () => {
    const id = await newChat(alice);
    const original = llm.createEmbeddings;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    llm.createEmbeddings = async (texts: string[]) => {
      await gate;
      return original(texts);
    };

    const res = await request(h.app)
      .post('/api/documents/upload')
      .set(alice.auth)
      .field('conversationId', id)
      .attach('file', makePdf(PAGES), { filename: 'slow.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(202);
    expect(res.body.data.document.status).toBe('processing');

    await send(alice, id, 'What does the slow document say?');
    expect(systemPromptOf(replyCall())).toContain('"slow.pdf" is still being processed');

    release();
    const ready = await waitForDocument(h.app, alice.auth, res.body.data.document.id);
    llm.createEmbeddings = original;
    expect(ready.status).toBe('ready');
    await send(alice, id, 'What does the vacation policy say about paid leave?');
    expect(systemPromptOf(replyCall())).toContain('twenty five days of paid leave');
  });

  it('marks a document failed with a readable reason', async () => {
    const id = await newChat(alice);
    const original = llm.extractTextFromFile;
    llm.extractTextFromFile = async () => ({ text: '', truncated: false });
    const doc = (await upload(alice, id, [''], 'empty.pdf')).body.data.document;
    llm.extractTextFromFile = original;

    expect(doc.status).toBe('failed');
    expect(doc.error).toBe('No text could be extracted from the file');
    const list = await request(h.app).get(`/api/documents/list?conversationId=${id}`).set(alice.auth);
    expect(list.body.data.documents[0].status).toBe('failed');
  });

  it('a document deleted while processing leaves nothing behind', async () => {
    const id = await newChat(alice);
    const original = llm.createEmbeddings;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    llm.createEmbeddings = async (texts: string[]) => {
      await gate;
      return original(texts);
    };
    const res = await request(h.app)
      .post('/api/documents/upload')
      .set(alice.auth)
      .field('conversationId', id)
      .attach('file', makePdf(PAGES), { filename: 'gone.pdf', contentType: 'application/pdf' });
    const docId = res.body.data.document.id;
    expect((await request(h.app).delete(`/api/documents/${docId}`).set(alice.auth)).status).toBe(200);
    release();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    await require('../src/services/document.service').documentService.whenIdle();
    llm.createEmbeddings = original;

    expect(await db().collection('documents').countDocuments({ _id: oid(docId) })).toBe(0);
    expect(await db().collection('documentchunks').countDocuments({ documentId: oid(docId) })).toBe(0);
  });

  it('resumes interrupted uploads whose file still exists and fails the rest after a restart', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { documentService } = require('../src/services/document.service');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const fsx = require('fs-extra');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const path = require('path');
    const id = await newChat(alice);
    const file = path.join(__dirname, '../uploads', `resume-${Date.now()}.pdf`);
    await fsx.writeFile(file, makePdf(PAGES));
    const base = { conversationId: oid(id), userId: oid(alice.userId), fileType: '.pdf', status: 'processing', createdAt: new Date(), updatedAt: new Date() };
    const resumable = await db().collection('documents').insertOne({ ...base, filename: 'resume.pdf', sourcePath: file });
    const lost = await db().collection('documents').insertOne({ ...base, filename: 'lost.pdf', sourcePath: '/no/such/file.pdf' });

    expect(await documentService.recoverInterrupted()).toEqual({ resumed: 1, failed: 1 });
    await documentService.whenIdle();
    expect((await waitForDocument(h.app, alice.auth, resumable.insertedId.toString())).status).toBe('ready');
    const failed = await waitForDocument(h.app, alice.auth, lost.insertedId.toString());
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatch(/interrupted/);
  });
});

describe('image OCR quality check', () => {

  it('keeps good Tesseract results and sends weak ones to Gemini', () => {
    // Loaded inside the test: loading app modules while tests are collected reads the config
    // before the harness has set it (for example the test rate limits).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { needsGeminiOcr } = require('../src/services/document.service');
    expect(needsGeminiOcr('The quick brown fox jumps over the lazy dog.', 91)).toBe(false);
    expect(needsGeminiOcr('', 95)).toBe(true); // nothing found
    expect(needsGeminiOcr('Some text here', 42)).toBe(true); // low confidence, e.g. another language
    expect(needsGeminiOcr('|| ~~ %% ## @@ !! 12 34', 88)).toBe(true); // mostly symbols
  });
});

describe('deleting removes the chunks too', () => {
  const chunkCount = (filter: Record<string, unknown>) => db().collection('documentchunks').countDocuments(filter);

  it('for a single document, a cleared chat and a deleted chat', async () => {
    const a = await newChat(alice);
    const docA = (await upload(alice, a, PAGES)).body.data.document.id;
    expect(await chunkCount({ documentId: oid(docA) })).toBeGreaterThan(0);
    expect((await request(h.app).delete(`/api/documents/${docA}`).set(bob.auth)).status).toBe(404);
    expect(await chunkCount({ documentId: oid(docA) })).toBeGreaterThan(0);
    expect((await request(h.app).delete(`/api/documents/${docA}`).set(alice.auth)).status).toBe(200);
    expect(await chunkCount({ documentId: oid(docA) })).toBe(0);

    const b = await newChat(alice);
    await upload(alice, b, PAGES);
    await request(h.app).post('/api/documents/clear').set(alice.auth).send({ conversationId: b });
    expect(await chunkCount({ conversationId: oid(b) })).toBe(0);
    expect(await db().collection('documents').countDocuments({ conversationId: oid(b) })).toBe(0);

    const c = await newChat(alice);
    await upload(alice, c, PAGES);
    await request(h.app).delete(`/api/conversations/${c}`).set(alice.auth);
    expect(await chunkCount({ conversationId: oid(c) })).toBe(0);
  });

  it('when the account is deleted', async () => {
    const carol = await register(h.app, 'carol-docs@example.com');
    const id = await newChat(carol);
    await upload(carol, id, PAGES);
    expect(await chunkCount({ userId: oid(carol.userId) })).toBeGreaterThan(0);
    await request(h.app).delete('/api/auth/account').set(carol.auth).send({ password: 'password123' });
    expect(await chunkCount({ userId: oid(carol.userId) })).toBe(0);
  });
});
