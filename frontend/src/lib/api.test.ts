import { describe, it, expect, vi, beforeEach } from 'vitest';
import { conversationApi, subchatApi, authApi, tokenStore, ApiError } from './api';

/** Build a fetch Response whose body arrives in the given text chunks. */
function sseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      chunks.forEach((c) => controller.enqueue(encoder.encode(c)));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { 'Content-Type': 'text/event-stream' } });
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  tokenStore.clear();
});

describe('streaming replies', () => {
  it('dispatches SSE events in order, even when an event is split across chunks', async () => {
    const events: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        sseResponse([
          'event: user_message\ndata: {"id":"u1","content":"hi"}\n\nevent: tok',
          'en\ndata: {"content":"Hel"}\n\nevent: token\ndata: {"content":"lo"}\n\n',
          'event: assistant_message\ndata: {"id":"a1","content":"Hello","conversationTitle":"hi"}\n\n',
        ])
      )
    );

    await conversationApi.stream('c1', 'hi', {
      onUserMessage: (m) => events.push(`user:${m.id}`),
      onToken: (t) => events.push(`token:${t}`),
      onAssistantMessage: (m) => events.push(`assistant:${m.id}:${m.conversationTitle}`),
    });

    expect(events).toEqual(['user:u1', 'token:Hel', 'token:lo', 'assistant:a1:hi']);
  });

  it('sends the token and asks for a streamed reply', async () => {
    tokenStore.set('abc');
    const fetchMock = vi.fn().mockResolvedValue(sseResponse([]));
    vi.stubGlobal('fetch', fetchMock);

    await subchatApi.stream('s1', 'question', {});

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain('/api/subchats/s1/messages');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer abc');
    expect(JSON.parse(init.body as string)).toEqual({ content: 'question', stream: true });
  });

  it('reports a model error event', async () => {
    const errors: string[] = [];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sseResponse(['event: error\ndata: {"message":"model down"}\n\n'])));
    await conversationApi.stream('c1', 'hi', { onError: (m) => errors.push(m) });
    expect(errors).toEqual(['model down']);
  });

  it('throws an ApiError with the server message when the request is rejected', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ success: false, error: { code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' } }, 404))
    );
    await expect(conversationApi.stream('c1', 'hi', {})).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      code: 'CONVERSATION_NOT_FOUND',
      message: 'Conversation not found',
    });
  });
});

describe('requests', () => {
  it('turns network failures into a readable error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    const error = await authApi.me().catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error.message).toMatch(/Cannot reach the server/);
  });

  it('loads every page of a long conversation', async () => {
    const page = (n: number, hasNext: boolean) =>
      jsonResponse({
        success: true,
        data: {
          conversation: { id: 'c1', title: 'T' },
          messages: { data: [{ id: `m${n}` }], pagination: { hasNext } },
        },
      });
    const fetchMock = vi.fn().mockResolvedValueOnce(page(1, true)).mockResolvedValueOnce(page(2, false));
    vi.stubGlobal('fetch', fetchMock);

    const { messages } = await conversationApi.get('c1');
    expect(messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sends saveContext when merging', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ success: true, data: { subchat: {}, summary: null, contextSaved: false, memoryStored: false } }));
    vi.stubGlobal('fetch', fetchMock);

    await subchatApi.merge('s1', false);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ saveContext: false });
  });
});
