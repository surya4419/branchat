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
- **Use previous knowledge**: answers also draw on your other conversations. BranChat looks up long-term memory (merged sub-chat summaries with their decisions and artifacts), semantically similar messages from past chats, a short digest of your latest chats and documents you uploaded earlier. Replies that used past knowledge are marked.
- **Start fresh**: answers are based only on the current conversation.

Other users' data is never used. Guests can use previous knowledge across their own session's chats but have no long-term memory.

### Memory
Long-term memory is created from sub-chats merged with context and stored in MongoDB with an embedding for semantic search. Elasticsearch is **optional**: when `ELASTIC_URL` is set and reachable, it is used as the search index; otherwise MongoDB search is used. You can review and delete what is remembered from **Memory** in the user menu, and switch memory off in **Settings**.

### Other features
- **Streaming replies** in the main chat and in sub-chats.
- **Documents**: upload PDFs and images (up to 10 MB). Text is extracted (PDF text layer; images via Tesseract OCR; scanned PDFs and unreadable images fall back to Gemini). Relevant passages are retrieved by keyword search and added to the prompt. Manage uploads from the document button in the chat header.
- **Voice input**: record from the microphone; Gemini transcribes it. Needs microphone permission.
- **Accounts**: register and sign in with JWT auth, edit your display name, change your password, export your data as JSON, delete your account (removes all your data).
- **Guest mode**: the app opens straight into a guest session, so you can chat without an account.
- Conversations: create, rename, delete (with all related data), search by title. Dark mode, Markdown rendering and a copy button on replies.

## Architecture

```
frontend (React, Vite, Tailwind)  ──REST + SSE──►  backend (Express, TypeScript)
                                                     ├─ MongoDB    conversations, messages, sub-chats, memory, documents
                                                     ├─ Gemini     chat, summaries, embeddings, transcription, document OCR
                                                     └─ Elasticsearch (optional) memory search index
```

Backend layout: `routes` → `controllers` → `services` (`llm`, `context`, `memory`, `document`, `conversation`, `auth`) → `models`. The prompt for every reply is assembled in `services/context.service.ts`.

## Getting started

### Prerequisites
- Node.js 18+
- MongoDB (local, or a MongoDB Atlas connection string)
- A Gemini API key from https://aistudio.google.com/apikey
- Elasticsearch 8 (optional)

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

Open http://localhost:5173. You start as a guest; sign up to keep chats and enable long-term memory.

### Backend environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `MONGODB_URI` | yes | | MongoDB connection string |
| `GEMINI_API_KEY` | yes | | Gemini API key |
| `JWT_SECRET` | yes | | Secret for signing tokens (16+ characters) |
| `PORT` | no | `3001` | Server port |
| `NODE_ENV` | no | `development` | `development`, `production` or `test` |
| `GEMINI_MODEL` | no | `gemini-3.8-flash` | Model for chat, summaries, transcription and document extraction. Check Google's [model list](https://ai.google.dev/gemini-api/docs/models) if this name is retired. |
| `GEMINI_EMBEDDING_MODEL` | no | `gemini-embedding-001` | Embedding model |
| `EMBEDDING_DIMENSIONS` | no | `768` | Embedding size (128-3072) |
| `MAX_TOKENS` | no | `8192` | Max output tokens per reply |
| `TEMPERATURE` | no | model default | Sampling temperature |
| `ALLOW_GUEST` | no | `true` | Enable guest sessions |
| `CORS_ORIGIN` | no | `http://localhost:5173` | Allowed frontend origin |
| `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX_REQUESTS` | no | 15 min / 100 | Global API rate limit per IP |
| `LLM_RATE_LIMIT_PER_MINUTE` | no | `30` | Limit on model-backed endpoints per IP |
| `MEMORY_TOP_K` / `MEMORY_SIMILARITY_THRESHOLD` | no | `5` / `0.6` | Memory retrieval settings |
| `ELASTIC_URL` | no | empty | Enables the Elasticsearch search index |
| `ELASTIC_INDEX`, `ELASTIC_USERNAME`, `ELASTIC_PASSWORD`, `ELASTIC_API_KEY` | no | `branchat-memories` | Elasticsearch settings |
| `ADMIN_API_KEY` | no | empty | Enables `/api/admin/*`; send it as the `x-admin-key` header |
| `LOG_LEVEL` | no | `info` | `error`, `warn`, `info` or `debug` |

Frontend: `VITE_API_URL` (default `http://localhost:3001`).

### Changing embedding model or size
Existing embeddings are not recomputed. After changing `GEMINI_EMBEDDING_MODEL` or `EMBEDDING_DIMENSIONS`, run `npm run embeddings:backfill` for messages, and delete the Elasticsearch index (if you use one) so it is recreated with the new dimensions.

## API overview

All endpoints are under `/api` and need `Authorization: Bearer <token>` except register, login and guest.

| Area | Endpoints |
|---|---|
| Auth | `POST /auth/register`, `/auth/login`, `/auth/guest`; `GET /auth/me`, `/auth/export`; `PUT /auth/profile`, `/auth/memory-settings`; `POST /auth/change-password`, `/auth/logout`; `DELETE /auth/account` |
| Conversations | `GET/POST /conversations`; `GET/PATCH/DELETE /conversations/:id`; `POST /conversations/:id/messages` (`stream: true` for SSE) |
| Sub-chats | `POST /subchats`; `GET /subchats?conversationId=`; `GET/DELETE /subchats/:id`; `POST /subchats/:id/messages`, `/merge` (`saveContext`), `/reopen` |
| Memory | `GET /memory/list`, `/memory/status`; `POST /memory/retrieve`; `DELETE /memory/:id` |
| Documents | `POST /documents/upload`, `/documents/search`, `/documents/clear`; `GET /documents/list`; `DELETE /documents/:id` |
| Voice | `POST /ai/transcribe` (audio to text with Gemini) |
| Admin | `GET /admin/usage`, `/admin/health`, `/admin/tokens`; `POST /admin/memory/cleanup` (admin key required) |
| Health | `GET /health` (no `/api` prefix) |

## Testing

```bash
cd backend && npm test          # unit tests + API integration tests (in-memory MongoDB, fake LLM)
cd frontend && npm test         # API client tests + UI flow tests
cd frontend && npm run lint && npm run typecheck
```
The backend tests download a MongoDB binary the first time they run. They replace Gemini with a deterministic fake, so they check how BranChat builds prompts and moves data (branching, both merge modes, memory, previous knowledge, isolation between users, deletion), not the quality of Gemini's answers. A real `GEMINI_API_KEY` is needed to try the live model.

## Deployment

```bash
cd backend && npm run build && npm start
cd frontend && npm run build        # serve frontend/dist with any static host
```
Set `NODE_ENV=production`, a strong `JWT_SECRET`, and `CORS_ORIGIN` to your frontend's URL. Uploaded files are processed and deleted immediately; extracted text is stored in MongoDB.

## Troubleshooting

- **"Cannot reach the server"**: check the backend is running and `VITE_API_URL` matches its address and port.
- **CORS errors**: set `CORS_ORIGIN` to the exact frontend origin.
- **Model errors ("not found", "API key not valid")**: check `GEMINI_API_KEY` and that `GEMINI_MODEL` is available to your key.
- **MongoDB connection error**: check `MONGODB_URI` and that MongoDB is running (`mongosh`).
- **Port in use**: change `PORT`, or on Windows `netstat -ano | findstr :3001` then `taskkill /PID <pid> /F`; on macOS/Linux `lsof -ti:3001 | xargs kill -9`.
- **Voice input does nothing**: the browser needs microphone permission and a secure context (`https://` or `localhost`).

## Known limitations
- Document search is keyword-based, not semantic.
- Conversation titles come from the first message, not from the model.
- Tokens are stored in `localStorage` and are not revocable before they expire (logout only clears the browser copy).
- Document OCR of non-English images depends on Tesseract's English model.

## Contributing

1. Fork the repository and create a branch: `git checkout -b feature/my-change`
2. Make your change and run the tests above.
3. Commit with a clear message and open a pull request.

## License

MIT. See [LICENSE](LICENSE).

## Support

- Issues: https://github.com/surya4419/branchat/issues
- Email: suryaa4419@gmail.com
