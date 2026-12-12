export interface User {
  id: string;
  email?: string;
  name?: string;
  isGuest?: boolean;
  /** The shared demo account: anyone can use it, and account settings are read-only. */
  isDemo?: boolean;
  memoryOptIn?: boolean;
}

export interface Conversation {
  id: string;
  title: string;
  usePreviousKnowledge: boolean;
  messageCount: number;
  lastMessageAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface MessageMetadata {
  memoryUsed?: boolean;
  memoryCount?: number;
  processingTime?: number;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  metadata?: MessageMetadata;
  /** True while the reply is still streaming in. */
  streaming?: boolean;
  /** Set when the model failed to answer this message. */
  error?: string;
}

export type SubchatStatus = 'active' | 'resolved' | 'cancelled';

export interface Subchat {
  id: string;
  conversationId: string;
  parentMessageId: string | null;
  selectedText: string;
  title: string;
  status: SubchatStatus;
  summary: string;
  contextSaved: boolean;
  messageCount: number;
  createdAt: string;
  resolvedAt: string | null;
}

export interface SubchatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  streaming?: boolean;
  error?: string;
}

export interface MergeSummary {
  summary: string;
  actions: string[];
  artifacts: string[];
  keywords: string[];
}

export interface MemoryItem {
  id: string;
  /** A rolling summary of a main chat, or the summary of a merged sub-chat. */
  kind: 'conversation' | 'subchat';
  conversationId?: string;
  /** The chat this memory belongs to (for a sub-chat: its parent chat). */
  conversationTitle?: string;
  title?: string;
  summary: string;
  keywords: string[];
  actions: string[];
  artifacts: string[];
  createdAt: string;
}

export interface DocumentInfo {
  id: string;
  filename: string;
  fileType: string;
  /** processing: being read in the background; failed: see error. */
  status: 'processing' | 'ready' | 'failed';
  error?: string | null;
  totalChunks: number;
  embeddedChunks?: number;
  pageCount?: number | null;
  /** True for long documents, which get a short overview written at upload. */
  hasOverview?: boolean;
  textLength: number;
  processedAt: string;
}
