import { useState } from 'react';
import { ArrowLeft, ChevronRight, Eye, CheckCircle, Trash2, GitMerge, MessageCircle } from 'lucide-react';
import { BranChatMessageList } from './BranChatMessageList';
import { BranChatComposer } from './BranChatComposer';
import type { Message, Subchat, SubchatMessage } from '../../types';

interface BranChatSubChatProps {
  subchat: Subchat;
  parentMessage: Message | null;
  messages: SubchatMessage[];
  /** A reply is being generated. */
  busy: boolean;
  /** A merge request is in flight. */
  merging: boolean;
  onClose: () => void;
  onSend: (content: string) => void;
  /** saveContext=true keeps the findings in the parent chat and memory. false closes the sub-chat without keeping them. */
  onMerge: (saveContext: boolean) => void;
  onDiscard: () => void;
  /** Reopen a merged sub-chat so it can be continued. */
  onContinue: () => void;
}

export function BranChatSubChat({
  subchat,
  parentMessage,
  messages,
  busy,
  merging,
  onClose,
  onSend,
  onMerge,
  onDiscard,
  onContinue,
}: BranChatSubChatProps) {
  const [showFullContext, setShowFullContext] = useState(false);
  const [selectedContext, setSelectedContext] = useState('');
  const [followUpText, setFollowUpText] = useState('');

  const isMerged = subchat.status === 'resolved';
  const parentContent = parentMessage?.content ?? '';
  const selectedText = subchat.selectedText;
  const title = `Sub-chat: ${(selectedText || parentContent || subchat.title).replace(/\s+/g, ' ').slice(0, 40)}${
    (selectedText || parentContent).length > 40 ? '...' : ''
  }`;

  const handleAskFollowUp = (_messageId: string, text?: string) => {
    if (text) {
      setSelectedContext(text);
      setFollowUpText('');
    } else {
      setFollowUpText('Follow-up: ');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} />

      <div className="relative w-full max-w-5xl h-[90vh] bg-white dark:bg-gray-900 rounded-2xl shadow-2xl border border-gray-200 dark:border-gray-700">
        <div className="flex flex-col h-full rounded-2xl overflow-hidden">
          <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800">
            <div className="flex items-center gap-3 min-w-0">
              <button
                onClick={onClose}
                className="flex items-center gap-2 px-3 py-2 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors text-gray-700 dark:text-gray-300 text-sm font-medium flex-shrink-0"
                title="Back to the main chat. An unmerged sub-chat stays available under its message."
              >
                <ArrowLeft size={16} />
                <span>Back to Chat</span>
              </button>
              <ChevronRight size={16} className="text-gray-400 dark:text-gray-500 flex-shrink-0" />
              <h2 className="text-gray-900 dark:text-white font-semibold text-lg truncate">{title}</h2>
              {isMerged && (
                <span className="px-2 py-1 bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 text-xs font-medium rounded-full flex-shrink-0">
                  Read-only
                </span>
              )}
            </div>

            {!isMerged && (
              <button
                onClick={onDiscard}
                disabled={merging || busy}
                className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors disabled:opacity-50"
                title="Discard this sub-chat. Nothing is added to the main chat or memory."
              >
                <Trash2 size={16} />
                Discard
              </button>
            )}
          </div>

          <div className="flex-1 overflow-y-auto bg-white dark:bg-gray-900">
            <div className="px-6 py-4 border-b border-gray-200 dark:border-gray-700 bg-blue-50 dark:bg-blue-900/10">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {selectedText && (
                  <div className="bg-white dark:bg-gray-800 rounded-xl p-4 border border-gray-200 dark:border-gray-600 shadow-sm">
                    <div className="flex items-center gap-2 mb-2">
                      <div className="w-2 h-2 bg-blue-500 rounded-full"></div>
                      <span className="text-sm font-semibold text-blue-600 dark:text-blue-400">Selected text</span>
                    </div>
                    <p className="text-sm text-gray-700 dark:text-gray-300 leading-relaxed line-clamp-4">
                      "{selectedText}"
                    </p>
                  </div>
                )}

                <div className="bg-white dark:bg-gray-800 rounded-xl p-4 border border-gray-200 dark:border-gray-600 shadow-sm">
                  <div className="flex items-center justify-between mb-2">
                    <div className="flex items-center gap-2">
                      <div className="w-2 h-2 bg-green-500 rounded-full"></div>
                      <span className="text-sm font-semibold text-green-600 dark:text-green-400">Message context</span>
                    </div>
                    {parentContent.length > 120 && (
                      <button
                        onClick={() => setShowFullContext(!showFullContext)}
                        className="text-sm text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors flex items-center gap-1"
                      >
                        <Eye size={14} />
                        {showFullContext ? 'Less' : 'More'}
                      </button>
                    )}
                  </div>
                  <p className="text-sm text-gray-700 dark:text-gray-300 leading-relaxed whitespace-pre-wrap">
                    {showFullContext || parentContent.length <= 120 ? parentContent : `${parentContent.slice(0, 120)}...`}
                  </p>
                </div>
              </div>
            </div>

            <div className="px-4 py-2">
              {messages.length === 0 ? (
                <p className="text-center text-sm text-gray-500 dark:text-gray-400 py-10">
                  Ask anything about the selected text. The main chat stays clean until you merge.
                </p>
              ) : (
                <BranChatMessageList messages={messages} onAskFollowUp={handleAskFollowUp} />
              )}
            </div>
          </div>

          {isMerged && (
            <div className="border-t border-gray-200 dark:border-gray-700 bg-green-50 dark:bg-green-900/10 px-6 py-4">
              <div className="max-w-4xl mx-auto">
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-3">
                    <CheckCircle size={20} className="text-green-600 dark:text-green-400" />
                    <h3 className="text-lg font-semibold text-gray-900 dark:text-white">
                      {subchat.contextSaved ? 'Merged with context' : 'Merged without context'}
                    </h3>
                  </div>
                  <button
                    onClick={onContinue}
                    disabled={merging}
                    className="flex items-center gap-2 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-all text-sm font-medium shadow-md disabled:opacity-50"
                  >
                    <MessageCircle size={16} />
                    Continue chat
                  </button>
                </div>
                <div className="bg-white dark:bg-gray-800 rounded-xl p-4 border border-gray-200 dark:border-gray-600 shadow-sm">
                  <p className="text-sm text-gray-700 dark:text-gray-300 leading-relaxed whitespace-pre-wrap">
                    {subchat.contextSaved
                      ? subchat.summary
                      : 'This sub-chat was closed without saving context, so the main chat does not know about it.'}
                  </p>
                </div>
              </div>
            </div>
          )}

          {!isMerged && (
            <>
              <div className="bg-gray-50 dark:bg-gray-800">
                <BranChatComposer
                  onSend={onSend}
                  disabled={busy || merging}
                  initialValue={followUpText}
                  selectedContext={selectedContext}
                  onClearContext={() => {
                    setSelectedContext('');
                    setFollowUpText('');
                  }}
                  placeholder={selectedContext ? 'Ask a question about the selected text...' : 'Ask about the selected text...'}
                />
              </div>

              {messages.length > 0 && (
                <div className="bg-gray-50 dark:bg-gray-800 px-6 pb-4 -mt-2">
                  <div className="max-w-4xl mx-auto flex flex-col sm:flex-row sm:justify-end gap-3">
                    <button
                      onClick={() => onMerge(false)}
                      disabled={merging || busy}
                      className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-all disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium shadow-sm"
                      title="Close the sub-chat and continue. The main chat and memory will not keep anything from it."
                    >
                      <GitMerge size={16} />
                      Merge &amp; continue without context
                    </button>
                    <button
                      onClick={() => onMerge(true)}
                      disabled={merging || busy}
                      className="flex items-center justify-center gap-2 px-6 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white transition-all disabled:opacity-50 disabled:cursor-not-allowed text-sm font-medium shadow-lg"
                      title="Summarise the sub-chat and add it to the main chat's context and to your memory."
                    >
                      {merging ? (
                        <>
                          <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                          Merging...
                        </>
                      ) : (
                        <>
                          <GitMerge size={16} />
                          Merge &amp; continue with context
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}

          {merging && (
            <div className="absolute inset-0 bg-white/90 dark:bg-gray-900/90 backdrop-blur-sm flex items-center justify-center z-50 rounded-2xl">
              <div className="flex flex-col items-center gap-4">
                <div className="w-12 h-12 border-4 border-blue-200 border-t-blue-600 rounded-full animate-spin"></div>
                <p className="text-sm text-gray-600 dark:text-gray-300">Merging sub-chat...</p>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
