import type {
  Conversation,
  DocumentInfo,
  MemoryItem,
  MergeSummary,
  Message,
  Subchat,
  SubchatMessage,
  User,
} from '../types';

export const API_URL = ((import.meta.env.VITE_API_URL as string | undefined) || 'http://localhost:3001').replace(/\/+$/, '');
const API = `${API_URL}/api`;
const TOKEN_KEY = 'branchat_token';

export const tokenStore = {
  get: () => localStorage.getItem(TOKEN_KEY),
  set: (token: string) => localStorage.setItem(TOKEN_KEY, token),
  clear: () => localStorage.removeItem(TOKEN_KEY),
};

export class ApiError extends Error {
  constructor(message: string, public status: number, public code?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = tokenStore.get();
  return { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...extra };
}

async function parseError(res: Response): Promise<ApiError> {
  let message = `Request failed (${res.status})`;
  let code: string | undefined;
  try {
    const body = await res.json();
    const err = body?.error;
    if (typeof err === 'string') message = body.message ? `${err}: ${body.message}` : err;
    else if (err?.message) message = err.message;
    code = err?.code;
  } catch {
    // keep the default message
  }
  return new ApiError(message, res.status, code);
}

// Response bodies follow the backend's { success, data } envelope. They are read loosely here and typed by the wrappers below.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

async function request<T = Json>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      ...init,
      headers: authHeaders({ 'Content-Type': 'application/json', ...(init.headers as Record<string, string>) }),
    });
  } catch {
    throw new ApiError('Cannot reach the server. Check that the backend is running.', 0, 'NETWORK');
  }
  if (!res.ok) throw await parseError(res);
  return (await res.json()) as T;
}

const json = (body: unknown) => JSON.stringify(body);

/** Handlers for a streamed (Server-Sent Events) chat reply. */
export interface StreamHandlers<T> {
  onUserMessage?: (message: T) => void;
  onToken?: (token: string) => void;
  onAssistantMessage?: (message: T & { conversationTitle?: string }) => void;
  onError?: (message: string) => void;
}

/** POST a message with stream=true and dispatch the SSE events it returns. */
async function streamMessage<T>(
  path: string,
  content: string,
  handlers: StreamHandlers<T>,
  signal?: AbortSignal
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
      body: json({ content, stream: true }),
      signal,
    });
  } catch (error) {
    if ((error as Error).name === 'AbortError') return;
    throw new ApiError('Cannot reach the server. Check that the backend is running.', 0, 'NETWORK');
  }
  if (!res.ok || !res.body) throw await parseError(res);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatch = (block: string) => {
    const event = /^event: (.*)$/m.exec(block)?.[1];
    const raw = /^data: (.*)$/m.exec(block)?.[1];
    if (!event || raw === undefined) return;
    const data = JSON.parse(raw);
    if (event === 'user_message') handlers.onUserMessage?.(data);
    else if (event === 'token') handlers.onToken?.(data.content);
    else if (event === 'assistant_message') handlers.onAssistantMessage?.(data);
    else if (event === 'error') handlers.onError?.(data.message);
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        dispatch(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
      }
    }
  } catch (error) {
    if ((error as Error).name !== 'AbortError') throw error;
  }
}

// ---------------------------------------------------------------- auth

export interface AuthResult {
  token: string;
  user: User;
  /** Sign-up only: guest chats moved to the new account. */
  movedConversations?: number;
}

export const authApi = {
  async register(email: string, password: string, name?: string): Promise<AuthResult> {
    const res = await request('/auth/register', { method: 'POST', body: json({ email, password, name }) });
    return res.data;
  },
  async login(email: string, password: string): Promise<AuthResult> {
    const res = await request('/auth/login', { method: 'POST', body: json({ email, password }) });
    return res.data;
  },
  async guest(): Promise<AuthResult> {
    const res = await request('/auth/guest', { method: 'POST' });
    return res.data;
  },
  /** Sign in to the shared demo account (sample chats, reset when the server restarts). */
  async demo(): Promise<AuthResult> {
    const res = await request('/auth/demo', { method: 'POST' });
    return res.data;
  },
  async me(): Promise<User> {
    const res = await request('/auth/me');
    return res.data.user;
  },
  async updateProfile(name: string): Promise<User> {
    const res = await request('/auth/profile', { method: 'PUT', body: json({ name }) });
    return res.data.user;
  },
  /** Changes the password. The server revokes all other sessions and returns a new token for this one. */
  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    const res = await request('/auth/change-password', { method: 'POST', body: json({ currentPassword, newPassword }) });
    if (res.data?.token) tokenStore.set(res.data.token);
  },
  async setMemoryOptIn(memoryOptIn: boolean): Promise<void> {
    await request('/auth/memory-settings', { method: 'PUT', body: json({ memoryOptIn }) });
  },
  async deleteAccount(password: string): Promise<void> {
    await request('/auth/account', { method: 'DELETE', body: json({ password }) });
  },
  async exportData(): Promise<unknown> {
    const res = await request('/auth/export');
    return res.data;
  },
  async logout(): Promise<void> {
    await request('/auth/logout', { method: 'POST' }).catch(() => undefined);
  },
};

// ---------------------------------------------------------- conversations

export const conversationApi = {
  async list(): Promise<Conversation[]> {
    const res = await request('/conversations?limit=100');
    return res.data.data;
  },
  async create(title: string, usePreviousKnowledge: boolean): Promise<Conversation> {
    const res = await request('/conversations', { method: 'POST', body: json({ title, usePreviousKnowledge }) });
    return res.data;
  },
  /** Loads a conversation with every message (pages through the results). */
  async get(id: string): Promise<{ conversation: Conversation; messages: Message[] }> {
    let page = 1;
    let conversation: Conversation | null = null;
    const messages: Message[] = [];
    for (;;) {
      const res = await request(`/conversations/${id}?page=${page}&limit=500`);
      conversation = res.data.conversation;
      messages.push(...res.data.messages.data);
      if (!res.data.messages.pagination.hasNext) break;
      page += 1;
    }
    return { conversation: conversation as Conversation, messages };
  },
  async rename(id: string, title: string): Promise<void> {
    await request(`/conversations/${id}`, { method: 'PATCH', body: json({ title }) });
  },
  async remove(id: string): Promise<void> {
    await request(`/conversations/${id}`, { method: 'DELETE' });
  },
  stream(id: string, content: string, handlers: StreamHandlers<Message>, signal?: AbortSignal) {
    return streamMessage<Message>(`/conversations/${id}/messages`, content, handlers, signal);
  },
};

// ------------------------------------------------------------- sub-chats

export const subchatApi = {
  async create(params: {
    conversationId: string;
    parentMessageId: string;
    selectedText?: string;
  }): Promise<Subchat> {
    const res = await request('/subchats', {
      method: 'POST',
      body: json({
        conversationId: params.conversationId,
        parentMessageId: params.parentMessageId,
        contextMessage: params.selectedText || undefined,
      }),
    });
    return res.data;
  },
  async list(conversationId: string): Promise<Subchat[]> {
    const res = await request(`/subchats?conversationId=${conversationId}`);
    return res.data.subchats;
  },
  async get(id: string): Promise<{ subchat: Subchat; messages: SubchatMessage[] }> {
    const res = await request(`/subchats/${id}`);
    return res.data;
  },
  stream(id: string, content: string, handlers: StreamHandlers<SubchatMessage>, signal?: AbortSignal) {
    return streamMessage<SubchatMessage>(`/subchats/${id}/messages`, content, handlers, signal);
  },
  async merge(
    id: string,
    saveContext: boolean
  ): Promise<{ subchat: Subchat; summary: MergeSummary | null; contextSaved: boolean; memoryStored: boolean }> {
    const res = await request(`/subchats/${id}/merge`, { method: 'POST', body: json({ saveContext }) });
    return res.data;
  },
  async reopen(id: string): Promise<Subchat> {
    const res = await request(`/subchats/${id}/reopen`, { method: 'POST' });
    return res.data;
  },
  async discard(id: string): Promise<void> {
    await request(`/subchats/${id}`, { method: 'DELETE' });
  },
};

// ---------------------------------------------------------------- memory

export const memoryApi = {
  async list(): Promise<MemoryItem[]> {
    const res = await request('/memory/list?limit=50');
    return res.data.memories;
  },
  async remove(id: string): Promise<void> {
    await request(`/memory/${id}`, { method: 'DELETE' });
  },
};

// -------------------------------------------------------------- documents

export const documentApi = {
  async list(conversationId: string): Promise<DocumentInfo[]> {
    const res = await request(`/documents/list?conversationId=${conversationId}`);
    return res.data.documents ?? [];
  },
  /** One document; poll this after an upload until status is "ready" or "failed". */
  async get(documentId: string): Promise<DocumentInfo> {
    const res = await request(`/documents/${documentId}`);
    return res.data.document;
  },
  async remove(documentId: string): Promise<void> {
    await request(`/documents/${documentId}`, { method: 'DELETE' });
  },
  /**
   * Upload with progress reporting. Uses XHR because fetch has no upload progress.
   * The server answers 202 with status "processing"; the file is read in the background.
   */
  upload(
    conversationId: string,
    file: File,
    onProgress: (percent: number) => void
  ): Promise<DocumentInfo> {
    return new Promise((resolve, reject) => {
      const form = new FormData();
      form.append('file', file);
      form.append('conversationId', conversationId);

      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${API}/documents/upload`);
      const token = tokenStore.get();
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(Math.round((e.loaded * 100) / e.total));
      };
      xhr.onerror = () => reject(new ApiError('Cannot reach the server. Check that the backend is running.', 0));
      xhr.onload = () => {
        let body: { data?: { document?: DocumentInfo }; error?: { message?: string } } = {};
        try {
          body = JSON.parse(xhr.responseText);
        } catch {
          // non-JSON error body
        }
        const document = body.data?.document;
        if (xhr.status >= 200 && xhr.status < 300 && document) {
          resolve(document);
          return;
        }
        reject(new ApiError(body.error?.message || 'Upload failed', xhr.status));
      };
      xhr.send(form);
    });
  },
};

// -------------------------------------------------------------- voice

export const voiceApi = {
  async transcribe(wav: Blob): Promise<string> {
    const form = new FormData();
    form.append('audio', wav, 'speech.wav');
    let res: Response;
    try {
      res = await fetch(`${API}/ai/transcribe`, { method: 'POST', headers: authHeaders(), body: form });
    } catch {
      throw new ApiError('Cannot reach the server. Check that the backend is running.', 0);
    }
    if (!res.ok) throw await parseError(res);
    return (await res.json()).data.text as string;
  },
};
