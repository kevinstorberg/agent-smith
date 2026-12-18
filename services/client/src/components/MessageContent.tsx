import { memo, useId } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import './messageContent.css';

function sanitizedId(id: string, prefix: string): string {
  return `${prefix}${id}`;
}

function messageUrl(url: string, prefix: string): string {
  const safe = defaultUrlTransform(url);
  // Sanitization prefixes IDs; fragment links must target the same IDs.
  return safe.startsWith('#') ? `#${sanitizedId(safe.slice(1), prefix)}` : safe;
}

export const MessageContent = memo(function MessageContent({
  body,
}: {
  body: string;
}) {
  const prefix = `${defaultSchema.clobberPrefix}${useId()}-`;
  return (
    <div className="markdown-content message-content">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        rehypePlugins={[
          rehypeRaw,
          [rehypeSanitize, { ...defaultSchema, clobberPrefix: prefix }],
        ]}
        urlTransform={(url) => messageUrl(url, prefix)}
        components={{
          img: ({ alt }) => <span>{alt || 'Image'}</span>,
          a: ({
            children,
            href,
            title,
            id,
            'aria-label': label,
            'aria-describedby': describedBy,
          }) =>
            href ? (
              <a
                href={href}
                title={title}
                id={id}
                aria-label={label}
                aria-describedby={describedBy
                  ?.split(/\s+/)
                  .map((id) => sanitizedId(id, prefix))
                  .join(' ')}
                target={href?.startsWith('#') ? undefined : '_blank'}
                rel={href?.startsWith('#') ? undefined : 'noopener noreferrer'}
              >
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
        }}
      >
        {body}
      </ReactMarkdown>
    </div>
  );
});
