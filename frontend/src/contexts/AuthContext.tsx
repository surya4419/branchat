import { createContext, useContext, useEffect, useState, useCallback, ReactNode } from 'react';
import { authApi, tokenStore } from '../lib/api';
import type { User } from '../types';

interface AuthContextType {
  user: User | null;
  loading: boolean;
  /** Sign up. A guest's chats and memories move to the new account (`movedConversations`). */
  signUp: (email: string, password: string, name?: string) => Promise<{ error: { message: string } | null; movedConversations?: number }>;
  signIn: (email: string, password: string) => Promise<{ error: { message: string } | null }>;
  signOut: () => Promise<void>;
  /** Sign in to the shared demo account. */
  startDemo: () => Promise<{ error: { message: string } | null }>;
  /** Re-read the current user from the server (after profile or memory setting changes). */
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}

const errorMessage = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);

/**
 * The server reports every guest as id "guest". Use the unique id inside the token
 * instead, so the UI can tell one guest session from the next.
 */
function withSessionId(user: User, token: string | null): User {
  if (!user.isGuest || !token) return user;
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return { ...user, id: payload.userId ?? user.id };
  } catch {
    return user;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  /** Start an anonymous guest session so the app is usable immediately. */
  const startGuestSession = useCallback(async () => {
    try {
      const { token, user: guest } = await authApi.guest();
      tokenStore.set(token);
      setUser(withSessionId({ ...guest, isGuest: true }, token));
    } catch {
      // Guest mode may be disabled on the server. The sign-in prompt covers that case.
      tokenStore.clear();
      setUser(null);
    }
  }, []);

  useEffect(() => {
    // Tokens written by older versions of the app are no longer used.
    localStorage.removeItem('token');
    localStorage.removeItem('guestToken');

    const init = async () => {
      try {
        if (tokenStore.get()) {
          try {
            setUser(withSessionId(await authApi.me(), tokenStore.get()));
            return;
          } catch (error) {
            const status = (error as { status?: number }).status;
            // Keep the token when the server is merely unreachable.
            if (status !== 401 && status !== 403) {
              throw error;
            }
            tokenStore.clear();
          }
        }
        await startGuestSession();
      } catch {
        setUser(null);
      } finally {
        setLoading(false);
      }
    };
    init();
  }, [startGuestSession]);

  const signUp: AuthContextType['signUp'] = async (email, password, name) => {
    try {
      // The current guest token is sent with this request, so the guest's chats move to the account.
      const { token, user: created, movedConversations } = await authApi.register(email, password, name);
      tokenStore.set(token);
      setUser(created);
      return { error: null, movedConversations };
    } catch (error) {
      return { error: { message: errorMessage(error, 'Registration failed') } };
    }
  };

  const signIn: AuthContextType['signIn'] = async (email, password) => {
    try {
      const { token, user: found } = await authApi.login(email, password);
      tokenStore.set(token);
      setUser(found);
      return { error: null };
    } catch (error) {
      return { error: { message: errorMessage(error, 'Login failed') } };
    }
  };

  const signOut = async () => {
    await authApi.logout();
    tokenStore.clear();
    setUser(null);
    await startGuestSession();
  };

  const startDemo: AuthContextType['startDemo'] = async () => {
    try {
      const { token, user: demoUser } = await authApi.demo();
      tokenStore.set(token);
      setUser({ ...demoUser, isDemo: true });
      return { error: null };
    } catch (error) {
      return { error: { message: errorMessage(error, 'The demo is not available right now') } };
    }
  };

  const refreshUser = async () => {
    try {
      setUser(await authApi.me());
    } catch {
      // Leave the current user in place if the refresh fails.
    }
  };

  return (
    <AuthContext.Provider value={{ user, loading, signUp, signIn, signOut, startDemo, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
}
