import { useState, useRef, useEffect, ReactNode } from 'react';
import { User, Settings, Trash2, LogOut, LogIn, ChevronDown, Edit3, Shield, Moon, Sun, Brain } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';
import { useTheme } from '../contexts/ThemeContext';

interface UserSettingsDropdownProps {
  onSignIn: () => void;
  onOpenSettings: () => void;
  onOpenProfile: () => void;
  onOpenSecurity: () => void;
  onOpenMemory: () => void;
  onDeleteAccount: () => void;
}

interface ItemProps {
  icon: ReactNode;
  title: string;
  subtitle: string;
  onClick: () => void;
  danger?: boolean;
}

function MenuItem({ icon, title, subtitle, onClick, danger }: ItemProps) {
  return (
    <button
      onClick={onClick}
      className={`w-full flex items-center gap-3 px-4 py-2 text-sm transition-colors ${
        danger
          ? 'text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20'
          : 'text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
      }`}
    >
      {icon}
      <div className="text-left">
        <div>{title}</div>
        <div className={`text-xs ${danger ? 'text-red-500 dark:text-red-400' : 'text-gray-500 dark:text-gray-400'}`}>{subtitle}</div>
      </div>
    </button>
  );
}

export function UserSettingsDropdown({
  onSignIn,
  onOpenSettings,
  onOpenProfile,
  onOpenSecurity,
  onOpenMemory,
  onDeleteAccount,
}: UserSettingsDropdownProps) {
  const { user, signOut } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [isOpen, setIsOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) setIsOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const isGuest = !user || user.isGuest;
  const isDemo = !!user?.isDemo;
  const run = (action: () => void | Promise<void>) => async () => {
    setIsOpen(false);
    await action();
  };

  const displayName = user?.name || (isGuest ? 'Guest' : 'User');
  const subtitle = isGuest ? 'Guest session' : isDemo ? 'Shared demo account' : user?.email || '';

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        onClick={() => setIsOpen(!isOpen)}
        className="flex items-center gap-2 px-3 py-2 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
        aria-label="User menu"
      >
        <div className="w-8 h-8 bg-gray-200 dark:bg-gray-600 rounded-full flex items-center justify-center">
          <User size={16} className="text-gray-600 dark:text-gray-300" />
        </div>
        <div className="hidden sm:block text-left">
          <div className="text-sm font-medium text-gray-900 dark:text-gray-100">{displayName}</div>
          <div className="text-xs text-gray-500 dark:text-gray-400">{subtitle}</div>
        </div>
        <ChevronDown size={16} className={`text-gray-500 dark:text-gray-400 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
      </button>

      {isOpen && (
        <div className="absolute right-0 top-full mt-2 w-64 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg z-50">
          <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-700">
            <div className="text-sm font-medium text-gray-900 dark:text-gray-100 truncate">{displayName}</div>
            <div className="text-xs text-gray-500 dark:text-gray-400 truncate">{subtitle}</div>
            {isGuest && (
              <div className="text-xs text-orange-600 dark:text-orange-400 mt-1">
                Guest chats and memory are temporary. Sign up to keep them.
              </div>
            )}
            {isDemo && (
              <div className="text-xs text-orange-600 dark:text-orange-400 mt-1">
                Other visitors can see these chats. It resets when the server restarts.
              </div>
            )}
          </div>

          <div className="py-2">
            {isGuest || isDemo ? (
              <>
                <MenuItem
                  icon={<LogIn size={16} />}
                  title="Sign in or sign up"
                  subtitle={isDemo ? 'Get your own private account' : 'Keep your chats and memory'}
                  onClick={run(onSignIn)}
                />
                <MenuItem icon={<Brain size={16} />} title="Memory" subtitle="What BranChat remembers" onClick={run(onOpenMemory)} />
                <div className="border-t border-gray-200 dark:border-gray-700 my-2"></div>
              </>
            ) : (
              <>
                <MenuItem icon={<Edit3 size={16} />} title="Edit profile" subtitle="Display name" onClick={run(onOpenProfile)} />
                <MenuItem icon={<Shield size={16} />} title="Security" subtitle="Change password" onClick={run(onOpenSecurity)} />
                <MenuItem icon={<Brain size={16} />} title="Memory" subtitle="What BranChat remembers" onClick={run(onOpenMemory)} />
                <div className="border-t border-gray-200 dark:border-gray-700 my-2"></div>
              </>
            )}

            <MenuItem icon={<Settings size={16} />} title="Settings" subtitle="Memory preference, data export" onClick={run(onOpenSettings)} />
            <MenuItem
              icon={theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
              title={theme === 'dark' ? 'Light mode' : 'Dark mode'}
              subtitle="Switch theme"
              onClick={run(toggleTheme)}
            />

            <div className="border-t border-gray-200 dark:border-gray-700 my-2"></div>

            {!isGuest && !isDemo && (
              <MenuItem
                icon={<Trash2 size={16} />}
                title="Delete account"
                subtitle="Permanently delete your account and data"
                onClick={run(onDeleteAccount)}
                danger
              />
            )}
            <MenuItem
              icon={<LogOut size={16} />}
              title={isGuest ? 'End session' : isDemo ? 'Leave the demo' : 'Sign out'}
              subtitle={isGuest ? 'Start a new guest session' : isDemo ? 'Continue as a guest' : 'Sign out of your account'}
              onClick={run(signOut)}
            />
          </div>
        </div>
      )}
    </div>
  );
}
