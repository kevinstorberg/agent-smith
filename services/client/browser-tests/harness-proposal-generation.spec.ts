import { test, expect } from './fixtures';
import { proposalFixture } from './operationsFixture';

test('Harness generation exposes failures and refreshes the queue after a completed run', async ({
  page,
  fixtureAPI,
}) => {
  await page.clock.install();
  let phase = 'failed';
  let starts = 0;
  const proposal = proposalFixture();
  fixtureAPI.get('/api/proposals', () => ({
    items: phase === 'success' ? [proposal] : [],
    total: phase === 'success' ? 1 : 0,
  }));
  fixtureAPI.get('/api/proposals/counts', () => ({
    pending: phase === 'success' ? 1 : 0,
    approved: 12,
    rejected: 81,
  }));
  fixtureAPI.get('/api/proposals/generation', () => ({
    job_id: 1,
    device_name: 'Paralign',
    device: 'Paralign',
    status: phase,
    execution_id: phase === 'failed' ? 20 : 21,
    message:
      phase === 'failed'
        ? 'AWS credentials are unavailable; refresh the worker device’s configured AWS profile.'
        : phase === 'running'
          ? 'Reviewing recent evidence for a harness improvement.'
          : 'Generation completed: 1 new proposal(s).',
    started_at: '2026-12-14T18:00:00Z',
    last_success_at: null,
  }));
  fixtureAPI.mock('POST', '/api/proposals/generate', () => {
    starts += 1;
    phase = 'running';
    return { started: true, job_id: 1 };
  });
  await page.goto('/proposals');
  await expect(page.getByText(/AWS credentials are unavailable/)).toBeVisible();
  await page.getByRole('button', { name: 'Generate now', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Generating...', exact: true }),
  ).toBeDisabled();
  expect(starts).toBe(1);
  phase = 'success';
  await page.clock.fastForward(5_100);
  await expect(
    page.getByText('Generation completed: 1 new proposal(s).'),
  ).toBeVisible();
  await expect(
    page.getByRole('cell', { name: proposal.title, exact: true }),
  ).toBeVisible();
  expect(starts).toBe(1);
});

test('Harness generation shows a successful empty review without presenting it as a failure', async ({
  page,
  fixtureAPI,
}) => {
  fixtureAPI.get('/api/proposals', { items: [], total: 0 });
  fixtureAPI.get('/api/proposals/generation', {
    job_id: 1,
    device_name: 'Paralign',
    status: 'success',
    execution_id: 21,
    created: 0,
    message: 'Review completed; no new improvement met the proposal criteria.',
    last_success_at: '2026-12-14T18:00:00Z',
  });
  await page.goto('/proposals');
  await expect(
    page.getByText(/no new improvement met the proposal criteria/),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Generate now', exact: true }),
  ).toBeEnabled();
  expect(fixtureAPI.requests.some((entry) => entry.method !== 'GET')).toBe(
    false,
  );
});
