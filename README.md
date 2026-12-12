# BranChat

BranChat is a chat application built around one idea: when a reply raises a side question, you can branch into a **sub-chat**, explore it in depth, and then decide whether the main conversation should remember what you found. The main chat stays focused, and nothing from the detour is kept unless you ask for it.

Built with React + TypeScript on the front end and Node.js + Express + MongoDB on the back end. All AI features use Google Gemini.

## How it works

### Sub-chats
1. Select text in an assistant reply (or click the branch icon on a message) and choose **Create sub chat**.
2. A sub-chat opens. The model sees the selected text, the full message it came from, the recent main conversation and any merged context, so answers go deeper on exactly that point. Sub-chat messages are stored separately and never appear in the main chat.
3. When you are done, choose one of two merges:
   - **Merge & continue with context**: Gemini summarises the sub-chat (summary, decisions, artifacts, keywords). The summary becomes part of the main chat's context, so every later answer in that chat takes it into account. It is also saved to long-term memory (registered users with memory enabled).
   - **Merge & continue without context**: the sub-chat is closed and the main chat and memory keep nothing from it.
4. A card under the original message shows the sub-chat's state (in progress, merged with context, merged without context). Click it to reopen read-only, or use **Continue chat** to pick the conversation back up and merge again.
5. **Discard** deletes a sub-chat and anything it had added.

### Previous knowledge or a fresh start
Every new chat begins with a choice:
- **Use previous knowledge**: answers also draw on your other conversations. BranChat searches long-term memory (summaries of your past chats and of merged sub-chats, with their decisions and artifacts), the messages of all your past chats, a short digest of your latest chats and documents you uploaded earlier. Replies that used past knowledge are marked.
- **Start fresh**: answers are based only on the current conversation.

Other users' data is never used. Guests get the same previous knowledge, long-term memory included, across their own session's chats.

### Memory
BranChat stores two kinds of long-term memory per registered user, both in MongoDB:
- **Chat memories**: every main conversation is summarised in the background after its first question and answer, so even a one-question chat is remembered. The summary is refreshed after every further 6 messages, and each refresh is given the previous summary so earlier points are kept. Chats that are only pleasantries ("hi", "thanks") are skipped until something real is asked. Each summary lists the key points, decisions and artifacts such as code, names or commands.
- **Sub-chat memories**: created when you merge a sub-chat with context.
- **Chat memories include their merged sub-chats.** Merging a sub-chat with context refreshes its parent chat's memory straight away, so a match on an old chat also tells the model which side topics it explored. Merging a sub-chat without context after it had been merged with context, or discarding it, rebuilds the parent's memory without it. Each sub-chat memory is also found on its own and is labelled with its parent chat's title.

Each memory has a Gemini embedding. A chat that uses previous knowledge never sees its own memory, since it already has the full history.

**Search** is hybrid. Every candidate is scored by meaning (cosine similarity of embeddings) and by keywords (how many query terms it contains), the two rankings are fused with Reciprocal Rank Fusion, and the top results are used. All of a user's memories and past messages are searched, with no recency cap, streamed in batches so memory use stays flat. Items without an embedding are still found by keywords. It is an exact scan, which is fast for one person's history; it is not an approximate index meant for millions of items.

Users who switch memory off in **Settings** get no memories. Guest memory lasts as long as the guest session. Review and delete memories from **Memory** in the user menu.

### Other features
- **Streaming replies** in the main chat and in sub-chats.
- **Documents**: upload PDFs and images (up to 10 MB). Uploads return at once and are read in the background (two files at a time); the chat shows "Reading the file..." until the file is ready, and the model is told a file is still being processed. Every page is read: the PDF text layer with pdf-parse (pdf.js); scanned PDFs with Gemini in ranges of 10 pages (split with pdf-lib, and a range is split in half again if Gemini's answer is cut off); images with Tesseract OCR, falling back to Gemini when Tesseract's confidence is below 60% or the result is mostly symbols. The text is split into chunks of about 1,000 characters that overlap by up to 200 characters and record their page numbers; each chunk gets a Gemini embedding (up to 100 per request). Documents longer than 30,000 characters also get a short overview written at upload. The first message in a chat sees the newest document in full if it is at most 30,000 characters; a longer document is represented by its overview plus the 8 best-matching excerpts. Later messages get the 5 best-matching excerpts, found with the same hybrid search as memory (meaning plus keywords), labelled with file name and page. Manage uploads from the document button in the chat header.
- **Voice input**: record from the microphone and the words appear in the message box. Transcription uses Gemini's dedicated speech-to-text model (`gemini-3.5-transcribe`) in smart mode, which removes filler words and adds punctuation, with English (`en-US`) as the language hint. Recordings are not stored by Google. Silent recordings are never sent. Needs microphone permission.
- **Accounts**: register and sign in with JWT auth, edit your display name, change your password (this signs out every other device), export your data as JSON, delete your account. Deleting an account or a conversation runs in a MongoDB transaction, so it either removes everything or nothing.
- **Guest mode**: the app opens straight into a guest session with every feature, long-term memory included. Guest sessions last `GUEST_DATA_TTL_HOURS` (7 days by default); then the token expires and a cleanup job deletes the session's data. Signing up from a guest session moves its chats, sub-chats, documents and memories to the new account.
- **Demo account**: "Try the demo account" on the sign-in screen opens one shared account with sample chats, a merged sub-chat, long-term memory and a "Start here" chat that recalls the others. Everyone shares it, so its password, profile, memory setting and deletion are locked, and it is reset to the samples on every server start. The samples' embeddings are cached in MongoDB, so only the first reset calls Gemini (one batch request).
- **Limits for guests and the demo**: `GUEST_MESSAGES_PER_HOUR` (20) AI requests and `GUEST_UPLOADS_PER_HOUR` (3) uploads per hour, and `GUEST_SESSIONS_PER_HOUR` (10) new sessions per hour. They are counted per visitor (IP address), because the demo is one shared account and a new guest session is one click away. Registered users keep the normal limits.
- Conversations: create, rename, delete (with all related data), search by title. Dark mode, Markdown rendering and a copy button on replies.

## Architecture

```
frontend (React, Vite, Tailwind)  ──REST + SSE──►  backend (Express, TypeScript)
                                                     ├─ MongoDB    conversations, messages, sub-chats, memory, documents
                                                     └─ Gemini     chat, summaries, embeddings, transcription, document OCR
```

Backend layout: `routes` → `controllers` → `services` (`llm`, `context`, `memory`, `document`, `conversation`, `auth`) → `models`. The prompt for every reply is assembled in `services/context.service.ts`.

## Getting started

### Prerequisites
- Node.js 18+
- MongoDB (local, or a MongoDB Atlas connection string)
- A Gemini API key from https://aistudio.google.com/apikey

### Backend
```bash
cd backend
npm install
cp .env.example .env     # then edit .env
npm run dev              # http://localhost:3001
```
Minimum `.env`:
```
MONGODB_URI=mongodb://localhost:27017/branchat
GEMINI_API_KEY=your-key
JWT_SECRET=a-long-random-string-of-at-least-16-characters
```
`npm run validate` prints the configuration the server will use.

### Frontend
```bash
cd frontend
npm install
cp .env.example .env     # VITE_API_URL=http://localhost:3001
npm run dev              # http://localhost:5173
```

Open http://localhost:5173. You start as a guest; sign up to keep your chats for good, or open the shared demo from the sign-in screen.

### Backend environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `MONGODB_URI` | yes | | MongoDB connection string |
| `GEMINI_API_KEY` | yes | | Gemini API key |
| `JWT_SECRET` | yes | | Secret for signing tokens (16+ characters) |
| `PORT` | no | `3001` | Server port |
| `NODE_ENV` | no | `development` | `development`, `production` or `test` |
| `GEMINI_MODEL` | no | `gemini-3.8-flash` | Model for chat replies and scanned-document extraction. Check Google's [model list](https://ai.google.dev/gemini-api/docs/models) if this name is retired. |
| `GEMINI_TRANSCRIBE_MODEL` | no | `gemini-3.5-transcribe` | Speech-to-text model for voice input. If it is unavailable to your key, BranChat falls back to `GEMINI_MODEL`. |
| `TRANSCRIBE_LANGUAGE` | no | `en-US` | Spoken language for voice input as a BCP-47 code (for example `en-GB`, `en-IN`). Empty means auto-detect. |
| `GEMINI_SUMMARY_MODEL` | no | `gemini-3.5-flash-lite` | Model for summaries (chat memories, sub-chat merges). Quotas are per model, so this keeps the main model's quota for replies. |
| `GEMINI_EMBEDDING_MODEL` | no | `gemini-embedding-001` | Embedding model |
| `EMBEDDING_DIMENSIONS` | no | `768` | Embedding size (128-3072) |
| `MAX_TOKENS` | no | `8192` | Max output tokens per reply |
| `TEMPERATURE` | no | model default | Sampling temperature |
| `ALLOW_GUEST` | no | `true` | Enable guest sessions |
| `GUEST_DATA_TTL_HOURS` | no | `168` | How long a guest session and its data last |
| `GUEST_MESSAGES_PER_HOUR` / `GUEST_UPLOADS_PER_HOUR` / `GUEST_SESSIONS_PER_HOUR` | no | `20` / `3` / `10` | Limits for guests and the demo account, per IP |
| `DEMO_ENABLED` / `DEMO_EMAIL` | no | `true` / `demo@example.com` | The shared demo account |
| `CORS_ORIGIN` | no | `http://localhost:5173` | Allowed frontend origin |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX_REQUESTS` | no | 15 min / 100 | Global API rate limit per IP |
| `LLM_RATE_LIMIT_PER_MINUTE` | no | `30` | Limit on model-backed endpoints per IP |
| `MEMORY_TOP_K` / `MEMORY_SIMILARITY_THRESHOLD` | no | `5` / `0.6` | Memory retrieval settings |
| `ADMIN_API_KEY` | no | empty | Enables `/api/admin/*`; send it as the `x-admin-key` header |
| `LOG_LEVEL` | no | `info` | `error`, `warn`, `info` or `debug` |

Frontend: `VITE_API_URL` (default `http://localhost:3001`).

### Changing embedding model or size
Existing embeddings are not recomputed automatically, and vectors from different models cannot be compared. After changing `GEMINI_EMBEDDING_MODEL` or `EMBEDDING_DIMENSIONS`, run `npm run embeddings:backfill -- --force` to re-embed every message and memory. Without `--force` it only embeds messages that have no embedding yet.

## API overview

All endpoints are under `/api` and need `Authorization: Bearer <token>` except register, login, guest and demo. Register also accepts a guest token, whose data then moves to the new account.

| Area | Endpoints |
|---|---|
| Auth | `POST /auth/register`, `/auth/login`, `/auth/guest`, `/auth/demo`; `GET /auth/me`, `/auth/export`; `PUT /auth/profile`, `/auth/memory-settings`; `POST /auth/change-password`, `/auth/logout`; `DELETE /auth/account` |
| Conversations | `GET/POST /conversations`; `GET/PATCH/DELETE /conversations/:id`; `POST /conversations/:id/messages` (`stream: true` for SSE) |
| Sub-chats | `POST /subchats`; `GET /subchats?conversationId=`; `GET/DELETE /subchats/:id`; `POST /subchats/:id/messages`, `/merge` (`saveContext`), `/reopen` |
| Memory | `GET /memory/list`, `/memory/status`; `POST /memory/retrieve`; `DELETE /memory/:id` |
| Documents | `POST /documents/upload` (returns 202, status `processing`), `/documents/search`, `/documents/clear`; `GET /documents/list`, `/documents/:id` (poll until `ready` or `failed`); `DELETE /documents/:id` |
| Voice | `POST /ai/transcribe` (multipart field `audio`, up to 10 MB; returns `{ data: { text } }`) |
| Admin | `GET /admin/usage`, `/admin/health`, `/admin/tokens`; `POST /admin/memory/cleanup?olderThanDays=90&dryRun=true` (admin key required; `dryRun` reports what would be deleted) |
| Health | `GET /health` (no `/api` prefix) |

## Testing

```bash
cd backend && npm test          # unit tests + API integration tests (in-memory MongoDB, fake LLM)
cd frontend && npm test         # API client tests + UI flow tests
cd frontend && npm run lint && npm run typecheck
```
The backend tests download a MongoDB binary the first time they run. They replace Gemini with a deterministic fake, so they check how BranChat builds prompts and moves data (branching, both merge modes, chat and sub-chat memory, hybrid search, previous knowledge, isolation between users, deletion), not the quality of Gemini's answers. A real `GEMINI_API_KEY` is needed to try the live model.

## Deployment

```bash
cd backend && npm run build && npm start
cd frontend && npm run build        # serve frontend/dist with any static host
```
Set `NODE_ENV=production`, a strong `JWT_SECRET`, and `CORS_ORIGIN` to your frontend's URL. Uploaded files wait in `backend/uploads` until they are processed, then are deleted; extracted text and chunks are stored in MongoDB. Files still processing when the server stops are picked up again at the next start.

## Troubleshooting

- **"Cannot reach the server"**: check the backend is running and `VITE_API_URL` matches its address and port.
- **CORS errors**: set `CORS_ORIGIN` to the exact frontend origin.
- **Model errors ("not found", "API key not valid")**: check `GEMINI_API_KEY` and that `GEMINI_MODEL` is available to your key.
- **MongoDB connection error**: check `MONGODB_URI` and that MongoDB is running (`mongosh`).
- **Port in use**: change `PORT`, or on Windows `netstat -ano | findstr :3001` then `taskkill /PID <pid> /F`; on macOS/Linux `lsof -ti:3001 | xargs kill -9`.
- **Voice input does nothing**: the browser needs microphone permission and a secure context (`https://` or `localhost`). Silent recordings are ignored on purpose.
- **"You exceeded your current quota"**: Gemini's rate limit for your key. Wait a minute, or use a paid tier.

## Known limitations
- Uploads are processed by an in-process queue. It survives restarts of one server (unfinished files are resumed at start-up) but not running several servers; that would need a shared job queue such as BullMQ with Redis, and shared file storage.
- A PDF that has a text layer on some pages is read from that layer only; its scanned pages (with no text layer) are not sent to Gemini.
- The overview of a very long document is written from a sample of at most 300,000 characters, so it can miss details. Questions are still answered from the best-matching excerpts.
- Rebuilding a chat's memory after a sub-chat's context is removed uses the chat's last 40 messages, so points from older messages can drop out of that chat's summary.
- Each reply sees the last 40 messages of its chat (30 in a sub-chat). The newest 10 are sent in full; older ones are cut to 4,000 characters in the prompt only (the stored messages stay complete). Messages older than the last 40 are not sent.
- Memory and message search is an exact scan of one user's data. For a user with millions of messages it should move to a vector index (for example MongoDB Atlas Vector Search).
- Each new reply makes one call to `GEMINI_MODEL`, two embedding calls and sometimes one call to `GEMINI_SUMMARY_MODEL`. Gemini's free tier is small (for example 20 requests per day per model on some keys), so expect quota errors on the free tier during heavy use. BranChat retries short waits automatically and otherwise shows Gemini's quota message.
- Conversation titles come from the first message, not from the model.
- Tokens are stored in `localStorage`. A password change revokes all of a user's tokens, but signing out only clears the token in that browser.
- Account deletion runs in a single transaction. For an account with a very large history this can hit MongoDB's transaction size and time limits; it would then need to be done in batches.
- The demo account is shared: visitors see each other's chats and uploads there until the next server restart, and its messages count towards your Gemini quota.
- Limits for guests and the demo are counted per IP address and kept in memory: people behind one network share a limit, the counts reset when the server restarts, and behind a reverse proxy Express's `trust proxy` must be set so the real address is used.
- Tesseract uses its English model. Non-English images usually get low confidence and are sent to Gemini, but a confident wrong reading would be kept.

## Contributing

1. Fork the repository and create a branch: `git checkout -b feature/my-change`
2. Make your change and run the tests above.
3. Commit with a clear message and open a pull request.

## License

MIT. See [LICENSE](LICENSE).

## Support

- Issues: https://github.com/surya4419/branchat/issues
- Email: suryaa4419@gmail.com
