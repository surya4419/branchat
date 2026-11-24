import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Conversation, Message, Subchat } from '../types';

const api = vi.hoisted(() => ({
  conversationApi: {
    list: vi.fn(),
    create: vi.fn(),
    get: vi.fn(),
    rename: vi.fn(),
    remove: vi.fn(),
    stream: vi.fn(),
  },
  subchatApi: {
    create: vi.fn(),
    list: vi.fn(),
    get: vi.fn(),
    stream: vi.fn(),
    merge: vi.fn(),
    reopen: vi.fn(),
    discard: vi.fn(),
  },
  memoryApi: { list: vi.fn(), remove: vi.fn() },
  documentApi: { list: vi.fn(), remove: vi.fn(), upload: vi.fn() },
  voiceApi: { transcribe: vi.fn() },
  authApi: {},
  tokenStore: { get: () => 'token', set: vi.fn(), clear: vi.fn() },
}));

vi.mock('../lib/api', () => ({ ...api, ApiError: class ApiError extends Error {} }));
vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'u1', name: 'Ann', email: 'ann@example.com', isGuest: false, memoryOptIn: true },
    loading: false,
    signOut: vi.fn(),
    signIn: vi.fn(),
    signUp: vi.fn(),
    refreshUser: vi.fn(),
  }),
}));

import { ThemeProvider } from '../contexts/ThemeContext';
import { BranChatLayout } from '../components/Layout/BranChatLayout';
import { Toast } from '../components/Toast';

interface TestHandlers {
  onUserMessage?: (message: Record<string, unknown>) => void;
  onToken?: (token: string) => void;
  onAssistantMessage?: (message: Record<string, unknown>) => void;
  onError?: (message: string) => void;
}

const conv = (over: Partial<Conversation> = {}): Conversation => ({
  id: 'c1',
  title: 'Kubernetes chat',
  usePreviousKnowledge: false,
  messageCount: 2,
  lastMessageAt: '2026-01-01T00:00:00Z',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

const history: Message[] = [
  { id: 'm1', role: 'user', content: 'Explain Kubernetes', createdAt: '2026-01-01T00:00:00Z' },
  { id: 'm2', role: 'assistant', content: 'Kubernetes schedules pods onto worker nodes.', createdAt: '2026-01-01T00:00:01Z' },
];

const subchat = (over: Partial<Subchat> = {}): Subchat => ({
  id: 's1',
  conversationId: 'c1',
  parentMessageId: 'm2',
  selectedText: 'schedules pods',
  title: 'schedules pods',
  status: 'active',
  summary: '',
  contextSaved: false,
  messageCount: 0,
  createdAt: '2026-01-01T00:00:02Z',
  resolvedAt: null,
  ...over,
});

function renderApp() {
  return render(
    <ThemeProvider>
      <BranChatLayout />
      <Toast />
    </ThemeProvider>
  );
}

function selectText(container: HTMLElement, text: string) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let node: Node | null = walker.nextNode();
  while (node && !(node.textContent ?? '').includes(text)) node = walker.nextNode();
  if (!node) throw new Error(`text not found: ${text}`);
  const start = (node.textContent as string).indexOf(text);
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, start + text.length);
  const selection = window.getSelection() as Selection;
  selection.removeAllRanges();
  selection.addRange(range);
  act(() => {
    document.dispatchEvent(new Event('selectionchange'));
  });
}

/** Make conversationApi.stream behave like the server: user message, tokens, final assistant message. */
function replyWith(text: string, title?: string) {
  api.conversationApi.stream.mockImplementation(async (_id: string, content: string, handlers: TestHandlers) => {
    handlers.onUserMessage?.({ id: `u-${content}`, role: 'user', content, createdAt: '2026-01-01T00:01:00Z' });
    for (const word of text.split(' ')) handlers.onToken?.(`${word} `);
    handlers.onAssistantMessage?.({ id: `a-${content}`, role: 'assistant', content: text, createdAt: '2026-01-01T00:01:01Z', conversationTitle: title });
  });
}

beforeEach(() => {
  Object.values(api.conversationApi).forEach((f) => f.mockReset());
  Object.values(api.subchatApi).forEach((f) => f.mockReset());
  api.conversationApi.list.mockResolvedValue([]);
  api.subchatApi.list.mockResolvedValue([]);
  api.documentApi.list.mockResolvedValue([]);
});

describe('starting a chat', () => {
  it('asks whether to use previous knowledge, then creates the chat and streams the answer', async () => {
    const user = userEvent.setup();
    api.conversationApi.create.mockResolvedValue(conv({ id: 'c9', title: 'New Chat (Previous Knowledge)', usePreviousKnowledge: true, messageCount: 0 }));
    api.conversationApi.get.mockResolvedValue({ conversation: conv({ id: 'c9', title: 'New Chat (Previous Knowledge)', usePreviousKnowledge: true, messageCount: 0 }), messages: [] });
    replyWith('TCP is a reliable transport protocol.', 'What is TCP?');

    renderApp();
    const box = await screen.findByPlaceholderText('Ask BranChat');
    await user.type(box, 'What is TCP?{Enter}');

    expect(await screen.findByText('Use previous knowledge')).toBeTruthy();
    expect(screen.getByText('Start fresh')).toBeTruthy();
    expect(api.conversationApi.create).not.toHaveBeenCalled();

    await user.click(screen.getByText('Use previous knowledge'));

    await waitFor(() => expect(api.conversationApi.create).toHaveBeenCalledWith('New Chat (Previous Knowledge)', true));
    expect(await screen.findByText('TCP is a reliable transport protocol.')).toBeTruthy();
    expect(api.conversationApi.stream).toHaveBeenCalledTimes(1);
    expect(api.conversationApi.stream.mock.calls[0][1]).toBe('What is TCP?');
    // The header shows the memory badge and the server-generated title.
    expect(await screen.findByText('+Memory')).toBeTruthy();
    expect(await screen.findByRole('heading', { name: 'What is TCP?' })).toBeTruthy();
  });

  it('creates a fresh chat when "Start fresh" is chosen', async () => {
    const user = userEvent.setup();
    api.conversationApi.create.mockResolvedValue(conv({ id: 'c8', title: 'New Chat', messageCount: 0 }));
    api.conversationApi.get.mockResolvedValue({ conversation: conv({ id: 'c8', title: 'New Chat', messageCount: 0 }), messages: [] });
    replyWith('Hello there.');

    renderApp();
    await user.type(await screen.findByPlaceholderText('Ask BranChat'), 'Hi{Enter}');
    await user.click(await screen.findByText('Start fresh'));

    await waitFor(() => expect(api.conversationApi.create).toHaveBeenCalledWith('New Chat', false));
    expect(await screen.findByText('Hello there.')).toBeTruthy();
    expect(screen.queryByText('+Memory')).toBeNull();
  });

  it('shows an error under the reply when the model fails', async () => {
    const user = userEvent.setup();
    api.conversationApi.list.mockResolvedValue([conv()]);
    api.conversationApi.get.mockResolvedValue({ conversation: conv(), messages: history });
    api.conversationApi.stream.mockImplementation(async (_id: string, content: string, handlers: TestHandlers) => {
      handlers.onUserMessage?.({ id: 'u-x', role: 'user', content, createdAt: '2026-01-01T00:01:00Z' });
      handlers.onError?.('simulated model failure');
    });

    renderApp();
    await user.click(await screen.findByText('Kubernetes chat'));
    await screen.findByText('Kubernetes schedules pods onto worker nodes.');
    await user.type(screen.getByPlaceholderText('Message BranChat...'), 'next question{Enter}');

    expect(await screen.findByText('simulated model failure')).toBeTruthy();
  });
});

describe('sub-chats', () => {
  async function openConversation(existingSubchats: Subchat[] = []) {
    const user = userEvent.setup();
    api.subchatApi.list.mockResolvedValue(existingSubchats);
    api.conversationApi.list.mockResolvedValue([conv()]);
    api.conversationApi.get.mockResolvedValue({ conversation: conv(), messages: history });
    renderApp();
    await user.click(await screen.findByText('Kubernetes chat'));
    const answer = await screen.findByText('Kubernetes schedules pods onto worker nodes.');
    return { user, answer };
  }

  async function branchFromSelection() {
    const { user, answer } = await openConversation();
    api.subchatApi.create.mockResolvedValue(subchat());
    api.subchatApi.stream.mockImplementation(async (_id: string, content: string, handlers: TestHandlers) => {
      handlers.onUserMessage?.({ id: 'su1', role: 'user', content, createdAt: '2026-01-01T00:02:00Z' });
      handlers.onToken?.('The scheduler ');
      handlers.onToken?.('picks a node.');
      handlers.onAssistantMessage?.({ id: 'sa1', role: 'assistant', content: 'The scheduler picks a node.', createdAt: '2026-01-01T00:02:01Z' });
    });

    selectText(answer, 'schedules pods');
    await user.click(await screen.findByText('Create sub chat'));
    await screen.findByText('Selected text');
    return user;
  }

  it('branches from selected text, answers inside the sub-chat and keeps the main chat unchanged', async () => {
    const user = await branchFromSelection();

    expect(api.subchatApi.create).toHaveBeenCalledWith({
      conversationId: 'c1',
      parentMessageId: 'm2',
      selectedText: 'schedules pods',
    });

    await user.type(screen.getByPlaceholderText('Ask about the selected text...'), 'How does it pick a node?{Enter}');
    expect(await screen.findByText('The scheduler picks a node.')).toBeTruthy();
    expect(api.subchatApi.stream).toHaveBeenCalledWith('s1', 'How does it pick a node?', expect.any(Object), expect.anything());
    // The question went to the sub-chat endpoint, not the main chat.
    expect(api.conversationApi.stream).not.toHaveBeenCalled();
  });

  it('merges WITH context when the primary merge button is used', async () => {
    const user = await branchFromSelection();
    await user.type(screen.getByPlaceholderText('Ask about the selected text...'), 'How does it pick a node?{Enter}');
    await screen.findByText('The scheduler picks a node.');

    api.subchatApi.merge.mockResolvedValue({ subchat: subchat({ status: 'resolved', contextSaved: true, summary: 'Scheduler picks nodes.', messageCount: 2 }), summary: null, contextSaved: true, memoryStored: true });
    api.subchatApi.list.mockResolvedValue([subchat({ status: 'resolved', contextSaved: true, summary: 'Scheduler picks nodes.', messageCount: 2, resolvedAt: '2026-01-01T00:03:00Z' })]);

    await user.click(screen.getByRole('button', { name: /Merge & continue with context/ }));

    await waitFor(() => expect(api.subchatApi.merge).toHaveBeenCalledWith('s1', true));
    expect(await screen.findByText(/context is now part of this chat and your memory/)).toBeTruthy();
    // Panel closes and the main chat shows the merged card and the context badge.
    await waitFor(() => expect(screen.queryByText('Selected text')).toBeNull());
    expect(await screen.findByText('Sub-chat merged · context saved')).toBeTruthy();
    expect(screen.getByText('+Context (1)')).toBeTruthy();
  });

  it('merges WITHOUT context when the secondary merge button is used', async () => {
    const user = await branchFromSelection();
    await user.type(screen.getByPlaceholderText('Ask about the selected text...'), 'How does it pick a node?{Enter}');
    await screen.findByText('The scheduler picks a node.');

    api.subchatApi.merge.mockResolvedValue({ subchat: subchat({ status: 'resolved', contextSaved: false, messageCount: 2 }), summary: null, contextSaved: false, memoryStored: false });
    api.subchatApi.list.mockResolvedValue([subchat({ status: 'resolved', contextSaved: false, messageCount: 2, resolvedAt: '2026-01-01T00:03:00Z' })]);

    await user.click(screen.getByRole('button', { name: /Merge & continue without context/ }));

    await waitFor(() => expect(api.subchatApi.merge).toHaveBeenCalledWith('s1', false));
    expect(await screen.findByText('Sub-chat merged without saving context.')).toBeTruthy();
    expect(await screen.findByText('Sub-chat merged · context not saved')).toBeTruthy();
    expect(screen.queryByText(/\+Context/)).toBeNull();
  });

  it('reopens a merged sub-chat read-only and lets the user continue it', async () => {
    const merged = subchat({ status: 'resolved', contextSaved: true, summary: 'Scheduler picks nodes.', messageCount: 2, resolvedAt: '2026-01-01T00:03:00Z' });
    const { user } = await openConversation([merged]);
    const card = await screen.findByText('Sub-chat merged · context saved');

    api.subchatApi.get.mockResolvedValue({
      subchat: merged,
      messages: [
        { id: 'su1', role: 'user', content: 'How does it pick a node?', createdAt: '2026-01-01T00:02:00Z' },
        { id: 'sa1', role: 'assistant', content: 'The scheduler picks a node.', createdAt: '2026-01-01T00:02:01Z' },
      ],
    });
    await user.click(card);

    expect(await screen.findByText('Merged with context')).toBeTruthy();
    expect(screen.getByText('Read-only')).toBeTruthy();
    expect(screen.getByText('Scheduler picks nodes.')).toBeTruthy();
    expect(screen.queryByPlaceholderText('Ask about the selected text...')).toBeNull();

    api.subchatApi.reopen.mockResolvedValue({ ...merged, status: 'active' });
    await user.click(screen.getByRole('button', { name: /Continue chat/ }));

    await waitFor(() => expect(api.subchatApi.reopen).toHaveBeenCalledWith('s1'));
    expect(await screen.findByPlaceholderText('Ask about the selected text...')).toBeTruthy();
  });

  it('discards an empty sub-chat automatically when the user goes back', async () => {
    const { user, answer } = await openConversation();
    api.subchatApi.create.mockResolvedValue(subchat());
    api.subchatApi.discard.mockResolvedValue(undefined);

    selectText(answer, 'schedules pods');
    await user.click(await screen.findByText('Create sub chat'));
    await screen.findByText('Selected text');
    await user.click(screen.getByRole('button', { name: /Back to Chat/ }));

    await waitFor(() => expect(api.subchatApi.discard).toHaveBeenCalledWith('s1'));
    await waitFor(() => expect(screen.queryByText('Selected text')).toBeNull());
  });

  it('quotes selected text when asking a follow-up in the main chat', async () => {
    const { user, answer } = await openConversation();
    replyWith('Sure, here is more detail.');

    selectText(answer, 'worker nodes');
    await user.click(await screen.findByText('Ask follow-up'));
    expect(await screen.findByText('Selected text:')).toBeTruthy();

    await user.type(screen.getByPlaceholderText('Ask a question about the selected text...'), 'what is a node?{Enter}');
    await waitFor(() => expect(api.conversationApi.stream).toHaveBeenCalled());
    expect(api.conversationApi.stream.mock.calls[0][1]).toBe('Regarding: "worker nodes"\n\nQuestion: what is a node?');
    // The quote is rendered as a quote block in the user's bubble, not as raw text.
    const bubble = (await screen.findByText('what is a node?')).closest('div') as HTMLElement;
    expect(within(bubble).getByText('worker nodes')).toBeTruthy();
  });
});
