import { useState } from 'react';
import { authApi } from '../../lib/api';
import { showToast } from '../Toast';
import { Modal, inputClass, primaryButton, secondaryButton } from './Modal';

interface SecurityModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export function SecurityModal({ isOpen, onClose }: SecurityModalProps) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  if (!isOpen) return null;

  const close = () => {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setError('');
    onClose();
  };

  const save = async () => {
    setError('');
    if (newPassword.length < 8) {
      setError('The new password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('The new passwords do not match.');
      return;
    }
    setSaving(true);
    try {
      await authApi.changePassword(currentPassword, newPassword);
      showToast('Password changed. Other devices have been signed out.');
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to change password');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="Change password" onClose={close}>
      {[
        ['Current password', currentPassword, setCurrentPassword, 'current-password'],
        ['New password', newPassword, setNewPassword, 'new-password'],
        ['Confirm new password', confirmPassword, setConfirmPassword, 'new-password'],
      ].map(([label, value, setter, autoComplete]) => (
        <div key={label as string}>
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{label as string}</label>
          <input
            type="password"
            value={value as string}
            autoComplete={autoComplete as string}
            onChange={(e) => (setter as (v: string) => void)(e.target.value)}
            className={inputClass}
          />
        </div>
      ))}
      {error && <p className="text-sm text-red-500">{error}</p>}
      <div className="flex justify-end gap-2 pt-2">
        <button onClick={close} className={secondaryButton}>
          Cancel
        </button>
        <button onClick={save} disabled={saving || !currentPassword || !newPassword} className={primaryButton}>
          {saving ? 'Saving...' : 'Change password'}
        </button>
      </div>
    </Modal>
  );
}
