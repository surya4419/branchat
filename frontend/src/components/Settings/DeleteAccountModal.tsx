import { useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { authApi } from '../../lib/api';
import { useAuth } from '../../contexts/AuthContext';
import { showToast } from '../Toast';
import { Modal, inputClass, secondaryButton } from './Modal';

interface DeleteAccountModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export function DeleteAccountModal({ isOpen, onClose }: DeleteAccountModalProps) {
  const { signOut } = useAuth();
  const [password, setPassword] = useState('');
  const [confirmText, setConfirmText] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');

  if (!isOpen) return null;

  const close = () => {
    setPassword('');
    setConfirmText('');
    setError('');
    onClose();
  };

  const remove = async () => {
    setDeleting(true);
    setError('');
    try {
      await authApi.deleteAccount(password);
      showToast('Account deleted', 'info');
      await signOut();
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete account');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Modal title="Delete account" onClose={close}>
      <div className="flex gap-3 p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg">
        <AlertTriangle className="text-red-500 flex-shrink-0 mt-0.5" size={18} />
        <p className="text-sm text-red-700 dark:text-red-300">
          This permanently deletes your account, conversations, sub-chats, uploaded documents and memory. It cannot be undone.
        </p>
      </div>
      <div>
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Password</label>
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" className={inputClass} />
      </div>
      <div>
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
          Type <span className="font-mono">DELETE</span> to confirm
        </label>
        <input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} className={inputClass} />
      </div>
      {error && <p className="text-sm text-red-500">{error}</p>}
      <div className="flex justify-end gap-2 pt-2">
        <button onClick={close} className={secondaryButton}>
          Cancel
        </button>
        <button
          onClick={remove}
          disabled={deleting || !password || confirmText !== 'DELETE'}
          className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white rounded-md text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {deleting ? 'Deleting...' : 'Delete account'}
        </button>
      </div>
    </Modal>
  );
}
