import type { ReactNode } from 'react';
import { MessageContent } from './MessageContent';

interface MessageCardProps {
  author: string;
  authorLabel?: string;
  createdAt?: string;
  body: string;
  fullDate?: boolean;
  className?: string;
  metadata?: ReactNode;
  children?: ReactNode;
}

export function MessageCard({
  author,
  authorLabel,
  createdAt,
  body,
  fullDate = false,
  className = '',
  metadata,
  children,
}: MessageCardProps) {
  const timestamp = createdAt ? new Date(createdAt) : null;
  return (
    <article className={`chat-message chat-message-${author} ${className}`}>
      <div className="chat-message-meta">
        <strong>{authorLabel ?? author}</strong>
        {timestamp && (
          <time dateTime={createdAt}>
            {fullDate
              ? timestamp.toLocaleString([], {
                  dateStyle: 'medium',
                  timeStyle: 'short',
                })
              : timestamp.toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                })}
          </time>
        )}
      </div>
      {metadata}
      <div className="chat-message-body">
        {children ?? <MessageContent body={body} />}
      </div>
    </article>
  );
}
