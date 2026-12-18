import { expect, type Locator, type Page } from '@playwright/test';
import { expectDocumentContained, expectMainContained } from './geometry';

export const messageMarkup = `## Solution

1. **Release ownership** is clear; [review the PR](https://example.com/review).
   1. Keep the nested evidence readable.

First authored line
Second authored line

<h3 id="evidence">HTML details</h3>
<p><strong>Styled HTML</strong> with <em>emphasis</em>.</p>
<p><a href="#evidence">Jump to evidence</a></p>

| Status | Evidence |
| --- | --- |
| Ready | ${'LongEvidence'.repeat(25)} |

\`\`\`html
<div>Literal HTML example</div>
\`\`\`

<script>window.messageMarkupExecuted = true</script>
<iframe src="https://example.com/frame"></iframe>
<img src="https://example.com/tracker.png" onerror="window.messageMarkupExecuted = true" alt="Image omitted">
<a href="javascript:alert(1)">Unsafe HTML link</a>
`;

export function historicalMessage(id: number): string {
  return `## Earlier update ${id}\n\n${'Earlier context stays available on this page. '.repeat(50)}`;
}

export async function expectMessageMarkup(page: Page, card: Locator) {
  await expect(
    card.getByRole('heading', { name: 'Solution', level: 2 }),
  ).toBeAttached();
  await expect(card.locator('ol > li > ol > li')).toHaveText(
    'Keep the nested evidence readable.',
  );
  const link = card.getByRole('link', { name: 'review the PR' });
  await expect(link).toHaveAttribute('href', 'https://example.com/review');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(
    card.getByRole('heading', { name: 'HTML details', level: 3 }),
  ).toBeAttached();
  await expect(
    card.locator('strong').filter({ hasText: 'Styled HTML' }),
  ).toHaveCount(1);
  await expect(card.locator('em')).toHaveText('emphasis');
  await expect(
    card.locator('p').filter({ hasText: 'First authored line' }).locator('br'),
  ).toHaveCount(1);
  await expect(card.getByRole('table')).toContainText('Ready');
  await expect(card.getByRole('table')).toHaveCSS('overflow-x', 'auto');
  const header = card.getByRole('columnheader', {
    name: 'Status',
    exact: true,
  });
  expect(
    await header.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getClientRects().length;
    }),
  ).toBe(1);
  expect(
    await card
      .getByRole('table')
      .evaluate((element) => element.scrollWidth > element.clientWidth),
  ).toBe(true);
  await expect(card.locator('pre code')).toHaveText(
    '<div>Literal HTML example</div>',
  );
  await expect(
    card.locator('script, iframe, img, [onerror], [onclick]'),
  ).toHaveCount(0);
  await expect(card.locator('a[href^="javascript:"]')).toHaveCount(0);
  await expect(
    card.getByRole('link', { name: 'Unsafe HTML link' }),
  ).toHaveCount(0);
  await expect(card.getByText('Image omitted', { exact: true })).toBeAttached();
  await card.getByRole('link', { name: 'Jump to evidence' }).click();
  const targetId = await card
    .getByRole('heading', { name: 'HTML details', level: 3 })
    .getAttribute('id');
  expect(decodeURIComponent(new URL(page.url()).hash.slice(1))).toBe(targetId);
  expect(await page.evaluate(() => 'messageMarkupExecuted' in window)).toBe(
    false,
  );
  await expect(card.locator('.message-content')).toHaveCSS('padding', '0px');
  await expectDocumentContained(page);
  await expectMainContained(page);
}
