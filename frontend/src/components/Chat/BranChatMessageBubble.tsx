import { useState, useRef, useEffect } from 'react';
import { Copy, Check, MessageSquarePlus, GitBranch, ChevronDown, ChevronUp, Brain, Quote, AlertCircle } from 'lucide-react';
import type { Message, SubchatMessage, Subchat } from '../../types';
import { MarkdownRenderer } from './MarkdownRenderer';
import { SubChatSummaryCard } from './SubChatSummaryCard';

type AnyMessage = Message | SubchatMessage;

interface BranChatMessageBubbleProps {
  message: AnyMessage;
  onAskFollowUp: (messageId: string, selectedText?: string) => void;
  /** When omitted, branching into a sub-chat is not offered (for example inside a sub-chat). */
  onOpenSubChat?: (messageId: string, selectedText?: string) => void;
  onOpenExistingSubChat?: (subchatId: string) => void;
  subchats?: Subchat[];
  isLast?: boolean;
}

const QUOTED_QUESTION = /^Regarding: "([\s\S]*?)"\n\nQuestion: ([\s\S]*)$/;

const Logo = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" className="text-blue-500">
    <path d="M12 2L2 7L12 12L22 7L12 2Z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M2 17L12 22L22 17" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M2 12L12 17L22 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export function BranChatMessageBubble({
  message,
  onAskFollowUp,
  onOpenSubChat,
  onOpenExistingSubChat,
  subchats = [],
  isLast = false,
}: BranChatMessageBubbleProps) {
  const [copied, setCopied] = useState(false);
  const [selectedText, setSelectedText] = useState('');
  const [showTextActions, setShowTextActions] = useState(false);
  const [actionPosition, setActionPosition] = useState({ x: 0, y: 0 });
  const [isCollapsed, setIsCollapsed] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const actionsRef = useRef<HTMLDivElement>(null);

  const isUser = message.role === 'user';
  const memoryCount = !isUser && 'metadata' in message ? message.metadata?.memoryCount ?? 0 : 0;

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (actionsRef.current && !actionsRef.current.contains(event.target as Node)) {
        setShowTextActions(false);
      }
    };

    const handleSelectionChange = () => {
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        setShowTextActions(false);
        return;
      }
      const range = selection.getRangeAt(0);
      const text = selection.toString().trim();
      if (!text || !contentRef.current || !contentRef.current.contains(range.commonAncestorContainer)) return;

      setSelectedText(text);
      // The popup is position: fixed, so it uses viewport coordinates.
      const rect = range.getBoundingClientRect();
      const popupWidth = 192;
      let x = rect.left + rect.width / 2 - popupWidth / 2;
      x = Math.max(5, Math.min(x, window.innerWidth - popupWidth - 5));
      const y = rect.bottom > window.innerHeight - 110 ? rect.top - 90 : rect.bottom + 8;
      setActionPosition({ x, y });
      setShowTextActions(true);
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('selectionchange', handleSelectionChange);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('selectionchange', handleSelectionChange);
    };
  }, []);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(message.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const closeSelection = () => {
    setShowTextActions(false);
    window.getSelection()?.removeAllRanges();
  };

  const shouldShowCollapse = message.content.length > 1500;
  const displayContent =
    shouldShowCollapse && isCollapsed ? `${message.content.substring(0, 700)}...` : message.content;
  const quoted = isUser ? QUOTED_QUESTION.exec(message.content) : null;

  return (
    <div className={`group relative ${isLast ? 'pb-8' : ''} transition-colors`}>
      <div className="py-6">
        {isUser ? (
          <div className="flex justify-end px-4">
            <div className="max-w-[min(42rem,calc(100vw-8rem))]">
              <div className="bg-gray-100 dark:bg-gray-700 rounded-2xl px-4 py-3 text-gray-900 dark:text-gray-100 leading-7 break-words">
                {quoted ? (
                  <>
                    <div className="flex items-start gap-2 mb-2 pb-2 border-b border-gray-300/60 dark:border-gray-500/60 text-sm text-gray-600 dark:text-gray-300">
                      <Quote size={14} className="mt-1 flex-shrink-0" />
                      <span className="italic line-clamp-2 whitespace-pre-wrap">{quoted[1]}</span>
                    </div>
                    <span className="whitespace-pre-wrap">{quoted[2]}</span>
                  </>
                ) : (
                  <span className="whitespace-pre-wrap">{displayContent}</span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="max-w-4xl mx-auto px-4">
            <div className="flex gap-3">
              <div className="flex-shrink-0 mt-1">
                <div className="w-6 h-6 flex items-center justify-center">
                  <Logo />
                </div>
              </div>

              <div className="flex-1 min-w-0">
                <div className="prose dark:prose-invert max-w-none bg-white dark:bg-[#1a1a1a]">
                  <div ref={contentRef} className="text-gray-900 dark:text-gray-100 leading-7">
                    {message.content ? (
                      <MarkdownRenderer content={displayContent} />
                    ) : message.streaming ? (
                      <div className="flex items-center gap-1 loading-dots py-2">
                        <div className="w-2 h-2 bg-gray-500 dark:bg-gray-400 rounded-full dot"></div>
                        <div className="w-2 h-2 bg-gray-500 dark:bg-gray-400 rounded-full dot"></div>
                        <div className="w-2 h-2 bg-gray-500 dark:bg-gray-400 rounded-full dot"></div>
                      </div>
                    ) : null}
                  </div>

                  {message.error && (
                    <div className="mt-2 flex items-start gap-2 text-sm text-red-600 dark:text-red-400">
                      <AlertCircle size={16} className="mt-0.5 flex-shrink-0" />
                      <span>{message.error}</span>
                    </div>
                  )}

                  {shouldShowCollapse && !message.streaming && (
                    <button
                      onClick={() => setIsCollapsed(!isCollapsed)}
                      className="flex items-center gap-1 mt-2 text-sm text-gray-600 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200 transition-colors"
                    >
                      {isCollapsed ? (
                        <>
                          <ChevronDown size={14} /> Show more
                        </>
                      ) : (
                        <>
                          <ChevronUp size={14} /> Show less
                        </>
                      )}
                    </button>
                  )}

                  {memoryCount > 0 && (
                    <div
                      className="mt-2 inline-flex items-center gap-1 px-2 py-0.5 bg-purple-50 dark:bg-purple-900/20 text-purple-700 dark:text-purple-300 text-xs rounded-full"
                      title="This answer drew on your earlier conversations and memory"
                    >
                      <Brain size={12} />
                      Used past knowledge
                    </div>
                  )}

                  {subchats.map((subchat) => (
                    <SubChatSummaryCard key={subchat.id} subchat={subchat} onClick={(id) => onOpenExistingSubChat?.(id)} />
                  ))}
                </div>
              </div>

              {!message.streaming && (
                <div className="flex-shrink-0 flex items-start gap-1 opacity-0 group-hover:opacity-100 transition-opacity duration-200 hover:opacity-100">
                  <button
                    onClick={handleCopy}
                    className="p-1.5 rounded hover:bg-gray-200 dark:hover:bg-gray-600 transition-colors focus:outline-none focus:ring-2 focus:ring-gray-300 dark:focus:ring-gray-500"
                    title="Copy message"
                    aria-label="Copy message to clipboard"
                  >
                    {copied ? (
                      <Check size={16} className="text-green-600 dark:text-green-400" />
                    ) : (
                      <Copy size={16} className="text-gray-500 dark:text-gray-400" />
                    )}
                  </button>
                  {onOpenSubChat && (
                    <button
                      onClick={() => onOpenSubChat(message.id)}
                      className="p-1.5 rounded hover:bg-gray-200 dark:hover:bg-gray-600 transition-colors focus:outline-none focus:ring-2 focus:ring-gray-300 dark:focus:ring-gray-500"
                      title="Open a sub-chat about this message"
                      aria-label="Open sub-chat for this message"
                    >
                      <GitBranch size={16} className="text-gray-500 dark:text-gray-400" />
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {showTextActions && !isUser && (
        <div
          ref={actionsRef}
          className="fixed bg-white dark:bg-[#2f2f2f] border border-gray-200 dark:border-gray-600 rounded-lg shadow-lg z-50 py-1 min-w-[180px]"
          style={{ left: `${actionPosition.x}px`, top: `${actionPosition.y}px` }}
        >
          <button
            onClick={() => {
              onAskFollowUp(message.id, selectedText);
              closeSelection();
            }}
            className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-600 transition-colors text-left whitespace-nowrap rounded-md"
            title="Ask a follow-up question about the selected text"
          >
            <MessageSquarePlus size={14} className="flex-shrink-0" />
            <span className="truncate">Ask follow-up</span>
          </button>
          {onOpenSubChat && (
            <button
              onClick={() => {
                onOpenSubChat(message.id, selectedText);
                closeSelection();
              }}
              className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-600 transition-colors text-left whitespace-nowrap rounded-md"
              title="Explore the selected text in a sub-chat"
            >
              <GitBranch size={14} className="flex-shrink-0" />
              <span className="truncate">Create sub chat</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
