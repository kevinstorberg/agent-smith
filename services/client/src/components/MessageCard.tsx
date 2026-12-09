import type { ReactNode } from 'react';

interface MessageCardProps {
  author: string;
  createdAt: string;
  body: string;
  fullDate?: boolean;
  className?: string;
  metadata?: ReactNode;
  children?: ReactNode;
}

export function MessageCard({
  author,
  createdAt,
  body,
  fullDate = false,
  className = '',
  metadata,
  children,
}: MessageCardProps) {
  const timestamp = new Date(createdAt);
  return (
    <article className={`chat-message chat-message-${author} ${className}`}>
      <div className="chat-message-meta">
        <strong>{author}</strong>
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
      </div>
      {metadata}
      <div className="chat-message-body">{children ?? body}</div>
    </article>
  );
}
