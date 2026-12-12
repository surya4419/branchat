# BranChat: Technical Interview Guide

Everything in this file was checked against the code in this repository. Numbers marked **(measured)** come from tests or runs. Everything else is a configured value or a design choice, not a benchmark.

---

## 1. The 30-second pitch

> In normal AI chats, side questions clutter the main conversation, and every new chat starts from zero. I built **BranChat**, "Git for AI conversations". You select any part of an AI reply and branch it into a **sub-chat**. When you're done, you **merge** it back, with or without its context, and an LLM summary of the branch becomes part of the parent chat. Chats and merged branches are also saved as **long-term memory**, so a new chat can recall earlier ones. You can also upload documents and ask questions about them. Search everywhere uses **hybrid retrieval**: embeddings plus keywords, fused with Reciprocal Rank Fusion. It's a full-stack TypeScript app: React, Node/Express, MongoDB Atlas and the Gemini API.

**Git analogy:** branch = sub-chat, merge with context = merge, merge without context = close the branch without merging, reopen = check the branch out again, discard = delete the branch.

---

## 2. Key numbers

| Area | Number | Where |
|---|---|---|
| Code size | ~7,960 lines backend TS, ~4,450 lines frontend TS/TSX | `backend/src`, `frontend/src` |
| Automated tests | **146 (measured)**: 127 backend in 7 files, 19 frontend in 3 files | `backend/tests`, `frontend/src` |
| Live end-to-end check | 20/20 steps passed on real MongoDB Atlas + Gemini **(measured, once)** | earlier manual run |
| Embedding calls per message | **3 → 1 (67% fewer)**, by sharing one query embedding | `context.service.ts` `embedOnce` |
| Embedding calls per document | 1 per 100 chunks (up to **100×** fewer than one per chunk) | `llm.service.ts` `EMBED_BATCH_SIZE` |
| Embedding size | **768 dimensions** (`gemini-embedding-001`) | `EMBEDDING_DIMENSIONS` |
| RRF constant | **k = 60** | `utils/ranking.ts` |
| Chunk size / overlap | **1,000 / 200 characters** | `document.service.ts` |
| Chat history in prompt | last **40** messages (30 in a sub-chat); newest **10** in full, older cut to **4,000** chars | `context.service.ts` `LIMITS` |
| Memory summary trigger | first after **2** messages, then every **6** new messages | `memory.service.ts` |
| Full document text on first message | if ≤ **30,000** chars, otherwise overview + top **8** chunks | `LIMITS.fullTextMaxChars` |
| Scanned PDF batch | **10 pages** per Gemini request, halved if cut off | `SCANNED_PAGES_PER_REQUEST` |
| OCR fallback | Tesseract confidence < **60** → Gemini | `OCR_MIN_CONFIDENCE` |
| Background jobs | **2** documents processed in parallel | `MAX_PARALLEL_JOBS` |
| Upload limit | **10 MB**, 1 file, PDF/JPG/PNG/GIF/BMP | `document.routes.ts` |
| Password hashing | bcrypt, **12** rounds | `auth.service.ts` |
| Token lifetime | JWT **7 days**; guest tokens **168 h** | `JWT_EXPIRES_IN`, `GUEST_DATA_TTL_HOURS` |
| Gemini retries | **3** attempts, 2 s then 4 s backoff, give up if asked to wait > **20 s** | `withRetry` |
| Guest/demo limits | **20** AI requests/h, **3** uploads/h, **10** new sessions/h per IP | `rateLimiter.ts` |

---

## 3. Tech stack

| Layer | Technology | Why |
|---|---|---|
| Frontend | React 18, TypeScript, Vite, Tailwind CSS, lucide-react, react-dropzone | Fast dev loop, typed API client |
| Backend | Node.js, Express 4, TypeScript | One language across the stack |
| Database | MongoDB Atlas via Mongoose 8 | Flexible documents (messages, summaries, chunks); transactions on Atlas replica sets |
| LLM | Gemini API through `@google/genai` | Chat, streaming, summaries, embeddings, transcription and OCR from one provider |
| Documents | pdf-parse v2 (Mozilla pdf.js), pdf-lib, tesseract.js | Text layer, PDF splitting, image OCR |
| Security | helmet, cors, express-rate-limit, express-validator, Joi, bcryptjs, jsonwebtoken | Headers, origin control, limits, input validation, passwords, sessions |
| Logging | winston | Structured JSON logs |
| Testing | Jest + supertest + mongodb-memory-server (replica set); Vitest + Testing Library | Real MongoDB with transactions in tests; a fake LLM, so no Gemini calls |

**Models used (configurable in `.env`):**

| Purpose | Model |
|---|---|
| Chat replies, scanned-file extraction | `GEMINI_MODEL` |
| Summaries, document overviews | `GEMINI_SUMMARY_MODEL` (a lighter model with its own quota) |
| Embeddings | `gemini-embedding-001`, 768 dimensions |
| Voice | `GEMINI_TRANSCRIBE_MODEL` (smart mode, `en-US`, `store: false`), falls back to the chat model |

---

## 4. Architecture

```
React SPA (Vite)
  │  fetch + JWT (Authorization: Bearer)       SSE stream for replies
  ▼
Express API ── helmet → CORS → global rate limit → JSON parser → logging
  │
  ├─ routes/        URL + validation (express-validator) + per-route limits + multer
  ├─ controllers/   HTTP: ownership checks, status codes, standard envelope
  ├─ services/      business logic
  │    context   builds the system prompt for every reply
  │    memory    long-term memory: write, search, delete
  │    document  upload queue, reading, chunking, embedding, search
  │    llm       the only file that talks to Gemini (retry, errors, formats)
  │    auth / guest / demo / conversation / metrics
  ├─ utils/         ranking (HybridRanker), chunking, text, sse, transaction, scope, ids, http, audio, logger
  └─ models/        Mongoose schemas
        │
        ├─ MongoDB Atlas   users, conversations, messages, subchats, subchatmessages,
        │                  summaries, documents, documentchunks, demo_embedding_cache
        └─ Gemini API      chat, stream, summaries, embeddings, transcription, OCR
```

**Design rules:**
- **Layering:** routes → controllers → services → models.
- **One LLM gateway:** everything goes through the `LLMProvider` interface in `llm.service.ts`. That's how tests swap in a fake model, and how another provider could be added.
- **One response shape:** `{ success, data, timestamp }` or `{ success: false, error: { code, message, timestamp } }` (`utils/http.ts`).
- **Ownership on every query:** every read and write filters by `userId` (`findOwnedConversation`, `findOwnedSubchat`). Someone else's ID and a wrong ID both return 404, so the API doesn't reveal which IDs exist.

---

## 5. Data model (MongoDB collections)

| Collection | Key fields | Indexes |
|---|---|---|
| `users` | email, bcrypt password (hidden by default), name, `memoryOptIn`, `tokenVersion`, `isDemo` | `isGuest`, `createdAt`, `lastActiveAt`, unique sparse `email` |
| `conversations` | `userId` (ObjectId, or a guest string), title, `usePreviousKnowledge`, `messageCount`, `lastMessageAt` | `{userId, createdAt}`, `{userId, lastMessageAt}`, `{userId, updatedAt}` |
| `messages` | `conversationId`, role (user/assistant/system), content, `embedding` (768 floats), `metadata` (`kind: 'subchat_summary'`, `subchatId`, `memoryUsed`…) | `{conversationId, createdAt}`, `{conversationId, role}`, `metadata.subchatId` |
| `subchats` | `conversationId`, `userId`, `parentMessageId`, `contextMessage` (selected text), status (active/resolved/cancelled), `summary`, `contextSaved` | `{conversationId, status}`, `{userId, status}` |
| `subchatmessages` | `subchatId`, role, content | `{subchatId, createdAt}` |
| `summaries` (memory) | `userId`, kind (`conversation` / `subchat`), `conversationId`, `subchatId`, title, content (≤ 5,000), keywords, actions, artifacts (≤ 15 each), `embedding`, `sourceMessageCount`, `summarizedUpTo` | `{userId, createdAt}`; **unique** per sub-chat and per conversation (partial indexes) |
| `documents` | status (processing/ready/failed), error, `extractedText`, `textLength`, `overview`, `pageCount`, `totalChunks`, `embeddedChunks`, `sourcePath` (hidden) | `{conversationId, createdAt}`, `{userId, conversationId}` |
| `documentchunks` | `documentId`, `conversationId`, `userId`, filename, `chunkIndex`, content, `pageStart`/`pageEnd`, `embedding` | `{documentId, chunkIndex}`, `conversationId`, `userId` |

**Why chunks have their own collection:** a MongoDB document is capped at **16 MB**. A long PDF's chunks with 768-float embeddings could pass that limit, and a separate collection also lets search stream chunks with a cursor.

**Mixed `userId`:** guests have string IDs like `guest_<ms>_<random>`, and registered users have ObjectIds. `toUserQueryId()` converts each to the right type for queries.

---

## 6. Workflow: sending a message (the core path)

`POST /api/conversations/:id/messages` → `conversations.controller.ts` `addMessage`

1. **Middleware:** authenticate the JWT, apply the LLM rate limit (30/min) and the guest/demo limit, and validate the content (1–50,000 chars).
2. **Ownership:** `findOwnedConversation(id, userId)`, or 404.
3. **Save** the user message. Its real ID replaces the browser's temporary ID.
4. **`embedOnce(content)`** starts one embedding call and returns a promise (see §9). `storeEmbedding` saves the vector on the message when it arrives, without blocking the request.
5. On the first message, the chat is **auto-titled** from its first 50 characters.
6. **SSE opens:** the server sends `user_message`.
7. **`contextService.buildChatPrompt`** builds the system prompt (§7).
8. **`getHistory`**: the last 40 user/assistant messages, run through `capHistory`.
9. **`llmService.chatCompletionStream`** streams the reply; each piece is sent as a `token` event. If the browser disconnects (`sse.closed`), generation stops.
10. **Save** the assistant message with metadata: processing time, estimated tokens, `memoryUsed`, `memoryCount`. `storeEmbedding` saves its embedding.
11. Send `assistant_message` (or `error`) and close the stream.
12. **Background:** `memoryService.summarizeConversationIfNeeded` (§10).

**Frontend (optimistic UI):** the browser shows the message right away under a temporary ID (`tmp-user-…`, `tmp-assistant-…`). It appends tokens to the temporary assistant bubble, then swaps both for the saved messages from the server. Streaming uses `fetch` plus `ReadableStream` instead of `EventSource`, because `EventSource` can't send an `Authorization` header. An `AbortController` lets the user stop a reply.

**SSE details** (`utils/sse.ts`):
- Events: `user_message`, `token`, `assistant_message`, `error`.
- Headers: `text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no` (stops nginx buffering).

---

## 7. Prompt building (context engineering)

`context.service.ts` `buildChatPrompt` joins these sections in this order:

1. **Base prompt:** "You are BranChat…", with Markdown formatting.
2. **SUB-CHAT CONTEXT:** every merged sub-chat summary of this chat (hidden system messages). They are always included, with no search.
3. **PREVIOUS KNOWLEDGE**, only if the chat has "use previous knowledge" on:
   - **Long-term memory:** top 5 memories from other chats, by hybrid search, with decisions and artifacts. Sub-chat memories are labelled `[Sub-chat of "Parent title": topic]`.
   - **Relevant earlier messages:** top 6 messages from your 200 most recent other chats, by hybrid search with a 0.55 threshold, each cut to 600 chars.
   - **Recent conversations:** the last 2 messages of your 3 latest other chats, 240 chars each, with no search, for questions like "what did we talk about last time?".
   - If the option is off: "This is a fresh chat. Answer using only this conversation."
4. **DOCUMENT CONTEXT** (§11).

Then come the chat messages: history (40, capped) and the new question.

**`capHistory` rule:** keep the newest 10 messages in full and cut older ones to 4,000 chars with a "shortened" note. The stored messages stay complete; only the prompt copy is cut.

**Sub-chat prompt** (`buildSubchatPrompt`):
1. Base prompt plus "You are in a focused SUB-CHAT, go deeper".
2. The parent message (≤ 6,000 chars).
3. The selected text (≤ 4,000).
4. The last 8 main-chat messages (≤ 800 chars each).
5. Merged context, previous knowledge if on, and documents as top chunks.

History is the last 30 sub-chat messages.

---

## 8. Hybrid retrieval (the core algorithm)

`utils/ranking.ts` `HybridRanker`. Used for memories, past messages and document chunks.

### 8.1 Semantic score: cosine similarity
```
cos(q, d) = (q · d) / (‖q‖ · ‖d‖) = Σ qᵢdᵢ / (√Σqᵢ² · √Σdᵢ²)
```
- `q` is the question's 768-dim embedding; `d` is the candidate's stored embedding.
- A candidate counts as a semantic match only if `cos ≥ threshold`: 0.55 for chunks and messages, 0.6 for memories (`MEMORY_SIMILARITY_THRESHOLD`).

### 8.2 Keyword score (BM25-style term saturation)
1. **Tokenize** (`utils/text.ts`): lowercase, strip punctuation (Unicode-aware), drop words of ≤ 2 letters and about 55 stop words.
2. For each distinct query term `t` with count `c` in the candidate text:
```
termScore(t) = c / (c + 1.2)           // 1 → 0.45, 2 → 0.63, 3 → 0.71, 10 → 0.89 (never reaches 1)
keyword = min(1, Σ termScore / |query terms|)
```
3. **Gate:** at least **2 distinct** query terms must match (or the single term of a one-word query).
- **Why saturate:** repeating one word can't beat covering several different words.
- **Why divide by the number of query terms:** the score measures how much of the question the candidate covers (0 to 1), and long and short questions share one scale.
- **Text matched:**
  - chunk: filename + content;
  - message: content;
  - memory: title + summary + keywords + artifacts.
- **Differences from real BM25:** no IDF (rare words don't weigh more) and no length normalisation.

### 8.3 Reciprocal Rank Fusion
```
RRF(d) = Σ over lists L containing d of 1 / (k + rank_L(d)),   k = 60, rank starts at 1
```
- Two ranked lists are built: by semantic score and by keyword score. **The same entry object** goes into both, so a candidate's two ranks are linked automatically (a `Map` keyed by the entry).
- Results are sorted by fused score, ties broken by semantic score, and the top k are returned.
- **Example:**

  | Candidate | Semantic rank | Keyword rank | RRF score |
  |---|---|---|---|
  | A | 1 | 4 | 1/61 + 1/64 = 0.0320 |
  | B | 2 | 1 | 1/62 + 1/61 = **0.0325**, the winner |

- **Why RRF:** cosine scores (about 0.5–0.9) and keyword scores (0–1) are on different scales. RRF uses only ranks, so it needs no normalisation or tuned weights. k = 60 is the standard value from the original RRF paper.
- **Why hybrid at all:**
  - embeddings catch paraphrases ("vacation" ≈ "paid leave");
  - keywords catch exact names, codes and numbers that embeddings blur;
  - a candidate with no embedding (because the embedding call failed) can still be found by keywords.

### 8.4 Memory-bounded streaming
- Candidates are streamed from MongoDB with a cursor (`batchSize: 200`), not loaded all at once.
- `BoundedTop` keeps a pool of `max(4k, 20)` per list. It trims lazily: when the list reaches 2× the pool, it sorts and cuts.
- **Complexity:** O(N·D) for cosine over N candidates of D = 768 dims, plus O(N·T) for keywords. Memory stays O(pool), not O(N).

---

## 9. The "3 → 1 embedding calls" optimisation (request-scoped memoization)

**Before:** for one message, three parts of the code embedded the same text separately:
1. storing the message's embedding;
2. memory search;
3. past-message search.

Document search could add a fourth.

**After:**
```ts
const questionEmbedding = contextService.embedOnce(content);                 // the only call
contextService.storeEmbedding(userMessage.id, content, 'user', questionEmbedding);
await contextService.buildChatPrompt(conversation, scope, content, isFirst, questionEmbedding);
```
- `embedOnce` returns a **promise**. Every consumer awaits the same promise.
- `searchMemories` and the document search call Gemini only if no embedding is passed in.
- **Lazy:** `getEmbedding = () => (shared ??= embedOnce(query))`. Chats with no search never start the call.
- **Shared failure:** if the call fails, `embedOnce` resolves to `undefined` (it never rejects). Every search then falls back to keywords only, with no retry storm.
- **Proof:** a test spies on `createEmbedding` and asserts the question text was embedded exactly once.
- **Result:** 67% fewer embedding calls per message, which matters on a free tier of about 20 requests per day per model.

---

## 10. Long-term memory

`memory.service.ts`, stored in `summaries`.

**Two kinds:**
- **`subchat`:** written when a sub-chat is merged with context. Upserted by `subchatId`, so a re-merge replaces it instead of duplicating it.
- **`conversation`:** a rolling summary of a whole main chat, including its merged sub-chats.

**Summary format:** `summarizeText` asks `GEMINI_SUMMARY_MODEL` (temperature 0.3, up to 8,192 output tokens, because "thinking" models spend tokens before answering) for JSON:
```json
{ "summary": "...≤200 words", "actions": [...], "artifacts": [...], "keywords": [3-10] }
```
- `parseJsonLoose` accepts code fences and extra prose around the JSON.
- If that fails, the plain text becomes the summary and keywords are taken from its words.

**Embedding text:** title + summary + keywords + artifacts.

**When a conversation summary is written** (`summarizeConversationIfNeeded`):

| Trigger | Rule |
|---|---|
| `message` (after every reply) | First summary at **2** messages, but only if your messages contain **≥ 2 meaningful words** (so "hi"/"thanks" chats are skipped). Then whenever **≥ 6** new messages exist. |
| `subchat-merged` | Always: refresh so the summary includes the new branch |
| `subchat-removed` | Always: **rebuild from scratch** without the old summary, which may mention the removed branch; old lists are dropped |

**Incremental update:** the input is the previous summary plus messages after `summarizedUpTo` (≤ 40, each ≤ 1,500 chars) plus all merged branches (≤ 1,500 each). This keeps summary cost flat, however long the chat gets. New and old keywords, actions and artifacts are merged with duplicates removed, up to 15 each.

**Concurrency control (per-chat queue):**
- A `Set` (`summarising`) allows at most **one summary per chat at a time**.
- A `Map` (`pending`) holds at most **one waiting job** per chat. Priority is removed (2) > merged (1) > message (0), so a higher-priority trigger replaces a waiting one.
- A `message` trigger is not queued: the next reply catches up anyway.
- When a job finishes, the waiting one runs.
- If the chat was deleted while the summary was being written, nothing is saved.

**Where a merged branch's information lives (4 places, 4 readers):**

| Copy | Reader | Why |
|---|---|---|
| `Subchat.summary` | UI card | Display |
| Hidden system message in the parent | Parent prompt, **every reply**, no search | The parent always knows the branch |
| Sub-chat memory, with an embedding | Other chats, by search | Find the branch exactly |
| Parent's conversation memory | Other chats, by search | See the whole chat, branches included |

**Privacy:** every query is scoped by `userId`. Guests' memories are private to their session.

---

## 11. Document pipeline

### 11.1 Upload (asynchronous)
`POST /api/documents/upload`:
1. **Guest limit:** 3 uploads/h.
2. **multer:** 10 MB, 1 file, MIME whitelist; saved with a random name (`<ms>-<uuid>.<ext>`). The original name is never used as a path, which prevents path traversal.
3. **Ownership check**, then `documentService.acceptUpload`:
   - creates a `Document` with `status: 'processing'` and `sourcePath`;
   - adds the job to the queue;
   - returns **202 Accepted** immediately.
4. **Polling:** the browser polls `GET /documents/:id` every 1.5 s (up to 15 min) until the status is `ready` or `failed`. The document panel refreshes every 3 s while anything is processing.

**In-process queue:**
```ts
queue: Array<() => Promise<void>>, running = 0, MAX_PARALLEL_JOBS = 2
enqueue → push job, drain()
drain   → while running < 2 and queue not empty: shift, run, finally { running--; drain() }
```
- **Restart recovery:** `recoverInterrupted()` at startup re-queues documents still `processing` whose file is on disk, and marks the rest `failed` ("please upload again").

### 11.2 Reading (`readPages`)

| Input | Method |
|---|---|
| PDF with a text layer | **pdf-parse v2 (Mozilla pdf.js)**, page by page. Free, no AI call. |
| Scanned PDF (all pages empty) | **pdf-lib** splits it into **10-page** PDFs; Gemini extracts each part with `--- Page N ---` markers (temperature 0, ≥ 16,384 output tokens). If `finishReason === 'MAX_TOKENS'`, the range is **split in half recursively** (10 → 5 → 3/2). Page numbers are shifted back to the originals (`first + p − 1`). |
| Image | **Tesseract.js** OCR (English) with a confidence score. `needsGeminiOcr` sends it to Gemini when the text is empty, confidence < 60, or letters are < 50% of characters. Gemini reads any language. |

### 11.3 Chunking (`utils/chunking.ts` `chunkPages`)
1. Split each page into pieces at line ends and sentence ends (`/\n+|(?<=[.!?])\s+/`). A sentence over 1,000 chars is hard-cut every 1,000.
2. Pack pieces into chunks of ≤ **1,000** chars.
3. **Overlap:** a new chunk starts with the previous chunk's last sentences, up to **200** chars, and never the whole previous chunk. A fact on a boundary is then in both chunks.
4. **Page breaks:** a chunk that is at least half full (≥ 500) ends at a page break, with no overlap. Most chunks therefore cite a single page. Short pages share a chunk, and `pageStart`/`pageEnd` record the range.

### 11.4 Embedding and overview
- **Embedding:** each chunk is embedded as `filename + "\n" + content`, so it also matches questions about the file name.
  - **100 per request** (`createEmbeddings`), each text cut to 8,000 chars.
  - If a batch fails, it and the remaining batches are saved without embeddings and stay keyword-searchable. `embeddedChunks` records how many have vectors.
- **Overview:** written only when the text is > **30,000** chars, by `GEMINI_SUMMARY_MODEL` (200–400 words, with page numbers).
  - `sampleForOverview` spreads a **300,000-char** budget evenly by taking every `⌈total/budget⌉`-th chunk, so the overview sees the whole document, not just its start.

### 11.5 Saving (one transaction)
- `findOneAndUpdate({ _id, status: 'processing' })` sets `ready`, the full text, `textLength`, overview, page count and chunk counts. Then `insertMany` adds the chunks.
- If the document was deleted while processing, the update matches nothing and **nothing is saved**.
- **Errors:** only known messages ("No text could be extracted", "Unsupported file type", quota) are shown to the user. Anything else becomes "The file could not be processed."
- **`finally`:** the temp file is always deleted.

### 11.6 Question time (`getDocumentContext`)

| Case | Sent to the model |
|---|---|
| "Answer all questions" (regex) | Up to **300,000** chars of full text, with output raised to 16,000 tokens |
| First message, text ≤ 30,000 chars | The full text with page markers |
| First message, text > 30,000 | Overview + top **8** chunks |
| Later messages | Top **5** chunks, labelled `[Excerpt 2: manual.pdf, page 28]` |
| No chunk matches | The overview, or the first 2,000 chars |
| No documents here, previous knowledge on | Top 5 chunks from the user's other chats |
| A file still processing | A note: "X is still being processed", so the model doesn't pretend to have read it |

- **Lazy text loading:** the document list never loads full text. `getDocumentText(id, maxChars)` uses an aggregation (`$substrCP`), so MongoDB sends only the needed part. Old documents get `textLength` backfilled with an update pipeline (`$strLenCP`) without the text leaving the database.
- **What each stored form is for:**
  - **Chunks:** search.
  - **Full text:** short documents, answer-all, and re-chunking later without paying Gemini to re-read a scan.
  - **Overview:** questions about the whole document ("what is this about?").

---

## 12. Sub-chats and merge

| Action | Endpoint | Effect |
|---|---|---|
| Create | `POST /api/subchats` | Saves the selected text (`contextMessage`) and the parent message. Title = first 50 chars. |
| Chat | `POST /api/subchats/:id/messages` | Separate `SubchatMessage` collection, so the parent stays clean. 409 if the sub-chat isn't active. |
| Merge with context | `POST /api/subchats/:id/merge {saveContext: true}` | Transcript → structured summary → `formatSubchatContext` → **upsert** a hidden system message in the parent (`metadata.kind='subchat_summary'`) → sub-chat memory → status `resolved` → parent memory refresh (`subchat-merged`) |
| Merge without context | `{saveContext: false}` | Deletes any earlier hidden message and memory, then sets `resolved`. Parent memory is rebuilt if something was removed. |
| Reopen | `POST /:id/reopen` | Back to `active`. The old summary stays until the next merge. |
| Discard | `DELETE /:id` | Removes the hidden message, memory, messages and sub-chat. Parent memory is rebuilt. |

- **Guards:**
  - merging an already-merged sub-chat → 409;
  - merging a discarded one → 409;
  - merging an empty one → 400;
  - a failed summary → 502, and nothing changes.
- **Merge failure isolation:** if storing the memory fails, the merge still succeeds.

---

## 13. Reliability

- **Retry with backoff** (`withRetry`):
  - retries **429, 500, 503, 504**, up to 3 attempts;
  - waits for Gemini's `retryDelay` if given, otherwise `1000 × 2^attempt` ms (2 s, 4 s);
  - fails at once if asked to wait > 20 s, so a request isn't held too long.
- **Streaming:** only opening the stream is retried. A failure mid-stream is reported as an `error` event.
- **Friendly errors:** `friendlyError` digs the human message out of Gemini's nested JSON errors (up to 3 levels, 300 chars).
- **Timeouts:** transcription has a 60 s timeout (`withTimeout`).
- **Transactions** (`utils/transaction.ts` `withTransaction`):
  - all-or-nothing for deleting an account, a conversation (cascade), a document or a chat's documents, and for saving a processed document;
  - on a standalone MongoDB without a replica set, it detects error code 20 / `IllegalOperation` and runs without a transaction (safe, because those operations can be repeated);
  - operations inside a session run **one after another**, because MongoDB doesn't allow parallel operations on one session.
- **Graceful degradation:**
  - embedding failure → keyword-only search;
  - overview failure → excerpts only;
  - memory failure → merge still succeeds;
  - summary failure → logged and skipped.
- **Graceful shutdown:** SIGTERM/SIGINT close the HTTP server, then the database.

---

## 14. Security

- **Passwords:** bcrypt with 12 rounds. The password field is `select: false`.
- **JWT:** carries `userId`, `isGuest`, `memoryOptIn`, `tokenVersion` and `isDemo`.
- **Revocation:** a password change increments `tokenVersion`. The middleware compares it on every request, so all old tokens die. Tokens of deleted accounts fail with `USER_NOT_FOUND`.
- **Login errors:** wrong email and wrong password return the same message, so attackers can't enumerate accounts.
- **Authorization:** every query is scoped by `userId`; another user's resource returns **404**, not 403.
- **Input validation:** express-validator on routes; Joi on auth and account bodies and on all environment variables at startup (the app refuses to start with a bad config).
- **Rate limits:**

  | Limit | Value |
  |---|---|
  | Global, per IP | 100 requests / 15 min |
  | LLM endpoints | 30 / min |
  | Failed auth attempts | 20 / 15 min |
  | Guest/demo AI requests | 20 / h |
  | Guest/demo uploads | 3 / h |
  | New guest/demo sessions | 10 / h |

- **Admin API:** requires `x-admin-key`, compared with `crypto.timingSafeEqual` (constant time). Disabled when no key is set.
- **Uploads:** MIME whitelist, size cap, random filenames, temp files deleted after processing. Audio is held in memory only.
- **Headers:** helmet. **CORS:** a single configured origin.
- **Voice privacy:** silent recordings are never sent, because Gemini invents text from silence (RMS < 0.01). `store: false` asks Google not to keep the audio.
- **Guest IDs** use `crypto.randomBytes` (unguessable).

---

## 15. Guest mode and the demo account

- **Guest mode:**
  - a random `guest_<ms>_<random>` ID;
  - a token valid for 168 h;
  - every feature, including memory, private to the session;
  - **on sign-up, all guest data moves** to the new account in one transaction (`updateMany` across conversations, subchats, documents, chunks and summaries);
  - a **cleanup job** (at startup and every 6 h) deletes data of guests whose ID timestamp is older than the TTL.
- **Shared demo account:**
  - `POST /api/auth/demo`, one click, sample chats: a merged sub-chat, memories, and a "Start here" chat that recalls the others;
  - **reset on every server start**;
  - password, profile, memory setting and deletion are blocked (`DEMO_READ_ONLY`);
  - nobody can register its email;
  - sample embeddings are **cached by SHA-256 of model + dimensions + text**, so only the first reset ever calls Gemini;
  - concurrent resets share one promise, so samples are never duplicated.
- **Why limits are per IP, not per account:** the demo is one account shared by everyone, and a new guest session is one click away. Either would make a per-account limit useless.

---

## 16. Voice input

- **Browser** (`useVoiceInput.ts`): `MediaRecorder` → decode → resample to **16 kHz mono** with `OfflineAudioContext` → encode a **16-bit PCM WAV** (44-byte header). Recordings are capped at **4 min**. A silence check (RMS < 0.01) skips the request.
- **Server:** a second RMS check (`utils/audio.ts` `wavRms`); then Gemini's transcription model (smart mode, `en-US`, `store: false`, 60 s timeout). On 400/403/404 it falls back to the chat model with a "transcribe word for word" prompt.
- **RMS formula:** `RMS = √(Σ sᵢ² / n)`, with 16-bit samples scaled to [-1, 1].

---

## 17. Testing strategy

- **Backend:** Jest + supertest against the real Express app.
  - **mongodb-memory-server as a 1-node replica set**, so transactions behave as on Atlas.
  - **Fake LLM** (`tests/fakeLlm.ts`) implementing `LLMProvider`: deterministic replies, fake embeddings, call recording (`kind: chat | stream | summary | extract | overview`), and failure injection (`failNext`, `maxPagesPerExtraction` to simulate cut-off output).
  - Real PDFs are generated in tests (`tests/pdf.ts`).
- **Coverage by area:**

  | File | Tests | Covers |
  |---|---|---|
  | `flow.test.ts` | 39 | auth, chat, streaming, sub-chats, merge, memory API, documents |
  | `documents.test.ts` | 24 | chunking, page citations, overview, scanned-PDF splitting and halving, background queue, recovery, OCR check, lazy text loading |
  | `memory.test.ts` | 21 | summary triggers, incremental updates, rebuilds, queueing |
  | `unit.test.ts` | 15 | text helpers, Gemini request mapping |
  | `guest-demo.test.ts` | 13 | limits, guest memory, sign-up data move, cleanup, demo |
  | `ranking.test.ts` | 8 | RRF, keyword gating, bounded pool |
  | `account.test.ts` | 7 | token revocation, export, transactional deletion |
  | Frontend (Vitest) | 19 | API client, UI flows, login/demo modal |

- **Bugs the tests caught (good interview stories):**
  - **Recursive halving order:** a test expected page ranges in the wrong order; it proved the halving splits 10 → 5 → 3+2.
  - **Test isolation:** one test loaded app modules before the harness set the environment, so it ran with the real `.env` rate limit of 100 and failed with 429. Fixed by loading modules inside the test.
  - **Wrong field after lazy loading:** after removing full text from lists, the status endpoint still read `extractedText.length`. Fixed with a stored `textLength` field.

---

## 18. Design decisions and trade-offs (likely interview questions)

| Decision | Alternative | Why this choice |
|---|---|---|
| Removed Elasticsearch; MongoDB only | Elasticsearch for search | It was never initialised. One store is simpler, and data per user is small. Hybrid search runs in Node. |
| Exact scan + hybrid ranking in Node | Atlas Vector Search (HNSW), Atlas Search (BM25) | Per-user data is small (hundreds to thousands of items), so a scan takes milliseconds. Next step at ~10k+ items per user: `$vectorSearch` + `$search` filtered by `userId`, fused with the same RRF. |
| RRF | Weighted score sum | No score normalisation or weight tuning; robust across lists with different scales |
| In-process upload queue | BullMQ + Redis | No extra infrastructure. Survives restarts on one server through `recoverInterrupted`. BullMQ is the production path for several servers. |
| Hidden system messages for merged context | Search-selected summaries | Always present, no retrieval misses for the chat's own branches |
| 40-message history + per-message cap | 20 messages | Keeps more context; the 4,000-char cap stops a few long answers from bloating the prompt |
| Incremental summaries every 6 messages | Summarise every reply | ~6× fewer summary calls; cost per summary stays flat |
| Separate summary model | One model for everything | Lighter and cheaper, with its own per-model quota |
| 202 + polling for uploads | Process inside the request | No request timeouts; the user can keep chatting |
| Per-IP limits for guests/demo | Per-account limits | A shared demo account and one-click guest sessions defeat per-account limits |

---

## 19. Known limitations and how I'd scale it

- **Search is a full scan per user.** Fix: Atlas Vector Search (HNSW approximate nearest neighbours) and Atlas Search (an inverted index with BM25), both with `userId`/`conversationId` filters. Fetch the top 50 from each and fuse with RRF; this touches about 100 candidates instead of N.
- **Keyword score** has no IDF or length normalisation. Fix: real BM25, or Atlas Search.
- **Queue and rate-limit counters live in process memory.** Fix: BullMQ and a Redis-backed rate-limit store, plus shared file storage (S3) for multiple servers.
- **A chat's summary lags** until 6 new messages arrive. Planned fix: when a new chat starts, catch up stale summaries of recent chats in the background.
- **Mixed PDFs:** a PDF whose text layer covers some pages but not all isn't OCR'd on the scanned pages.
- **The overview** of a huge document is written from a sample, so it can miss details.
- **Retrieval isn't evaluated yet.** Next step: a small labelled set and recall@5 / MRR, to tune thresholds (0.55/0.6) and k.
- **Tokens are in `localStorage`.** An httpOnly cookie would resist XSS better.

---

## 20. STAR stories

**1. Cost and quota (Frugality, Dive Deep)**
- **S:** On the Gemini free tier (about 20 requests per day per model), every message used several embedding calls.
- **T:** Cut the calls without losing search quality.
- **A:** Traced the request path and found the same text embedded 3 times. Introduced one shared promise (request-scoped memoization), made the searches accept a ready embedding, and added a test that asserts a single call.
- **R:** 67% fewer embedding calls per message (3 → 1). Document embeddings are batched 100 per request, and summaries were moved to a lighter model with its own quota.

**2. Long scanned PDFs being cut off (Ownership, Bias for Action)**
- **S:** Gemini's output limit truncated long scanned PDFs, so pages were silently lost.
- **A:** Split PDFs with pdf-lib into 10-page parts, detected `finishReason === 'MAX_TOKENS'`, and recursively halved any part that was cut off, keeping the original page numbers.
- **R:** No page is lost, whatever the document length, and a test covers the halving sequence.

**3. Slow uploads blocking the user (Customer Obsession)**
- **S:** Reading, chunking and embedding ran inside the upload request.
- **A:** Moved it to a background queue: 202 response, status polling, restart recovery, a transactional save that skips deleted documents, and a note to the model about files still processing.
- **R:** Uploads return at once, and users keep chatting while files are processed.

**4. Hard trade-off: one store vs two (Are Right, A Lot)**
- I removed Elasticsearch, which was never initialised. I chose MongoDB plus in-Node hybrid ranking over adding a search engine, because data per user is small, and I documented when to move to Atlas Vector Search.

---

## 21. Questions to ask HackerRank

1. How does the engineering team evaluate AI features, such as the AI interviewer, for quality and fairness?
2. What does a typical first project look like for an SDE intern, and how is impact measured?
3. How are code review and testing done on the team? Is there a bar for test coverage?
4. How does HackerRank handle scale for real-time features like code execution and live interviews?
5. What would make an intern stand out by the end of the internship?

---

## 22. One-line answers to quick questions

- **What is RRF?** A rank-based fusion: score = Σ 1/(60 + rank). It combines lists with different score scales without tuning weights.
- **Why chunk overlap?** So a fact on a chunk boundary is found in either chunk.
- **Why embeddings are never sent to the LLM:** they are only used for ranking. The **text** of the winning chunks or memories goes into the prompt.
- **Why SSE and not WebSockets?** Replies flow one way, server to client. SSE runs over plain HTTP and is simpler. `fetch` streaming lets us send the JWT header.
- **Why 202 for uploads?** Processing takes seconds to minutes. 202 means "accepted, still processing", and the client polls the status.
- **How do you stop one user reading another's data?** Every query filters by `userId` from the verified JWT, and a foreign ID returns 404.
- **How are tokens revoked?** With `tokenVersion` in the token and on the user. A password change increments it, and every request compares the two.
- **What happens if Gemini is down?** Transient errors are retried with backoff. Embedding failures fall back to keyword search. Chat errors reach the user as an `error` event.
