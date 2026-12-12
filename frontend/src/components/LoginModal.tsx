import { useState } from 'react';
import { useAuth } from '../contexts/AuthContext';
import { showToast } from './Toast';

interface LoginModalProps {
  isOpen: boolean;
  onClose: () => void;
  requireLogin?: boolean;
}

export function LoginModal({ isOpen, onClose, requireLogin = false }: LoginModalProps) {
  const [isSignUp, setIsSignUp] = useState(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const { user, signIn, signUp, startDemo } = useAuth();
  const isGuest = !user || user.isGuest;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);

    const result = isSignUp
      ? await signUp(email, password, name)
      : await signIn(email, password);
    if (result.error) {
      setError(result.error.message);
    } else {
      const moved: number = (result as { movedConversations?: number }).movedConversations ?? 0;
      if (moved > 0) showToast(`Your ${moved} guest ${moved === 1 ? 'chat was' : 'chats were'} saved to your account`, 'success');
      resetForm();
      onClose();
    }
    setLoading(false);
  };

  const handleDemo = async () => {
    setError('');
    setLoading(true);
    const { error } = await startDemo();
    setLoading(false);
    if (error) {
      setError(error.message);
      return;
    }
    resetForm();
    onClose();
  };

  const resetForm = () => {
    setEmail('');
    setPassword('');
    setName('');
    setError('');
    setIsSignUp(false);
  };

  const handleClose = () => {
    if (requireLogin) {
      // Don't allow closing if login is required
      return;
    }
    resetForm();
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop */}
      <div 
        className="absolute inset-0 bg-black/50 backdrop-blur-sm"
        onClick={handleClose}
      />
      
      {/* Modal */}
      <div className="relative bg-white dark:bg-[#343541] rounded-lg shadow-xl w-full max-w-md mx-4 p-6">
        {/* Close Button - hide if login is required */}
        {!requireLogin && (
          <button
            onClick={handleClose}
            className="absolute top-4 right-4 text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
          >
            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        )}

        {/* Header */}
        <div className="text-center mb-6">
          <h2 className="text-2xl font-semibold text-gray-900 dark:text-white mb-2">
            {requireLogin ? 'Sign in required' : (isSignUp ? 'Create your account' : 'Welcome back')}
          </h2>
          <p className="text-gray-600 dark:text-gray-400">
            {requireLogin ? 'Sign in or create an account to keep your chats, memory and documents' : (isSignUp ? 'Sign up to get started' : 'Sign in to continue')}
          </p>
        </div>

        {/* Form */}
        <form onSubmit={handleSubmit} className="space-y-4">
          {isSignUp && (
            <div>
              <label htmlFor="name" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                Name (optional)
              </label>
              <input
                id="name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md bg-white dark:bg-[#40414f] text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#10a37f] focus:border-transparent"
              />
            </div>
          )}

          <div>
            <label htmlFor="email" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              Email address
            </label>
            <input
              id="email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md bg-white dark:bg-[#40414f] text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#10a37f] focus:border-transparent"
            />
          </div>

          <div>
            <label htmlFor="password" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              Password
            </label>
            <input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={8}
              className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md bg-white dark:bg-[#40414f] text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#10a37f] focus:border-transparent"
            />
          </div>

          {error && (
            <div className="text-red-600 dark:text-red-400 text-sm">{error}</div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full bg-blue-600 hover:bg-blue-700 text-white font-medium py-2.5 rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {loading ? 'Loading...' : isSignUp ? 'Sign up' : 'Sign in'}
          </button>
        </form>

        <div className="mt-6 space-y-4">
          <div className="text-center">
            <button
              type="button"
              onClick={() => setIsSignUp(!isSignUp)}
              className="text-sm text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300"
            >
              {isSignUp ? 'Already have an account? Sign in' : "Don't have an account? Sign up"}
            </button>
          </div>
          {isSignUp && isGuest && (
            <p className="text-xs text-center text-gray-500 dark:text-gray-400">Your guest chats and memory will be saved to the new account.</p>
          )}
          <div className="pt-4 border-t border-gray-200 dark:border-gray-700 text-center">
            <button
              type="button"
              onClick={handleDemo}
              disabled={loading}
              className="w-full border border-gray-300 dark:border-gray-600 text-gray-800 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-[#40414f] font-medium py-2.5 rounded-md transition-colors disabled:opacity-50"
            >
              Try the demo account
            </button>
            <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
              Sample chats with a merged sub-chat and long-term memory. Shared with other visitors.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}