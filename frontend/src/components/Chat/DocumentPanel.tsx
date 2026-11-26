import { useState, useEffect, useCallback } from 'react';
import { File, Trash2, RefreshCw, FileText, X, Loader, AlertCircle } from 'lucide-react';
import { documentApi } from '../../lib/api';
import { showToast } from '../Toast';
import type { DocumentInfo } from '../../types';

interface DocumentPanelProps {
  isOpen: boolean;
  conversationId: string;
  onClose: () => void;
}

const formatSize = (chars: number) => (chars < 1000 ? `${chars} chars` : `${(chars / 1000).toFixed(1)}k chars`);

/** Lists the documents uploaded to a conversation and lets the user delete them. */
export function DocumentPanel({ isOpen, conversationId, onClose }: DocumentPanelProps) {
  const [documents, setDocuments] = useState<DocumentInfo[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setIsLoading(true);
    setError('');
    try {
      setDocuments(await documentApi.list(conversationId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load documents');
    } finally {
      setIsLoading(false);
    }
  }, [conversationId]);

  useEffect(() => {
    if (isOpen) void load();
  }, [isOpen, load]);

  // While a file is still being read in the background, refresh its status every few seconds.
  const anyProcessing = documents.some((d) => d.status === 'processing');
  useEffect(() => {
    if (!isOpen || !anyProcessing) return;
    const timer = window.setInterval(() => {
      documentApi
        .list(conversationId)
        .then(setDocuments)
        .catch(() => undefined);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [isOpen, anyProcessing, conversationId]);

  const handleDelete = async (doc: DocumentInfo) => {
    if (!window.confirm(`Delete "${doc.filename}"?`)) return;
    try {
      await documentApi.remove(doc.id);
      setDocuments((prev) => prev.filter((d) => d.id !== doc.id));
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to delete document', 'error');
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-[#1a1a1a] rounded-2xl shadow-2xl w-full max-w-lg max-h-[80vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-4 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <FileText size={20} className="text-gray-600 dark:text-gray-400" />
            <h3 className="font-semibold text-gray-900 dark:text-gray-100">Documents</h3>
            <span className="text-sm text-gray-500 dark:text-gray-400">({documents.length})</span>
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={load}
              disabled={isLoading}
              className="p-2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors disabled:opacity-50"
              title="Refresh"
            >
              <RefreshCw size={18} className={isLoading ? 'animate-spin' : ''} />
            </button>
            <button
              onClick={onClose}
              className="p-2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
              aria-label="Close"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {error && (
            <div className="p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg text-red-600 dark:text-red-400 text-sm mb-4">
              {error}
            </div>
          )}

          {documents.length === 0 && !isLoading ? (
            <div className="text-center py-8 text-gray-500 dark:text-gray-400">
              <File size={48} className="mx-auto mb-3 opacity-50" />
              <p className="text-sm">No documents uploaded to this chat yet</p>
              <p className="text-xs mt-1">Use the paperclip in the message box to upload one</p>
            </div>
          ) : (
            <div className="space-y-2">
              {documents.map((doc) => (
                <div
                  key={doc.id}
                  className="p-3 bg-gray-50 dark:bg-[#2a2a2a] rounded-lg hover:bg-gray-100 dark:hover:bg-[#333] transition-colors group"
                >
                  <div className="flex items-start gap-3">
                    <File className="text-gray-400 flex-shrink-0 mt-0.5" size={18} />
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">{doc.filename}</p>
                      {doc.status === 'processing' ? (
                        <p className="mt-1 text-xs text-blue-500 flex items-center gap-1">
                          <Loader size={12} className="animate-spin" /> Reading the file...
                        </p>
                      ) : doc.status === 'failed' ? (
                        <p className="mt-1 text-xs text-red-500 flex items-center gap-1">
                          <AlertCircle size={12} /> {doc.error || 'The file could not be processed.'}
                        </p>
                      ) : (
                        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                          {doc.fileType.replace('.', '').toUpperCase()}{doc.pageCount ? ` · ${doc.pageCount} ${doc.pageCount === 1 ? 'page' : 'pages'}` : ''} · {doc.totalChunks} chunks · {formatSize(doc.textLength)}{doc.hasOverview ? ' · overview' : ''}
                        </p>
                      )}
                      <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">
                        {new Date(doc.processedAt).toLocaleString()}
                      </p>
                    </div>
                    <button
                      onClick={() => handleDelete(doc)}
                      className="p-1.5 text-gray-400 hover:text-red-500 dark:hover:text-red-400 transition-colors"
                      title="Delete document"
                    >
                      <Trash2 size={16} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="p-4 border-t border-gray-200 dark:border-gray-700">
          <p className="text-xs text-gray-500 dark:text-gray-400 text-center">
            Documents are searched automatically when you ask questions in this chat.
          </p>
        </div>
      </div>
    </div>
  );
}
