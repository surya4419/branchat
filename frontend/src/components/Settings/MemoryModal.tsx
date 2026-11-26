import { useEffect, useState, useCallback } from 'react';
import { X, Brain, Trash2, Loader2 } from 'lucide-react';
import { memoryApi } from '../../lib/api';
import { showToast } from '../Toast';
import type { MemoryItem } from '../../types';

interface MemoryModalProps {
  isOpen: boolean;
  onClose: () => void;
}

/** Shows what BranChat remembers (summaries of chats and merged sub-chats) and lets the user delete entries. */
export function MemoryModal({ isOpen, onClose }: MemoryModalProps) {
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setMemories(await memoryApi.list());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load memories');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) void load();
  }, [isOpen, load]);

  const remove = async (memory: MemoryItem) => {
    try {
      await memoryApi.remove(memory.id);
      setMemories((prev) => prev.filter((m) => m.id !== memory.id));
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to delete memory', 'error');
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-gray-800 rounded-lg shadow-xl w-full max-w-2xl max-h-[85vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between p-6 border-b border-gray-200 dark:border-gray-700">
          <div className="flex items-center gap-2">
            <Brain size={20} className="text-purple-500" />
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Memory</h2>
          </div>
          <button onClick={onClose} className="p-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors" aria-label="Close">
            <X size={20} className="text-gray-500 dark:text-gray-400" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-3">
          <p className="text-sm text-gray-600 dark:text-gray-400">
            BranChat keeps a summary of each chat you have, and of every sub-chat you merge with context, including decisions and
            artifacts. Chats started with "Use previous knowledge" can draw on these.
          </p>

          {loading && (
            <div className="flex justify-center py-8">
              <Loader2 className="animate-spin text-gray-400" size={24} />
            </div>
          )}
          {error && <p className="text-sm text-red-500">{error}</p>}
          {!loading && !error && memories.length === 0 && (
            <p className="text-center text-sm text-gray-500 dark:text-gray-400 py-8">
              Nothing remembered yet. Memories appear after a few messages in a chat, or when you merge a sub-chat with context.
            </p>
          )}

          {memories.map((memory) => (
            <div key={memory.id} className="p-4 bg-gray-50 dark:bg-gray-900/40 rounded-lg border border-gray-200 dark:border-gray-700">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="px-1.5 py-0.5 text-[10px] uppercase tracking-wide rounded bg-gray-200 dark:bg-gray-700 text-gray-600 dark:text-gray-300 flex-shrink-0">
                      {memory.kind === 'conversation' ? 'Chat' : 'Sub-chat'}
                    </span>
                    {memory.title && (
                      <p className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">{memory.title}</p>
                    )}
                  </div>
                  {memory.kind === 'subchat' && memory.conversationTitle && (
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5 truncate">From the chat "{memory.conversationTitle}"</p>
                  )}
                  <p className="text-sm text-gray-700 dark:text-gray-300 mt-1 whitespace-pre-wrap">{memory.summary}</p>
                  {memory.actions.length > 0 && (
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
                      <span className="font-medium">Decisions:</span> {memory.actions.join('; ')}
                    </p>
                  )}
                  {memory.artifacts.length > 0 && (
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                      <span className="font-medium">Artifacts:</span> {memory.artifacts.join('; ')}
                    </p>
                  )}
                  {memory.keywords.length > 0 && (
                    <div className="flex flex-wrap gap-1 mt-2">
                      {memory.keywords.map((k) => (
                        <span key={k} className="px-2 py-0.5 text-[11px] rounded-full bg-purple-50 dark:bg-purple-900/20 text-purple-700 dark:text-purple-300">
                          {k}
                        </span>
                      ))}
                    </div>
                  )}
                  <p className="text-[11px] text-gray-400 mt-2">{new Date(memory.createdAt).toLocaleString()}</p>
                </div>
                <button
                  onClick={() => remove(memory)}
                  className="p-1.5 text-gray-400 hover:text-red-500 transition-colors flex-shrink-0"
                  title="Forget this"
                >
                  <Trash2 size={16} />
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
