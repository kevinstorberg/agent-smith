import type { RefObject } from 'react';
import type { ChatMessage } from '../api';
import { MessageCard } from './MessageCard';
import { TranscriptScroll } from './TranscriptScroll';

interface ChatTranscriptProps {
  messages: ChatMessage[];
  hasMore: boolean;
  sentMessageId: number | null;
  viewportRef?: RefObject<HTMLDivElement | null>;
}
export function ChatTranscript({
  messages,
  hasMore,
  sentMessageId,
  viewportRef,
}: ChatTranscriptProps) {
  return (
    <TranscriptScroll
      label="Chat messages"
      viewportRef={viewportRef}
      revision={`${messages.at(-1)?.id}:${messages.length}`}
      sentMessageId={sentMessageId}
    >
      {messages.map((message) => (
        <MessageCard
          key={message.id}
          author={message.author}
          createdAt={message.created_at}
          body={message.body}
        />
      ))}
      {messages.length === 0 && (
        <div className="chat-empty">
          No messages yet. Invite an agent or send the first message.
        </div>
      )}
      {hasMore && <div className="chat-empty">Loading more messages...</div>}
    </TranscriptScroll>
  );
}
