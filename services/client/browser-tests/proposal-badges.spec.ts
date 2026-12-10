import { test, expect } from './fixtures';
import { expectControlContained, expectDocumentContained } from './geometry';
import { proposalFixture } from './operationsFixture';
import { actionItemProposal } from '../src/pages/__tests__/actionItemProposalFixture';

test('proposal badges fit navigation, survive visits, and refresh from aggregate counts', async ({
  page,
  fixtureAPI,
}, testInfo) => {
  let pending = 999;
  fixtureAPI.get('/api/memory/list', { mode: 'offset', items: [], total: 0 });
  fixtureAPI.get('/api/action-item-proposals', { items: [], total: 0 });
  fixtureAPI.get('/api/action-items/epics', { items: [] });
  fixtureAPI.get('/api/action-item-proposals/counts', () => ({
    pending,
    approved: 22,
    rejected: 89,
    superseded: 5,
  }));
  fixtureAPI.get('/api/proposals/counts', {
    pending: 7,
    approved: 12,
    rejected: 81,
  });
  await page.clock.install();
  await page.goto('/memory');
  const actionLink = page.locator('.sidebar a[href="/action-items/proposals"]');
  const harnessLink = page.locator('.sidebar a[href="/proposals"]');
  if (page.viewportSize()!.width <= 768)
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await expect(actionLink).toHaveAccessibleDescription('999 pending proposals');
  await expect(harnessLink).toHaveAccessibleDescription('7 pending proposals');
  await expect(actionLink).toHaveAccessibleName('Proposed action items');
  await expect(harnessLink).toHaveAccessibleName('Proposals');
  for (const link of [actionLink, harnessLink]) {
    const badge = link.locator('.sidebar-proposal-count');
    await expectControlContained(badge, link);
    await expect(badge).toHaveCSS('color', 'rgb(255, 255, 255)');
  }
  await expectDocumentContained(page);
  await page.screenshot({
    path: testInfo.outputPath('proposal-badges.png'),
    fullPage: true,
  });
  await actionLink.click();
  await expect(actionLink).toHaveAccessibleDescription('999 pending proposals');
  pending = 2;
  await page.clock.fastForward(15_001);
  await expect(actionLink).toHaveAccessibleDescription('2 pending proposals');
  fixtureAPI.mock(
    'GET',
    '/api/action-item-proposals/counts',
    { detail: 'Unavailable' },
    503,
  );
  await page.clock.fastForward(15_001);
  await expect(actionLink).toHaveAccessibleDescription(
    '2 pending proposals; count may be out of date',
  );
  await expect(actionLink.locator('.sidebar-proposal-count')).toHaveText('2');
  fixtureAPI.get('/api/action-item-proposals/counts', {
    pending: 0,
    approved: 24,
    rejected: 89,
    superseded: 5,
  });
  await page.clock.fastForward(15_001);
  await expect(actionLink.locator('.sidebar-proposal-count')).toHaveCount(0);
  await expect(harnessLink.locator('.sidebar-proposal-count')).toHaveText('7');
  expect(fixtureAPI.requests.filter((entry) => entry.method !== 'GET')).toEqual(
    [],
  );
});

for (const [domain, view, decision, button] of [
  ['action-item', 'index', 'approve', 'Accept'],
  ['action-item', 'index', 'reject', 'Reject'],
  ['action-item', 'detail', 'delete', 'Delete proposal'],
  ['harness', 'index', 'approve', 'Approve'],
  ['harness', 'index', 'reject', 'Reject'],
  ['harness', 'detail', 'approve', 'Approve'],
  ['harness', 'detail', 'reject', 'Reject'],
  ['harness', 'detail', 'delete', 'Delete'],
] as const) {
  test(`${domain} ${view} ${decision} immediately refreshes pending badges`, async ({
    page,
    fixtureAPI,
  }) => {
    const action = domain === 'action-item';
    const base = action ? '/action-item-proposals' : '/proposals';
    let proposal = action ? actionItemProposal() : proposalFixture();
    let pending = true;
    fixtureAPI.get('/api/action-items/epics', { items: [] });
    fixtureAPI.get(`/api${base}/counts`, () => ({
      pending: pending ? 1 : 0,
      approved: 0,
      rejected: 0,
      ...(action ? { superseded: 0 } : {}),
    }));
    fixtureAPI.get(`/api${base}`, () => ({
      items: pending ? [proposal] : [],
      total: pending ? 1 : 0,
    }));
    fixtureAPI.get(`/api${base}/1`, () => proposal);
    fixtureAPI.mock(
      decision === 'delete' ? 'DELETE' : 'POST',
      `/api${base}/1${decision === 'delete' ? '' : `/${decision}`}`,
      () => {
        pending = false;
        proposal = {
          ...proposal,
          status: decision === 'reject' ? 'rejected' : 'approved',
        };
        return proposal;
      },
    );
    const path = action ? '/action-items/proposals' : '/proposals';
    await page.goto(`${path}${view === 'detail' ? '/1' : ''}`);
    const link = page.locator(`.sidebar a[href="${path}"]`);
    await expect(link).toHaveAccessibleDescription('1 pending proposal');
    if (decision === 'delete') page.once('dialog', (dialog) => dialog.accept());
    await page
      .getByRole('main')
      .getByRole('button', { name: button, exact: true })
      .click();
    await expect(link).toHaveAccessibleDescription('0 pending proposals');
    await expect(link.locator('.sidebar-proposal-count')).toHaveCount(0);
    expect(
      fixtureAPI.requests.filter((entry) => entry.method !== 'GET'),
    ).toHaveLength(1);
  });
}
