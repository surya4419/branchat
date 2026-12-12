import { useState, useEffect, useRef, useCallback } from 'react';
import { Menu, FileText, Loader2 } from 'lucide-react';
import { BranChatMessageList } from './BranChatMessageList';
import { BranChatComposer } from './BranChatComposer';
import { BranChatSubChat } from './BranChatSubChat';
import { DocumentPanel } from './DocumentPanel';
import { FileUploadModal } from './FileUploadModal';
import { LoginModal } from '../LoginModal';
import { UserSettingsDropdown } from '../UserSettingsDropdown';
import { UserProfileModal } from '../Settings/UserProfileModal';
import { SecurityModal } from '../Settings/SecurityModal';
import { GeneralSettingsModal } from '../Settings/GeneralSettingsModal';
import { DeleteAccountModal } from '../Settings/DeleteAccountModal';
import { MemoryModal } from '../Settings/MemoryModal';
import { showToast } from '../Toast';
import { useAuth } from '../../contexts/AuthContext';
import { conversationApi, subchatApi } from '../../lib/api';
import type { PendingStart } from '../Layout/BranChatLayout';
import type { Conversation, Message, Subchat, SubchatMessage } from '../../types';

interface BranChatMainViewProps {
  conversationId?: string;
  /** Called when the conversation list should be reloaded (new title, new message, ...). */
  onConversationsChanged: () => void;
  onToggleLeftSidebar: () => void;
  /** Ask the layout to start a new chat (shows the previous-knowledge choice first). */
  onRequestNewChat: (start?: PendingStart) => void;
  /** Something to do as soon as the new chat opens. */
  pending: PendingStart | null;
  onPendingConsumed: () => void;
  justDeletedConversation?: boolean;
}

const nowIso = () => new Date().toISOString();
const errorText = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);

export function BranChatMainView({
  conversationId,
  onConversationsChanged,
  onToggleLeftSidebar,
  onRequestNewChat,
  pending,
  onPendingConsumed,
  justDeletedConversation = false,
}: BranChatMainViewProps) {
  const { user } = useAuth();
  const isGuest = !user || user.isGuest;

  // Conversation state
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [subchats, setSubchats] = useState<Subchat[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [sending, setSending] = useState(false);
  const activeIdRef = useRef<string | undefined>(undefined);
  const streamAbortRef = useRef<AbortController | null>(null);

  // Composer state
  const [followUpText, setFollowUpText] = useState('');
  const [selectedContext, setSelectedContext] = useState('');
  const [attachedDocs, setAttachedDocs] = useState<Array<{ id: string; filename: string }>>([]);

  // Sub-chat state
  const [activeSubchat, setActiveSubchat] = useState<Subchat | null>(null);
  const [subchatMessages, setSubchatMessages] = useState<SubchatMessage[]>([]);
  const [subchatBusy, setSubchatBusy] = useState(false);
  const [merging, setMerging] = useState(false);
  const subchatAbortRef = useRef<AbortController | null>(null);

  // Dialogs
  const [showLogin, setShowLogin] = useState(false);
  const [showProfile, setShowProfile] = useState(false);
  const [showSecurity, setShowSecurity] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showDelete, setShowDelete] = useState(false);
  const [showMemory, setShowMemory] = useState(false);
  const [showDocuments, setShowDocuments] = useState(false);
  const [showUpload, setShowUpload] = useState(false);

  const reloadSubchats = useCallback(async (id: string) => {
    try {
      const list = await subchatApi.list(id);
      if (activeIdRef.current === id) setSubchats(list);
    } catch {
      // Sub-chat cards are an enhancement. The chat itself still works without them.
    }
  }, []);

  // Load the conversation whenever the selection changes.
  useEffect(() => {
    activeIdRef.current = conversationId;
    streamAbortRef.current?.abort();
    subchatAbortRef.current?.abort();
    setSending(false);
    setMessages([]);
    setSubchats([]);
    setConversation(null);
    setActiveSubchat(null);
    setSubchatMessages([]);
    setAttachedDocs([]);
    setSelectedContext('');
    setFollowUpText('');
    setLoadError('');

    if (!conversationId) return;

    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const [loaded] = await Promise.all([conversationApi.get(conversationId), reloadSubchats(conversationId)]);
        if (cancelled) return;
        setConversation(loaded.conversation);
        setMessages(loaded.messages);
      } catch (error) {
        if (!cancelled) setLoadError(errorText(error, 'Could not load this conversation'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [conversationId, reloadSubchats]);

  // ------------------------------------------------------------- main chat

  const sendMessage = useCallback(
    async (content: string) => {
      const id = conversationId;
      if (!id || sending) return;

      const stamp = Date.now();
      const tempUserId = `tmp-user-${stamp}`;
      const tempAssistantId = `tmp-assistant-${stamp}`;
      const patch = (fn: (prev: Message[]) => Message[]) => {
        if (activeIdRef.current === id) setMessages(fn);
      };

      patch((prev) => [
        ...prev,
        { id: tempUserId, role: 'user', content, createdAt: nowIso() },
        { id: tempAssistantId, role: 'assistant', content: '', createdAt: nowIso(), streaming: true },
      ]);
      setSending(true);
      setAttachedDocs([]);

      const controller = new AbortController();
      streamAbortRef.current = controller;
      let failure: string | null = null;

      try {
        await conversationApi.stream(
          id,
          content,
          {
            onUserMessage: (saved) => patch((prev) => prev.map((m) => (m.id === tempUserId ? { ...saved } : m))),
            onToken: (token) =>
              patch((prev) => prev.map((m) => (m.id === tempAssistantId ? { ...m, content: m.content + token } : m))),
            onAssistantMessage: (saved) => {
              patch((prev) => prev.map((m) => (m.id === tempAssistantId ? { ...saved } : m)));
              const newTitle = saved.conversationTitle;
              if (newTitle && activeIdRef.current === id) {
                setConversation((c) => (c ? { ...c, title: newTitle } : c));
              }
            },
            onError: (message) => {
              failure = message;
            },
          },
          controller.signal
        );
      } catch (error) {
        failure = errorText(error, 'Failed to send the message');
      } finally {
        // Only runs for a reply that never completed (a completed one already replaced the placeholder).
        patch((prev) =>
          prev.map((m) =>
            m.id === tempAssistantId
              ? { ...m, streaming: false, error: failure ?? (m.content ? undefined : 'No response was received.') }
              : m
          )
        );
        if (activeIdRef.current === id) setSending(false);
        onConversationsChanged();
      }
    },
    [conversationId, sending, onConversationsChanged]
  );

  // Start-of-chat actions requested from the home screen.
  useEffect(() => {
    if (!pending || !conversationId || loading || !conversation) return;
    onPendingConsumed();
    if (pending.openUpload) setShowUpload(true);
    if (pending.message) void sendMessage(pending.message);
  }, [pending, conversationId, loading, conversation, onPendingConsumed, sendMessage]);

  const handleAskFollowUp = (_messageId: string, selectedText?: string) => {
    if (selectedText) {
      setSelectedContext(selectedText);
      setFollowUpText('');
    } else {
      setFollowUpText('Follow-up: ');
    }
  };

  // -------------------------------------------------------------- sub-chats

  const openSubchat = async (messageId: string, selectedText?: string) => {
    if (!conversationId) return;
    try {
      const created = await subchatApi.create({ conversationId, parentMessageId: messageId, selectedText });
      setSubchatMessages([]);
      setActiveSubchat(created);
    } catch (error) {
      showToast(errorText(error, 'Could not open a sub-chat'), 'error');
    }
  };

  const openExistingSubchat = async (id: string) => {
    try {
      const { subchat, messages: history } = await subchatApi.get(id);
      setSubchatMessages(history);
      setActiveSubchat(subchat);
    } catch (error) {
      showToast(errorText(error, 'Could not open the sub-chat'), 'error');
    }
  };

  const sendSubchatMessage = async (content: string) => {
    const current = activeSubchat;
    if (!current || subchatBusy) return;

    const stamp = Date.now();
    const tempUserId = `tmp-sub-user-${stamp}`;
    const tempAssistantId = `tmp-sub-assistant-${stamp}`;
    const patch = (fn: (prev: SubchatMessage[]) => SubchatMessage[]) => setSubchatMessages(fn);

    patch((prev) => [
      ...prev,
      { id: tempUserId, role: 'user', content, createdAt: nowIso() },
      { id: tempAssistantId, role: 'assistant', content: '', createdAt: nowIso(), streaming: true },
    ]);
    setSubchatBusy(true);

    const controller = new AbortController();
    subchatAbortRef.current = controller;
    let failure: string | null = null;

    try {
      await subchatApi.stream(
        current.id,
        content,
        {
          onUserMessage: (saved) => patch((prev) => prev.map((m) => (m.id === tempUserId ? { ...saved } : m))),
          onToken: (token) =>
            patch((prev) => prev.map((m) => (m.id === tempAssistantId ? { ...m, content: m.content + token } : m))),
          onAssistantMessage: (saved) => patch((prev) => prev.map((m) => (m.id === tempAssistantId ? { ...saved } : m))),
          onError: (message) => {
            failure = message;
          },
        },
        controller.signal
      );
    } catch (error) {
      failure = errorText(error, 'Failed to send the message');
    } finally {
      patch((prev) =>
        prev.map((m) =>
          m.id === tempAssistantId
            ? { ...m, streaming: false, error: failure ?? (m.content ? undefined : 'No response was received.') }
            : m
        )
      );
      setSubchatBusy(false);
      setActiveSubchat((s) => (s && s.id === current.id ? { ...s, messageCount: s.messageCount + 2 } : s));
    }
  };

  const closeSubchat = async () => {
    const current = activeSubchat;
    subchatAbortRef.current?.abort();
    setActiveSubchat(null);
    setSubchatMessages([]);
    setSubchatBusy(false);
    // A sub-chat nobody typed in leaves no trace.
    if (current && current.status === 'active' && subchatMessages.length === 0) {
      await subchatApi.discard(current.id).catch(() => undefined);
    }
    if (conversationId) await reloadSubchats(conversationId);
  };

  const mergeSubchat = async (saveContext: boolean) => {
    if (!activeSubchat || merging) return;
    setMerging(true);
    try {
      const result = await subchatApi.merge(activeSubchat.id, saveContext);
      showToast(
        saveContext
          ? result.memoryStored
            ? 'Sub-chat merged. Its context is now part of this chat and your memory.'
            : 'Sub-chat merged. Its context is now part of this chat.'
          : 'Sub-chat merged without saving context.',
        'success'
      );
      setActiveSubchat(null);
      setSubchatMessages([]);
      if (conversationId) await reloadSubchats(conversationId);
    } catch (error) {
      showToast(errorText(error, 'Failed to merge the sub-chat'), 'error');
    } finally {
      setMerging(false);
    }
  };

  const discardSubchat = async () => {
    if (!activeSubchat) return;
    if (subchatMessages.length > 0 && !window.confirm('Discard this sub-chat? Nothing from it will be kept.')) return;
    try {
      await subchatApi.discard(activeSubchat.id);
      showToast('Sub-chat discarded', 'info');
      setActiveSubchat(null);
      setSubchatMessages([]);
      if (conversationId) await reloadSubchats(conversationId);
    } catch (error) {
      showToast(errorText(error, 'Failed to discard the sub-chat'), 'error');
    }
  };

  const continueSubchat = async () => {
    if (!activeSubchat) return;
    try {
      setActiveSubchat(await subchatApi.reopen(activeSubchat.id));
    } catch (error) {
      showToast(errorText(error, 'Failed to reopen the sub-chat'), 'error');
    }
  };

  // ----------------------------------------------------------------- render

  const contextCount = subchats.filter((s) => s.status === 'resolved' && s.contextSaved).length;
  const parentMessage = activeSubchat ? messages.find((m) => m.id === activeSubchat.parentMessageId) ?? null : null;

  const composerNotice = user?.isDemo
    ? 'This is the shared demo account: other visitors can see these chats, and it resets when the server restarts.'
    : isGuest && !conversationId
      ? 'You are chatting as a guest. Your chats and memory are temporary; sign up to keep them.'
      : undefined;

  return (
    <div className="relative flex-1 flex flex-col h-full min-w-0 bg-white dark:bg-[#1a1a1a]">
      <div className="flex items-center justify-between px-6 py-3 bg-white dark:bg-[#1a1a1a]">
        <div className="flex items-center gap-4 min-w-0">
          <button
            onClick={onToggleLeftSidebar}
            className="p-2 rounded-full hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors md:hidden"
            aria-label="Open sidebar"
          >
            <Menu size={20} className="text-gray-600 dark:text-gray-400" />
          </button>

          <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100 truncate">{conversation?.title || 'BranChat'}</h1>

          {conversation && (
            <div className="flex items-center gap-2 flex-shrink-0">
              {contextCount > 0 && (
                <div
                  className="flex items-center gap-1 px-2 py-1 bg-blue-50 dark:bg-blue-900/20 text-blue-700 dark:text-blue-300 text-xs rounded-full"
                  title="Sub-chats merged into this chat with context"
                >
                  <div className="w-1.5 h-1.5 bg-blue-500 rounded-full"></div>
                  <span className="font-medium">+Context ({contextCount})</span>
                </div>
              )}
              {conversation.usePreviousKnowledge && (
                <div
                  className="flex items-center gap-1 px-2 py-1 bg-purple-50 dark:bg-purple-900/20 text-purple-700 dark:text-purple-300 text-xs rounded-full"
                  title="This chat uses your past conversations and memory"
                >
                  <div className="w-1.5 h-1.5 bg-purple-500 rounded-full"></div>
                  <span className="font-medium">+Memory</span>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 flex-shrink-0">
          {conversationId && (
            <button
              onClick={() => setShowDocuments(true)}
              className="p-2 rounded-full hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
              title="Documents in this chat"
              aria-label="Documents in this chat"
            >
              <FileText size={20} className="text-gray-600 dark:text-gray-400" />
            </button>
          )}
          <UserSettingsDropdown
            onSignIn={() => setShowLogin(true)}
            onOpenProfile={() => setShowProfile(true)}
            onOpenSecurity={() => setShowSecurity(true)}
            onOpenSettings={() => setShowSettings(true)}
            onOpenMemory={() => setShowMemory(true)}
            onDeleteAccount={() => setShowDelete(true)}
          />
        </div>
      </div>

      {conversationId ? (
        loading ? (
          <div className="flex-1 flex items-center justify-center">
            <Loader2 className="animate-spin text-gray-400" size={28} />
          </div>
        ) : loadError ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 text-center px-6">
            <p className="text-red-500">{loadError}</p>
            <button
              onClick={() => onRequestNewChat()}
              className="px-4 py-2 bg-[#1a73e8] hover:bg-[#1557b0] text-white rounded-full text-sm font-medium"
            >
              Start a new chat
            </button>
          </div>
        ) : (
          <>
            <div className="flex-1 overflow-y-auto">
              {messages.length === 0 ? (
                <div className="flex justify-center" style={{ paddingTop: '20vh' }}>
                  <div className="text-center max-w-2xl mx-auto px-8">
                    <h2 className="text-4xl font-normal text-gray-900 dark:text-gray-100 mb-4">
                      {conversation?.usePreviousKnowledge ? 'Using your previous knowledge' : 'A fresh start'}
                    </h2>
                    <p className="text-gray-600 dark:text-gray-400 text-lg">
                      {conversation?.usePreviousKnowledge
                        ? 'Answers here can draw on your past chats and memory.'
                        : 'Answers here are based only on this conversation.'}
                    </p>
                  </div>
                </div>
              ) : (
                <BranChatMessageList
                  messages={messages}
                  onAskFollowUp={handleAskFollowUp}
                  onOpenSubChat={openSubchat}
                  onOpenExistingSubChat={openExistingSubchat}
                  subchats={subchats}
                />
              )}
            </div>

            <BranChatComposer
              onSend={(text) => void sendMessage(text)}
              disabled={sending}
              initialValue={followUpText}
              selectedContext={selectedContext}
              onClearContext={() => {
                setSelectedContext('');
                setFollowUpText('');
              }}
              attachments={attachedDocs}
              onRemoveAttachment={(id) => setAttachedDocs((prev) => prev.filter((d) => d.id !== id))}
              onAttachRequest={() => setShowUpload(true)}
              placeholder={
                selectedContext
                  ? 'Ask a question about the selected text...'
                  : conversation?.usePreviousKnowledge
                    ? 'Message BranChat (using previous knowledge)...'
                    : 'Message BranChat...'
              }
            />
          </>
        )
      ) : (
        <div className="flex-1 flex flex-col justify-center items-center p-8">
          <div className="text-center max-w-2xl mx-auto w-full mb-8">
            {justDeletedConversation ? (
              <>
                <h2 className="text-2xl font-semibold text-gray-900 dark:text-gray-100 mb-2">Conversation deleted</h2>
                <p className="text-gray-600 dark:text-gray-400">Start a new one whenever you like.</p>
              </>
            ) : (
              <>
                <h2 className="text-5xl font-normal text-gray-900 dark:text-gray-100 mb-4">
                  Hello, {user?.name || user?.email?.split('@')[0] || 'there'}
                </h2>
                <p className="text-gray-600 dark:text-gray-400 text-lg">What can I help you with today?</p>
              </>
            )}
          </div>

          <div className="w-full max-w-3xl">
            <BranChatComposer
              onSend={(text) => onRequestNewChat({ message: text })}
              onAttachRequest={() => onRequestNewChat({ openUpload: true })}
              placeholder="Ask BranChat"
              notice={composerNotice}
            />
          </div>
        </div>
      )}

      {activeSubchat && (
        <BranChatSubChat
          subchat={activeSubchat}
          parentMessage={parentMessage}
          messages={subchatMessages}
          busy={subchatBusy}
          merging={merging}
          onClose={closeSubchat}
          onSend={(text) => void sendSubchatMessage(text)}
          onMerge={mergeSubchat}
          onDiscard={discardSubchat}
          onContinue={continueSubchat}
        />
      )}

      {conversationId && (
        <>
          <FileUploadModal
            isOpen={showUpload}
            onClose={() => setShowUpload(false)}
            onUploadComplete={(id, filename) => setAttachedDocs((prev) => [...prev, { id, filename }])}
            conversationId={conversationId}
          />
          <DocumentPanel isOpen={showDocuments} conversationId={conversationId} onClose={() => setShowDocuments(false)} />
        </>
      )}

      <LoginModal isOpen={showLogin} onClose={() => setShowLogin(false)} />
      <UserProfileModal isOpen={showProfile} onClose={() => setShowProfile(false)} />
      <SecurityModal isOpen={showSecurity} onClose={() => setShowSecurity(false)} />
      <GeneralSettingsModal isOpen={showSettings} onClose={() => setShowSettings(false)} />
      <DeleteAccountModal isOpen={showDelete} onClose={() => setShowDelete(false)} />
      <MemoryModal isOpen={showMemory} onClose={() => setShowMemory(false)} />
    </div>
  );
}
