import { useState, useEffect } from 'react';
import { useAuth } from '../../contexts/AuthContext';
import { authApi } from '../../lib/api';
import { showToast } from '../Toast';
import { Modal, inputClass, primaryButton, secondaryButton } from './Modal';

interface UserProfileModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export function UserProfileModal({ isOpen, onClose }: UserProfileModalProps) {
  const { user, refreshUser } = useAuth();
  const [name, setName] = useState(user?.name ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (isOpen) {
      setName(user?.name ?? '');
      setError('');
    }
  }, [isOpen, user?.name]);

  if (!isOpen) return null;

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await authApi.updateProfile(name.trim());
      await refreshUser();
      showToast('Profile updated');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update profile');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal title="Edit profile" onClose={onClose}>
      <div>
        <label htmlFor="profile-name" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
          Display name
        </label>
        <input id="profile-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} className={inputClass} />
      </div>
      <div>
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Email</label>
        <input value={user?.email ?? ''} disabled className={`${inputClass} opacity-60`} />
      </div>
      {error && <p className="text-sm text-red-500">{error}</p>}
      <div className="flex justify-end gap-2 pt-2">
        <button onClick={onClose} className={secondaryButton}>
          Cancel
        </button>
        <button onClick={save} disabled={saving || !name.trim()} className={primaryButton}>
          {saving ? 'Saving...' : 'Save'}
        </button>
      </div>
    </Modal>
  );
}
