import { X, Sparkles, Brain } from 'lucide-react';

interface NewChatModalProps {
  isOpen: boolean;
  /** Dismiss without creating a chat. */
  onClose: () => void;
  /** The user picked an option. true = answer using past conversations and memory, false = fresh. */
  onCreateChat: (usePreviousKnowledge: boolean) => void;
}

export function NewChatModal({ isOpen, onClose, onCreateChat }: NewChatModalProps) {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50" onClick={onClose}>
      <div
        className="bg-white dark:bg-[#2f2f2f] rounded-lg shadow-xl max-w-md w-full"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Start a new chat"
      >
        <div className="flex items-center justify-between p-4 border-b border-gray-200 dark:border-gray-600">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Start a new chat</h2>
          <button
            onClick={onClose}
            className="p-1 rounded hover:bg-gray-100 dark:hover:bg-gray-600 transition-colors"
            aria-label="Close"
          >
            <X size={16} className="text-gray-500 dark:text-gray-400" />
          </button>
        </div>

        <div className="p-4 space-y-3">
          <p className="text-gray-600 dark:text-gray-400 text-sm">
            How should BranChat answer in this chat?
          </p>

          <button
            onClick={() => onCreateChat(true)}
            className="w-full text-left p-4 rounded-lg border border-gray-200 dark:border-gray-600 hover:border-purple-400 dark:hover:border-purple-500 hover:bg-purple-50/50 dark:hover:bg-purple-900/10 transition-colors"
          >
            <div className="flex items-start gap-3">
              <Brain size={20} className="text-purple-500 mt-0.5 flex-shrink-0" />
              <div>
                <div className="font-medium text-gray-900 dark:text-white">Use previous knowledge</div>
                <div className="text-sm text-gray-600 dark:text-gray-400 mt-1">
                  Answers also draw on your past conversations, merged sub-chat summaries and long-term memory.
                </div>
              </div>
            </div>
          </button>

          <button
            onClick={() => onCreateChat(false)}
            className="w-full text-left p-4 rounded-lg border border-gray-200 dark:border-gray-600 hover:border-blue-400 dark:hover:border-blue-500 hover:bg-blue-50/50 dark:hover:bg-blue-900/10 transition-colors"
          >
            <div className="flex items-start gap-3">
              <Sparkles size={20} className="text-blue-500 mt-0.5 flex-shrink-0" />
              <div>
                <div className="font-medium text-gray-900 dark:text-white">Start fresh</div>
                <div className="text-sm text-gray-600 dark:text-gray-400 mt-1">
                  Answers are based only on what you ask here, with no reference to earlier chats.
                </div>
              </div>
            </div>
          </button>
        </div>
      </div>
    </div>
  );
}
