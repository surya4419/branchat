export interface User {
  id: string;
  email?: string;
  name?: string;
  isGuest?: boolean;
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
  conversationId?: string;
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
  totalChunks: number;
  textLength: number;
  processedAt: string;
}
