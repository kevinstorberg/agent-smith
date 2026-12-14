import {
  act,
  cleanup,
  fireEvent,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HarnessProposalGeneration } from '../HarnessProposalGeneration';
import { renderWithProviders } from '../../test-utils';
import { PageRefreshProvider } from '../../context/PageRefreshContext';
import { api } from '../../api';

vi.mock('../../api', () => ({
  api: { proposals: { generation: vi.fn(), generate: vi.fn() } },
}));

const idle = {
  job_id: 1,
  device_name: 'Paralign',
  status: 'idle',
  message: 'Generation has not run yet.',
  execution_id: null,
  last_success_at: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.proposals.generation).mockResolvedValue(idle);
  vi.mocked(api.proposals.generate).mockResolvedValue({
    started: true,
    job_id: 1,
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function render(onCompleted = vi.fn()) {
  return renderWithProviders(
    <HarnessProposalGeneration onCompleted={onCompleted} />,
    { wrapper: PageRefreshProvider },
  );
}

describe('Harness proposal generation status', () => {
  it('shows failed generation directly instead of an unexplained empty queue', async () => {
    vi.mocked(api.proposals.generation).mockResolvedValue({
      ...idle,
      status: 'failed',
      execution_id: 20,
      device: 'Paralign',
      started_at: '2026-12-14T18:00:00Z',
      message:
        'AWS credentials are unavailable; refresh the worker device’s configured AWS profile.',
    });
    render();
    expect(
      await screen.findByText(/AWS credentials are unavailable/),
    ).toBeVisible();
    expect(
      screen.getByRole('link', { name: 'View job history' }),
    ).toHaveAttribute('href', '/jobs/1');
    expect(screen.getByRole('button', { name: 'Generate now' })).toBeEnabled();
  });

  it('distinguishes successful zero-proposal reviews from errors', async () => {
    vi.mocked(api.proposals.generation).mockResolvedValue({
      ...idle,
      status: 'success',
      created: 0,
      execution_id: 20,
      message:
        'Review completed; no new improvement met the proposal criteria.',
    });
    render();
    expect(await screen.findByText(/no new improvement met/)).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('prevents duplicate starts and refreshes proposals once after completion', async () => {
    vi.useFakeTimers();
    const completed = vi.fn();
    await act(async () => {
      render(completed);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Generate now' }));
    });
    expect(screen.getByRole('button', { name: 'Starting...' })).toBeDisabled();
    vi.mocked(api.proposals.generation).mockResolvedValue({
      ...idle,
      status: 'running',
      execution_id: 21,
      message: 'Reviewing recent evidence.',
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(
      screen.getByRole('button', { name: 'Generating...' }),
    ).toBeDisabled();
    vi.mocked(api.proposals.generation).mockResolvedValue({
      ...idle,
      status: 'success',
      execution_id: 21,
      created: 1,
      message: 'Generation completed: 1 new proposal(s).',
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(completed).toHaveBeenCalledTimes(1);
    expect(api.proposals.generate).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Generate now' })).toBeEnabled();
  });

  it('expires an unacknowledged start with an actionable message', async () => {
    vi.useFakeTimers();
    await act(async () => {
      render();
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Generate now' }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByRole('alert')).toHaveTextContent(
      /did not start within one minute/,
    );
    expect(screen.getByRole('button', { name: 'Generate now' })).toBeEnabled();
    expect(api.proposals.generate).toHaveBeenCalledTimes(1);
  });

  it('shows an unavailable status read and prevents blind generation', async () => {
    vi.mocked(api.proposals.generation).mockRejectedValue(new Error('Offline'));
    render();
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        /status is unavailable/,
      ),
    );
    expect(screen.getByRole('button', { name: 'Generate now' })).toBeDisabled();
  });
});
