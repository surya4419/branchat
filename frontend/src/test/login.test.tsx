import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const auth = vi.hoisted(() => ({
  user: { id: 'guest_1', isGuest: true, memoryOptIn: true } as Record<string, unknown>,
  signIn: vi.fn(),
  signUp: vi.fn(),
  startDemo: vi.fn(),
}));
const toast = vi.hoisted(() => ({ showToast: vi.fn() }));

vi.mock('../contexts/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('../components/Toast', () => toast);

import { LoginModal } from '../components/LoginModal';

describe('login modal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    auth.user = { id: 'guest_1', isGuest: true, memoryOptIn: true };
  });

  it('opens the shared demo account with one click', async () => {
    auth.startDemo.mockResolvedValue({ error: null });
    const onClose = vi.fn();
    render(<LoginModal isOpen onClose={onClose} />);
    await userEvent.click(screen.getByRole('button', { name: 'Try the demo account' }));
    expect(auth.startDemo).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('shows why the demo could not start', async () => {
    auth.startDemo.mockResolvedValue({ error: { message: 'Too many new sessions from this address.' } });
    const onClose = vi.fn();
    render(<LoginModal isOpen onClose={onClose} />);
    await userEvent.click(screen.getByRole('button', { name: 'Try the demo account' }));
    expect(await screen.findByText('Too many new sessions from this address.')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('tells a guest their chats are kept when signing up, and confirms it afterwards', async () => {
    auth.signUp.mockResolvedValue({ error: null, movedConversations: 2 });
    render(<LoginModal isOpen onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: "Don't have an account? Sign up" }));
    expect(screen.getByText('Your guest chats and memory will be saved to the new account.')).toBeTruthy();
    await userEvent.type(screen.getByLabelText('Email address'), 'new@example.com');
    await userEvent.type(screen.getByLabelText('Password'), 'password123');
    await userEvent.click(screen.getByRole('button', { name: 'Sign up' }));
    await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith('Your 2 guest chats were saved to your account', 'success'));
  });
});
