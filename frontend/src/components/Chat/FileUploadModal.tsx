import { useState, useCallback } from 'react';
import { useDropzone, FileRejection } from 'react-dropzone';
import { X, Upload, File, CheckCircle, AlertCircle, Loader } from 'lucide-react';
import { documentApi } from '../../lib/api';

interface FileUploadModalProps {
  isOpen: boolean;
  onClose: () => void;
  onUploadComplete: (documentId: string, filename: string) => void;
  conversationId: string;
}

interface UploadedFile {
  key: string;
  file: File;
  status: 'uploading' | 'success' | 'error';
  progress: number;
  error?: string;
}

export function FileUploadModal({ isOpen, onClose, onUploadComplete, conversationId }: FileUploadModalProps) {
  const [files, setFiles] = useState<UploadedFile[]>([]);
  const [rejections, setRejections] = useState<string[]>([]);

  const update = (key: string, patch: Partial<UploadedFile>) =>
    setFiles((prev) => prev.map((f) => (f.key === key ? { ...f, ...patch } : f)));

  const uploadFile = useCallback(
    async (entry: UploadedFile) => {
      try {
        const doc = await documentApi.upload(conversationId, entry.file, (progress) =>
          update(entry.key, { progress })
        );
        update(entry.key, { status: 'success', progress: 100 });
        onUploadComplete(doc.id, entry.file.name);
      } catch (error) {
        update(entry.key, {
          status: 'error',
          error: error instanceof Error ? error.message : 'Upload failed',
        });
      }
    },
    [conversationId, onUploadComplete]
  );

  const onDrop = useCallback(
    (accepted: File[], rejected: FileRejection[]) => {
      setRejections(rejected.map((r) => `${r.file.name}: ${r.errors[0]?.message ?? 'not accepted'}`));
      const entries: UploadedFile[] = accepted.map((file) => ({
        key: `${file.name}-${file.size}-${Date.now()}-${Math.random()}`,
        file,
        status: 'uploading',
        progress: 0,
      }));
      setFiles((prev) => [...prev, ...entries]);
      entries.forEach((entry) => void uploadFile(entry));
    },
    [uploadFile]
  );

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: {
      'application/pdf': ['.pdf'],
      'image/*': ['.jpg', '.jpeg', '.png', '.gif', '.bmp'],
    },
    maxSize: 10 * 1024 * 1024,
    multiple: true,
  });

  const isUploading = files.some((f) => f.status === 'uploading');

  const handleClose = () => {
    if (isUploading) return;
    setFiles([]);
    setRejections([]);
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-[#1a1a1a] rounded-2xl shadow-2xl max-w-2xl w-full max-h-[80vh] overflow-hidden flex flex-col">
        <div className="flex items-center justify-between p-6 border-b border-gray-200 dark:border-gray-700">
          <h2 className="text-xl font-semibold text-gray-900 dark:text-gray-100">Upload Documents</h2>
          <button
            onClick={handleClose}
            disabled={isUploading}
            className="p-2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors disabled:opacity-50"
            aria-label="Close"
          >
            <X size={20} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          <div
            {...getRootProps()}
            className={`border-2 border-dashed rounded-xl p-8 text-center cursor-pointer transition-colors ${
              isDragActive
                ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20'
                : 'border-gray-300 dark:border-gray-600 hover:border-gray-400 dark:hover:border-gray-500'
            }`}
          >
            <input {...getInputProps()} />
            <Upload className="mx-auto mb-4 text-gray-400" size={48} />
            <p className="text-gray-700 dark:text-gray-300 mb-2">
              {isDragActive ? 'Drop files here...' : 'Drag & drop files here, or click to select'}
            </p>
            <p className="text-sm text-gray-500 dark:text-gray-400">
              Supports PDF and images (JPG, PNG, GIF, BMP) up to 10MB
            </p>
          </div>

          {rejections.length > 0 && (
            <div className="mt-4 text-sm text-red-500 space-y-1">
              {rejections.map((r) => (
                <p key={r}>{r}</p>
              ))}
            </div>
          )}

          {files.length > 0 && (
            <div className="mt-6 space-y-3">
              {files.map((entry) => (
                <div key={entry.key} className="flex items-center gap-3 p-4 bg-gray-50 dark:bg-[#2a2a2a] rounded-lg">
                  <File className="text-gray-400 flex-shrink-0" size={20} />

                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">{entry.file.name}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {(entry.file.size / 1024 / 1024).toFixed(2)} MB
                      {entry.status === 'uploading' && entry.progress >= 100 && ' - extracting text...'}
                    </p>

                    {entry.status === 'uploading' && (
                      <div className="mt-2 w-full bg-gray-200 dark:bg-gray-700 rounded-full h-1.5">
                        <div
                          className="bg-blue-500 h-1.5 rounded-full transition-all"
                          style={{ width: `${entry.progress}%` }}
                        />
                      </div>
                    )}

                    {entry.status === 'error' && entry.error && (
                      <p className="mt-1 text-xs text-red-500">{entry.error}</p>
                    )}
                  </div>

                  <div className="flex-shrink-0">
                    {entry.status === 'uploading' && <Loader className="text-blue-500 animate-spin" size={20} />}
                    {entry.status === 'success' && <CheckCircle className="text-green-500" size={20} />}
                    {entry.status === 'error' && <AlertCircle className="text-red-500" size={20} />}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {files.length > 0 && (
          <div className="p-6 border-t border-gray-200 dark:border-gray-700 flex justify-between items-center">
            <p className="text-sm text-gray-600 dark:text-gray-400">
              {files.filter((f) => f.status === 'success').length} of {files.length} uploaded
            </p>
            <button
              onClick={handleClose}
              disabled={isUploading}
              className="px-4 py-2 bg-blue-500 text-white rounded-lg hover:bg-blue-600 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isUploading ? 'Processing...' : 'Done'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
