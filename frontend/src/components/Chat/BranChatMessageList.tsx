import { useEffect, useRef } from 'react';
import { BranChatMessageBubble } from './BranChatMessageBubble';
import type { Message, SubchatMessage, Subchat } from '../../types';

interface BranChatMessageListProps {
  messages: Array<Message | SubchatMessage>;
  onAskFollowUp: (messageId: string, selectedText?: string) => void;
  onOpenSubChat?: (messageId: string, selectedText?: string) => void;
  onOpenExistingSubChat?: (subchatId: string) => void;
  subchats?: Subchat[];
}

export function BranChatMessageList({
  messages,
  onAskFollowUp,
  onOpenSubChat,
  onOpenExistingSubChat,
  subchats = [],
}: BranChatMessageListProps) {
  const endRef = useRef<HTMLDivElement>(null);
  const last = messages[messages.length - 1];

  // Follow the reply while it streams in.
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: last?.streaming ? 'auto' : 'smooth' });
  }, [messages.length, last?.content, last?.streaming]);

  return (
    <div className="max-w-4xl mx-auto px-4">
      {messages.map((message, index) => (
        <BranChatMessageBubble
          key={message.id}
          message={message}
          onAskFollowUp={onAskFollowUp}
          onOpenSubChat={onOpenSubChat}
          onOpenExistingSubChat={onOpenExistingSubChat}
          isLast={index === messages.length - 1}
          subchats={subchats.filter((s) => s.parentMessageId === message.id)}
        />
      ))}
      <div ref={endRef} />
    </div>
  );
}
