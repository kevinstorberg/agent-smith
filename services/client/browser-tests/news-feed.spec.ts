import type { Locator, Page } from '@playwright/test';
import type { NewsFeedInput, NewsFeedPage, NewsFeedUpdate } from '../src/api';
import { test, expect, type APIRequest } from './fixtures';
import {
  expectMessageMarkup,
  historicalMessage,
  messageMarkup,
} from './messageMarkupFixture';
import {
  expectControlReachable,
  expectControlsUnclipped,
  expectDocumentContained,
  expectMainContained,
} from './geometry';

const endpoint = '/api/news-feed';
const timestamp = '2026-12-08T15:30:00Z';

function update(
  id: number,
  overrides: Partial<NewsFeedUpdate> = {},
): NewsFeedUpdate {
  return {
    id,
    author: id % 2 ? 'codex' : 'claude',
    body: `Update ${id}: Investigating the shared release and recording the next step.`,
    kind: 'progress',
    project: 'agent-smith',
    handoff_to: '',
    request_id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    created_at: timestamp,
    ...overrides,
  };
}

function updates(count: number): NewsFeedUpdate[] {
  return Array.from({ length: count }, (_, index) => update(index + 1));
}

function feedPage(rows: NewsFeedUpdate[], url: URL): NewsFeedPage {
  expect(
    url.searchParams.has('after_id'),
    'The browser polls bounded latest snapshots',
  ).toBe(false);
  const before = url.searchParams.get('before_id');
  const limit = Number(url.searchParams.get('limit') || 20);
  const offset = Number(url.searchParams.get('offset') || 0);
  const project = url.searchParams.get('project')?.trim().toLowerCase();
  expect(limit).toBe(20);
  const eligible = rows
    .filter((row) => before === null || row.id < Number(before))
    .filter((row) => !project || row.project.toLowerCase() === project)
    .sort((left, right) => right.id - left.id);
  const items = eligible.slice(offset, offset + limit);
  return {
    items,
    total: eligible.length,
    next_after_id: items[0]?.id ?? 0,
    next_before_id: items.at(-1)?.id ?? null,
    has_more: eligible.length > offset + limit,
  };
}

function region(page: Page): Locator {
  return page.locator('#main-content');
}

async function expectIds(feed: Locator, newest: number, oldest: number) {
  const expected = Array.from(
    { length: newest - oldest + 1 },
    (_, index) => oldest + index,
  );
  await expect
    .poll(async () =>
      (await feed.locator('article').allTextContents()).map((text) =>
        Number(text.match(/Update (\d+):/)?.[1]),
      ),
    )
    .toEqual(expected);
}

async function poll(page: Page) {
  const response = page.waitForResponse(
    (result) =>
      new URL(result.url()).pathname === endpoint &&
      result.request().method() === 'GET',
  );
  await page.clock.runFor(3_500);
  expect(await (await response).finished()).toBeNull();
}

test.beforeEach(async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-08T16:00:00Z') });
  await page.clock.pauseAt(new Date('2026-12-08T16:00:01Z'));
});

test('News Feed formats Markdown and HTML within a full page of messages', async ({
  page,
  fixtureAPI,
}) => {
  const rows = updates(20).map((row) => ({
    ...row,
    body: row.id === 20 ? messageMarkup : historicalMessage(row.id),
  }));
  fixtureAPI.get(endpoint, ({ url }: APIRequest) => feedPage(rows, url));
  await page.goto('/news-feed');
  const card = region(page).locator('article').last();
  await expect(region(page).locator('article')).toHaveCount(20);
  await expectMessageMarkup(page, card);
  if (page.viewportSize()!.width === 1440) {
    await card
      .getByRole('heading', { name: 'Solution', level: 2 })
      .scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath('news-feed-formatted-message.png'),
    });
  }
});

test('Project filtering reaches older posts, numbered pages and totals without changing a draft', async ({
  page,
  fixtureAPI,
}) => {
  const rows = updates(90).map((row) => ({
    ...row,
    project: row.id <= 45 ? 'agent-smith' : 'agent-review',
  }));
  fixtureAPI.get(endpoint, ({ url }: APIRequest) => feedPage(rows, url));
  await page.goto('/news-feed');
  await expectIds(region(page), 90, 71);
  const draft = page.getByRole('textbox', { name: 'Update', exact: true });
  await draft.fill('Keep this unsent draft');
  await page.getByText('Post details', { exact: true }).click();
  const postProject = page.getByRole('textbox', {
    name: 'Project (optional)',
    exact: true,
  });
  await postProject.fill('my-post-project');
  await page.getByText('Post details', { exact: true }).click();
  const filter = page.getByRole('textbox', {
    name: 'Filter by project',
    exact: true,
  });
  await filter.fill(' AGENT-SMITH ');
  await page.clock.runFor(350);
  await expectIds(region(page), 45, 26);
  await expect(
    page.getByText('Showing 1–20 of 45', { exact: true }),
  ).toBeVisible();
  await expectControlReachable(filter);
  if ([1440, 390].includes(page.viewportSize()!.width))
    await test.info().attach('project-filter.png', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });
  await page.getByRole('button', { name: '3', exact: true }).click();
  await expectIds(region(page), 5, 1);
  await expect(
    page.getByText('Showing 41–45 of 45', { exact: true }),
  ).toBeVisible();
  await expect(draft).toHaveValue('Keep this unsent draft');
  await page
    .getByRole('button', { name: 'Clear project filter', exact: true })
    .click();
  await page.clock.runFor(350);
  await expectIds(region(page), 90, 71);
  await expect(
    page.getByText('Showing 1–20 of 90', { exact: true }),
  ).toBeVisible();
  await page.getByText('Post details', { exact: true }).click();
  await expect(postProject).toHaveValue('my-post-project');
  await expect(draft).toHaveValue('Keep this unsent draft');
  await expectDocumentContained(page);
  await expectControlsUnclipped(page);
});

test('A late filtered poll cannot replace a different project selected afterward', async ({
  page,
  fixtureAPI,
}) => {
  const rows = updates(90).map((row) => ({
    ...row,
    project: row.id <= 45 ? 'first' : 'second',
  }));
  let firstReads = 0;
  let heldURL: URL;
  let release!: (value: NewsFeedPage) => void;
  const pending = new Promise<NewsFeedPage>((resolve) => {
    release = resolve;
  });
  fixtureAPI.get(endpoint, ({ url }: APIRequest) => {
    if (url.searchParams.get('project') === 'first' && ++firstReads === 2) {
      heldURL = url;
      return pending;
    }
    return feedPage(rows, url);
  });
  await page.goto('/news-feed');
  await expectIds(region(page), 90, 71);
  const filter = page.getByRole('textbox', {
    name: 'Filter by project',
    exact: true,
  });
  await filter.fill('first');
  await page.clock.runFor(350);
  await expectIds(region(page), 45, 26);
  await page.clock.runFor(3500);
  await expect.poll(() => firstReads).toBe(2);
  await filter.fill('second');
  await page.clock.runFor(350);
  await expectIds(region(page), 90, 71);
  const oldResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === endpoint &&
      new URL(response.url()).searchParams.get('project') === 'first',
  );
  release(feedPage(rows, heldURL!));
  expect(await (await oldResponse).finished()).toBeNull();
  await expectIds(region(page), 90, 71);
  await expect(
    page.getByText('Showing 1–20 of 45', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

for (const count of [0, 1, 45]) {
  for (const height of [900, 500]) {
    test(`News Feed keeps ${count} updates and long metadata usable at height ${height}`, async ({
      page,
      fixtureAPI,
    }, testInfo) => {
      await page.setViewportSize({ width: page.viewportSize()!.width, height });
      const rows = updates(count);
      if (rows.length) {
        rows[rows.length - 1] = update(count, {
          kind: 'handoff',
          project: 'project_context_'.repeat(15).slice(0, 200),
          handoff_to: 'recipient_session_'.repeat(13).slice(0, 200),
          body: `Update ${count}: ${'unbroken_discovery_context_'.repeat(90)}`,
        });
      }
      fixtureAPI.get(endpoint, ({ url }: APIRequest) => feedPage(rows, url));
      await page.goto('/news-feed');
      await expect(
        page.getByRole('heading', { name: 'News Feed', exact: true }),
      ).toBeVisible();
      await expect(region(page).locator('article')).toHaveCount(
        Math.min(count, 20),
      );
      await expect(page.getByRole('status')).toContainText('Live updates');
      const [timeline, composer] = await Promise.all([
        region(page).locator('.chat-transcript').boundingBox(),
        page.getByRole('form', { name: 'Post an update' }).boundingBox(),
      ]);
      expect(composer!.y).toBeGreaterThanOrEqual(
        timeline!.y + timeline!.height,
      );
      await expect(
        page.getByRole('complementary', { name: 'Chat rooms' }),
      ).toHaveCount(0);
      if (count) {
        await expect(
          page.getByText(`Showing 1–${Math.min(count, 20)} of ${count}`, {
            exact: true,
          }),
        ).toBeVisible();
        await expect
          .poll(() =>
            region(page).evaluate(
              (element) =>
                element.scrollHeight - element.scrollTop - element.clientHeight,
            ),
          )
          .toBeLessThanOrEqual(1);
      }
      if (count) {
        const first = region(page).locator('article').last();
        await expect(first).toContainText(rows.at(-1)!.project);
        await expect(first).toContainText(rows.at(-1)!.handoff_to);
        await expect(first.locator('time')).toHaveAttribute(
          'datetime',
          timestamp,
        );
        await expect(first.locator('time')).toContainText('2026');
        expect(
          await region(page).evaluate((element) => element.clientHeight),
        ).toBeGreaterThanOrEqual(120);
      }
      await expectControlReachable(
        page.getByRole('textbox', { name: 'Update', exact: true }),
      );
      await page.getByText('Post details', { exact: true }).click();
      await expectControlReachable(
        page.getByRole('combobox', { name: 'Update type', exact: true }),
      );
      await expectControlReachable(
        page.getByRole('textbox', { name: 'Project (optional)', exact: true }),
      );
      await expectControlReachable(
        page.getByRole('button', { name: 'Post update', exact: true }),
      );
      await page.getByText('Post details', { exact: true }).click();
      if (count > 20) {
        await expectControlReachable(
          page.getByRole('button', { name: 'Next', exact: true }),
        );
      }
      await expectDocumentContained(page);
      await expectMainContained(page);
      await expectControlsUnclipped(page);
      const width = page.viewportSize()!.width;
      if (
        count === 45 &&
        ((width === 1440 && height === 900) ||
          (width === 390 && height === 500))
      ) {
        await page.locator('#main-content').evaluate((element) => {
          element.scrollTop = 0;
        });
        if (width === 390) await region(page).scrollIntoViewIfNeeded();
        await testInfo.attach('news-feed.png', {
          body: await page.screenshot(),
          contentType: 'image/png',
        });
      }
    });
  }
}

test('News Feed keeps history pinned through arrivals and reaches every intervening update', async ({
  page,
  fixtureAPI,
}) => {
  let rows = updates(45);
  fixtureAPI.get(endpoint, ({ url }: APIRequest) => feedPage(rows, url));
  await page.goto('/news-feed');
  await expectIds(region(page), 45, 26);
  if ([1440, 390].includes(page.viewportSize()!.width))
    await test.info().attach('news-feed-chat-layout.png', {
      body: await page.screenshot(),
      contentType: 'image/png',
    });
  await page.getByRole('button', { name: '3', exact: true }).click();
  await expectIds(region(page), 5, 1);
  await expect(
    page.getByText('Showing 41–45 of 45', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: '2', exact: true }).click();
  await expectIds(region(page), 25, 6);
  await expect(
    page.getByRole('button', { name: 'Back to latest', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'New updates', exact: true }),
  ).toHaveCount(0);
  rows = updates(80);
  await poll(page);
  await expectIds(region(page), 25, 6);
  await page.getByRole('button', { name: 'Previous', exact: true }).click();
  await expectIds(region(page), 45, 26);
  const latest = page.getByRole('button', {
    name: 'Back to latest',
    exact: true,
  });
  await expectControlReachable(latest);
  await latest.click();
  await expectIds(region(page), 80, 61);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expectIds(region(page), 60, 41);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expectIds(region(page), 40, 21);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expectIds(region(page), 20, 1);
  await expect(
    page.getByRole('button', { name: 'Next', exact: true }),
  ).toBeDisabled();
});

test('News Feed follows the bottom and buffers arrivals while reading or composing', async ({
  page,
  fixtureAPI,
}) => {
  let rows = updates(25);
  fixtureAPI.get(endpoint, ({ url }: APIRequest) => feedPage(rows, url));
  await page.goto('/news-feed');
  await expectIds(region(page), 25, 6);
  rows = updates(26);
  await poll(page);
  await expectIds(region(page), 26, 7);
  await region(page).evaluate((element) => {
    const first = element.querySelector('article');
    if (!first) throw new Error('A reading anchor is required.');
    element.scrollTop +=
      first.getBoundingClientRect().top -
      element.getBoundingClientRect().top +
      100;
  });
  await expect
    .poll(() => region(page).evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
  const reading = await region(page).evaluate((element) => {
    const top = element.getBoundingClientRect().top;
    const articles = [...element.querySelectorAll('article')];
    const anchor = articles.find(
      (article) => article.getBoundingClientRect().bottom > top + 5,
    )!;
    return {
      id: articles.indexOf(anchor),
      y: anchor.getBoundingClientRect().top,
    };
  });
  rows = updates(27);
  await poll(page);
  await expectIds(region(page), 26, 7);
  expect(
    await region(page)
      .locator('article')
      .nth(reading.id)
      .evaluate((element) => element.getBoundingClientRect().top),
  ).toBeCloseTo(reading.y, 0);
  await page.getByRole('button', { name: 'New updates', exact: true }).click();
  await expectIds(region(page), 27, 8);
  await expect
    .poll(() =>
      region(page).evaluate(
        (element) =>
          element.scrollHeight - element.scrollTop - element.clientHeight,
      ),
    )
    .toBeLessThanOrEqual(1);
  const draft = page.getByRole('textbox', { name: 'Update', exact: true });
  await draft.fill('Draft discovery with an unresolved owner.');
  rows = updates(28);
  await poll(page);
  await expectIds(region(page), 27, 8);
  await expect(draft).toHaveValue('Draft discovery with an unresolved owner.');
  await expect(
    page.getByRole('button', { name: 'New updates', exact: true }),
  ).toBeVisible();
});

test('A delayed live snapshot cannot replace a selected history page', async ({
  page,
  fixtureAPI,
}) => {
  let rows = updates(45);
  let latestReads = 0;
  let releaseSnapshot!: (response: NewsFeedPage) => void;
  const pending = new Promise<NewsFeedPage>((resolve) => {
    releaseSnapshot = resolve;
  });
  fixtureAPI.get(endpoint, ({ url }: APIRequest) => {
    if (!url.searchParams.has('before_id') && ++latestReads === 2)
      return pending;
    return feedPage(rows, url);
  });
  await page.goto('/news-feed');
  await expectIds(region(page), 45, 26);
  await page.clock.runFor(3_500);
  await expect.poll(() => latestReads).toBe(2);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expectIds(region(page), 25, 6);
  const response = page.waitForResponse(
    (result) =>
      new URL(result.url()).pathname === endpoint &&
      !new URL(result.url()).searchParams.has('before_id'),
  );
  releaseSnapshot(
    feedPage(rows, new URL('http://fixture.invalid/api/news-feed')),
  );
  expect(await (await response).finished()).toBeNull();
  await expectIds(region(page), 25, 6);
  rows = updates(46);
  await poll(page);
  await expectIds(region(page), 25, 6);
  await page
    .getByRole('button', { name: 'Back to latest', exact: true })
    .click();
  await expectIds(region(page), 46, 27);
});

test('News Feed retries an uncertain handoff with the same request ID and preserves the draft', async ({
  page,
  fixtureAPI,
}) => {
  let rows = updates(1);
  const attempts: NewsFeedInput[] = [];
  let committed: NewsFeedUpdate | undefined;
  fixtureAPI.get(endpoint, ({ url }: APIRequest) => feedPage(rows, url));
  const post = ({ request }: APIRequest) => {
    const input = request.postDataJSON() as NewsFeedInput;
    attempts.push(input);
    if (!committed) {
      committed = update(2, { ...input, author: 'user' });
      rows = [...rows, committed];
    }
    return committed;
  };
  fixtureAPI.mock(
    'POST',
    endpoint,
    (request: APIRequest) => {
      post(request);
      return { detail: 'The response was interrupted after saving.' };
    },
    503,
  );
  await page.goto('/news-feed');
  await expectIds(region(page), 1, 1);
  await page.getByText('Post details', { exact: true }).click();
  const kind = page.getByRole('combobox', { name: 'Update type', exact: true });
  await kind.selectOption('handoff');
  const draft = page.getByRole('textbox', { name: 'Update', exact: true });
  await draft.fill('Please investigate the discovery in the release notes.');
  const send = page.getByRole('button', { name: 'Post update', exact: true });
  await expect(send).toBeDisabled();
  await page
    .getByRole('textbox', { name: 'Project (optional)', exact: true })
    .fill('shared-release');
  const recipient = page.getByRole('textbox', {
    name: 'Hand off to',
    exact: true,
  });
  await expectControlReachable(recipient);
  await recipient.fill('codex — release review session');
  await expectControlReachable(send);
  await send.click();
  await expect(page.getByRole('alert')).toContainText('interrupted');
  await expect(draft).toHaveValue(
    'Please investigate the discovery in the release notes.',
  );
  await expect(recipient).toHaveValue('codex — release review session');
  expect(attempts).toHaveLength(1);
  expect(attempts[0].request_id).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );
  fixtureAPI.mock('POST', endpoint, post, 201);
  await send.click();
  await expect(draft).toHaveValue('');
  await expect(
    region(page).getByText(attempts[0].body, { exact: true }),
  ).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(rows).toHaveLength(2);
  await expect(region(page).locator('article')).toHaveCount(2);
  await expectDocumentContained(page);
  await expectMainContained(page);
});

test('News Feed pauses after three failed polls and recovers only when retried', async ({
  page,
  fixtureAPI,
}) => {
  const rows = updates(1);
  fixtureAPI.get(endpoint, ({ url }: APIRequest) => feedPage(rows, url));
  await page.goto('/news-feed');
  await expectIds(region(page), 1, 1);
  let failures = 0;
  fixtureAPI.get(
    endpoint,
    () => {
      failures += 1;
      return { detail: 'Feed temporarily unavailable.' };
    },
    503,
  );
  for (let attempt = 0; attempt < 3; attempt += 1) await poll(page);
  await expect(page.getByRole('status')).toContainText('Updates paused');
  await expect(page.getByRole('alert')).toContainText(
    'Automatic updates paused',
  );
  expect(failures).toBe(3);
  await page.clock.runFor(30_000);
  expect(failures).toBe(3);
  await expectIds(region(page), 1, 1);
  fixtureAPI.get(endpoint, ({ url }: APIRequest) => feedPage(updates(2), url));
  const retry = page.getByRole('button', { name: 'Retry', exact: true });
  await expectControlReachable(retry);
  await retry.click();
  await expectIds(region(page), 2, 1);
  await expect(page.getByRole('status')).toContainText('Live updates');
});
