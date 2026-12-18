import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { MessageCard } from '../MessageCard';
import { MessageContent } from '../MessageContent';

afterEach(cleanup);

it('formats Markdown headings, nested lists, links, tables and task checkboxes', () => {
  const view = render(
    <MessageContent
      body={`## Solution

1. **Review** [the PR](https://example.com/review).
   - Keep the nested item.

| Status | Owner |
| --- | --- |
| Ready | Smith |

- [x] Reviewed
`}
    />,
  );
  expect(
    screen.getByRole('heading', { level: 2, name: 'Solution' }),
  ).toBeVisible();
  expect(view.container.querySelector('strong')).toHaveTextContent('Review');
  expect(view.container.querySelector('ol > li > ul > li')).toHaveTextContent(
    'Keep the nested item.',
  );
  const link = screen.getByRole('link', { name: 'the PR' });
  expect(link).toHaveAttribute('href', 'https://example.com/review');
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  expect(screen.getByRole('table')).toHaveTextContent('Ready');
  expect(screen.getByRole('checkbox')).toBeChecked();
  expect(screen.getByRole('checkbox')).toBeDisabled();
});

it('formats semantic HTML and keeps prose with comparison symbols readable', () => {
  const body =
    'Expected <UserCard>custom component</UserCard>, got <strong>active markup</strong> and 2 < 3.\nNext line.\n\n<h3>HTML heading</h3><p><em>Emphasis</em></p><details><summary>Evidence</summary>Details</details>';
  const view = render(<MessageContent body={body} />);
  expect(view.container).toHaveTextContent(
    'Expected custom component, got active markup and 2 < 3.',
  );
  expect(view.container.querySelector('usercard')).toBeNull();
  expect(view.container.querySelector('strong')).toHaveTextContent(
    'active markup',
  );
  expect(view.container.querySelector('em')).toHaveTextContent('Emphasis');
  expect(
    screen.getByRole('heading', { level: 3, name: 'HTML heading' }),
  ).toBeVisible();
  expect(view.container.querySelector('details summary')).toHaveTextContent(
    'Evidence',
  );
});

it('keeps authored line breaks visible', () => {
  const view = render(
    <MessageContent body={'First line\nSecond line\nThird line'} />,
  );
  expect(view.container.querySelectorAll('p br')).toHaveLength(2);
  expect(view.container).toHaveTextContent('First line');
  expect(view.container).toHaveTextContent('Third line');
});

it('keeps HTML fragment links and Markdown footnotes connected to sanitized IDs', () => {
  const view = render(
    <MessageContent
      body={
        '<h3 id="evidence">Evidence</h3>\n\n[Jump to evidence](#evidence)\n\nA reference[^1].\n\n[^1]: Supporting detail.'
      }
    />,
  );
  const links =
    view.container.querySelectorAll<HTMLAnchorElement>('a[href^="#"]');
  expect(links).toHaveLength(3);
  for (const link of links) {
    const target = document.getElementById(
      decodeURIComponent(link.hash.slice(1)),
    );
    expect(target).not.toBeNull();
  }
  const jump = screen.getByRole('link', { name: 'Jump to evidence' });
  expect(jump).not.toHaveAttribute('target');
  expect(screen.getByRole('heading', { name: 'Evidence' })).not.toHaveAttribute(
    'id',
    'evidence',
  );
});

it('keeps repeated footnotes within their own message', () => {
  const view = render(
    <>
      <MessageContent body={'First reference[^1].\n\n[^1]: First evidence.'} />
      <MessageContent
        body={'Second reference[^1].\n\n[^1]: Second evidence.'}
      />
    </>,
  );
  for (const content of view.container.querySelectorAll('.message-content')) {
    for (const link of content.querySelectorAll<HTMLAnchorElement>(
      'a[href^="#"]',
    )) {
      const target = document.getElementById(
        decodeURIComponent(link.hash.slice(1)),
      );
      expect(content.contains(target)).toBe(true);
    }
  }
});

it('keeps escaped, inline and fenced HTML examples literal', () => {
  const view = render(
    <MessageContent
      body={
        'Use `<UserCard>` or &lt;section&gt;.\n\n```html\n<script>example()</script>\n<div>Literal code</div>\n```'
      }
    />,
  );
  expect(view.container.querySelector('p code')).toHaveTextContent(
    '<UserCard>',
  );
  expect(view.container).toHaveTextContent('<section>');
  expect(view.container.querySelector('pre code')).toHaveTextContent(
    '<script>example()</script>\n<div>Literal code</div>',
    { normalizeWhitespace: false },
  );
  expect(view.container.querySelector('script')).toBeNull();
});

it('removes executable HTML, unsafe attributes and links while omitting remote images', () => {
  const view = render(
    <MessageContent
      body={`<h2 onclick="alert(1)">Safe heading</h2>
<script>hiddenScript()</script>
<iframe src="https://example.com/frame"></iframe>
<div style="position:fixed" onmouseover="alert(1)"><strong>Visible content</strong></div>
<a href="java&#x73;cript:alert(1)">Unsafe link</a>
<img src="https://example.com/tracker.png" onerror="alert(1)" alt="Image omitted">

[Unsafe Markdown](javascript:alert(1))
![Markdown image](https://example.com/markdown.png)`}
    />,
  );
  expect(screen.getByRole('heading', { name: 'Safe heading' })).toBeVisible();
  expect(view.container.querySelector('strong')).toHaveTextContent(
    'Visible content',
  );
  expect(
    view.container.querySelector(
      'script, iframe, img, [onclick], [onmouseover], [onerror], [style]',
    ),
  ).toBeNull();
  expect(view.container).not.toHaveTextContent('hiddenScript');
  for (const link of view.container.querySelectorAll('a')) {
    expect(link.getAttribute('href') ?? '').not.toMatch(/^javascript:/i);
  }
  expect(screen.queryByRole('link', { name: 'Unsafe link' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Unsafe Markdown' })).toBeNull();
  expect(screen.getByText('Image omitted')).toBeVisible();
  expect(screen.getByText('Markdown image')).toBeVisible();
});

it('applies the same formatting to message authors while preserving custom children', () => {
  const view = render(
    <MessageCard author="user" body="<strong>User formatting</strong>" />,
  );
  expect(
    view.container.querySelector('.message-content strong'),
  ).toHaveTextContent('User formatting');
  view.rerender(
    <MessageCard author="codex" body="unused source">
      <div>Custom receipt</div>
    </MessageCard>,
  );
  expect(screen.getByText('Custom receipt')).toBeVisible();
  expect(view.container.querySelector('.message-content')).toBeNull();
});
