import { useState } from 'react';
import { Download } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import { useTheme } from '../../contexts/ThemeContext';
import { authApi } from '../../lib/api';
import { showToast } from '../Toast';
import { Modal, secondaryButton } from './Modal';

interface GeneralSettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export function GeneralSettingsModal({ isOpen, onClose }: GeneralSettingsModalProps) {
  const { user, refreshUser } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [busy, setBusy] = useState(false);

  if (!isOpen) return null;
  const isGuest = !user || user.isGuest;
  const isDemo = !!user?.isDemo;
  // Guests and the shared demo always keep memory; only your own account can switch it off.
  const memoryLocked = isGuest || isDemo;

  const toggleMemory = async () => {
    setBusy(true);
    try {
      await authApi.setMemoryOptIn(!user?.memoryOptIn);
      await refreshUser();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to update setting', 'error');
    } finally {
      setBusy(false);
    }
  };

  const exportData = async () => {
    setBusy(true);
    try {
      const data = await authApi.exportData();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `branchat-export-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Export failed', 'error');
    } finally {
      setBusy(false);
    }
  };

  const Toggle = ({ on, onClick, disabled, label }: { on: boolean; onClick: () => void; disabled?: boolean; label: string }) => (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors disabled:opacity-50 ${on ? 'bg-blue-600' : 'bg-gray-300 dark:bg-gray-600'}`}
    >
      <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${on ? 'translate-x-6' : 'translate-x-1'}`} />
    </button>
  );

  return (
    <Modal title="Settings" onClose={onClose}>
      <div className="flex items-center justify-between">
        <div>
          <p className="text-sm font-medium text-gray-900 dark:text-gray-100">Dark mode</p>
          <p className="text-xs text-gray-500 dark:text-gray-400">Use the dark theme</p>
        </div>
        <Toggle on={theme === 'dark'} onClick={toggleTheme} label="Dark mode" />
      </div>

      <div className="flex items-center justify-between">
        <div className="pr-4">
          <p className="text-sm font-medium text-gray-900 dark:text-gray-100">Long-term memory</p>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {isGuest
              ? 'On for this guest session. Guest memory is deleted with the session; sign up to keep it.'
              : isDemo
                ? 'Always on in the shared demo account.'
                : 'Keep summaries of your chats and merged sub-chats, for use in chats that use previous knowledge.'}
          </p>
        </div>
        <Toggle on={memoryLocked || !!user?.memoryOptIn} onClick={toggleMemory} disabled={busy || memoryLocked} label="Long-term memory" />
      </div>

      <div className="pt-2 border-t border-gray-200 dark:border-gray-700">
        <p className="text-sm font-medium text-gray-900 dark:text-gray-100 mb-1">Your data</p>
        <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
          Download every conversation and sub-chat as a JSON file.
        </p>
        <button onClick={exportData} disabled={busy} className={`${secondaryButton} border border-gray-300 dark:border-gray-600 inline-flex items-center gap-2`}>
          <Download size={16} />
          Export my data
        </button>
      </div>
    </Modal>
  );
}
