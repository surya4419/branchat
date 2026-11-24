import { useState, useEffect, useCallback } from 'react';
import { BranChatSidebar } from './BranChatSidebar';
import { BranChatMainView } from '../Chat/BranChatMainView';
import { NewChatModal } from '../Chat/NewChatModal';
import { showToast } from '../Toast';
import { useAuth } from '../../contexts/AuthContext';
import { conversationApi } from '../../lib/api';
import type { Conversation } from '../../types';

/** What to do as soon as a newly created chat is ready. */
export interface PendingStart {
  message?: string;
  openUpload?: boolean;
}

export function BranChatLayout() {
  const { user } = useAuth();
  const userId = user?.id;
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [currentId, setCurrentId] = useState<string | undefined>();
  const [showNewChatModal, setShowNewChatModal] = useState(false);
  const [pending, setPending] = useState<PendingStart | null>(null);
  const [showMobileSidebar, setShowMobileSidebar] = useState(false);
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [justDeleted, setJustDeleted] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setConversations(await conversationApi.list());
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Could not load conversations', 'error');
    }
  }, []);

  // Start from a clean slate whenever the signed-in user (or guest session) changes.
  useEffect(() => {
    setCurrentId(undefined);
    setPending(null);
    setConversations([]);
    if (userId) void refresh();
  }, [userId, refresh]);

  const requestNewChat = (start?: PendingStart) => {
    setPending(start ?? null);
    setShowNewChatModal(true);
  };

  const createChat = async (usePreviousKnowledge: boolean) => {
    setShowNewChatModal(false);
    try {
      const conversation = await conversationApi.create(
        usePreviousKnowledge ? 'New Chat (Previous Knowledge)' : 'New Chat',
        usePreviousKnowledge
      );
      setJustDeleted(false);
      setCurrentId(conversation.id);
      setShowMobileSidebar(false);
      await refresh();
    } catch (error) {
      setPending(null);
      showToast(error instanceof Error ? error.message : 'Could not create the chat', 'error');
    }
  };

  const sidebar = (mobile: boolean) => (
    <BranChatSidebar
      conversations={conversations}
      currentConversationId={currentId}
      onSelectConversation={(id) => {
        setCurrentId(id);
        setPending(null);
        if (mobile) setShowMobileSidebar(false);
      }}
      onNewChat={() => {
        requestNewChat();
        if (mobile) setShowMobileSidebar(false);
      }}
      onConversationUpdated={refresh}
      onCurrentConversationDeleted={() => {
        setCurrentId(undefined);
        setJustDeleted(true);
      }}
      isCollapsed={mobile ? false : isCollapsed}
      onToggleSidebar={() => (mobile ? setShowMobileSidebar(false) : setIsCollapsed((c) => !c))}
    />
  );

  return (
    <div className="flex h-screen bg-white dark:bg-[#1a1a1a] text-gray-800 dark:text-gray-100">
      <div
        className={`hidden md:block bg-white dark:bg-[#1a1a1a] flex-shrink-0 transition-all duration-200 ${
          isCollapsed ? 'w-16' : 'w-[260px]'
        }`}
      >
        {sidebar(false)}
      </div>

      {showMobileSidebar && (
        <div className="md:hidden fixed inset-0 z-50 bg-black/50" onClick={() => setShowMobileSidebar(false)}>
          <div className="w-[260px] h-full bg-white dark:bg-[#1a1a1a]" onClick={(e) => e.stopPropagation()}>
            {sidebar(true)}
          </div>
        </div>
      )}

      <div className="flex-1 flex flex-col min-w-0">
        <BranChatMainView
          conversationId={currentId}
          onConversationsChanged={refresh}
          onToggleLeftSidebar={() => setShowMobileSidebar(true)}
          onRequestNewChat={requestNewChat}
          pending={currentId ? pending : null}
          onPendingConsumed={() => setPending(null)}
          justDeletedConversation={justDeleted}
        />
      </div>

      <NewChatModal
        isOpen={showNewChatModal}
        onClose={() => {
          setShowNewChatModal(false);
          setPending(null);
        }}
        onCreateChat={createChat}
      />
    </div>
  );
}
