import { StrictMode } from 'react';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, type ActionItemProposalCounts } from '../../api';
import { PageRefreshProvider } from '../PageRefreshContext';
import { ProposalCountsProvider } from '../ProposalCountsContext';
import {
  useProposalCounts,
  useRefreshProposalCounts,
} from '../useProposalCounts';

const actionCounts = (pending: number): ActionItemProposalCounts => ({
  pending,
  approved: 0,
  rejected: 0,
  superseded: 0,
});

function Consumer({ name }: { name: string }) {
  const { actionItems } = useProposalCounts();
  const refreshCounts = useRefreshProposalCounts();
  return (
    <>
      <output aria-label={name}>{actionItems.data?.pending}</output>
      <button onClick={refreshCounts}>Refresh {name}</button>
    </>
  );
}

beforeEach(() => {
  vi.spyOn(api.actionItemProposals, 'counts').mockResolvedValue(
    actionCounts(2),
  );
  vi.spyOn(api.proposals, 'counts').mockResolvedValue({
    pending: 3,
    approved: 0,
    rejected: 0,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('shares initial reads and one poller across consumers and StrictMode replay', async () => {
  vi.useFakeTimers();
  const { unmount } = render(
    <StrictMode>
      <ProposalCountsProvider>
        <Consumer name="Sidebar" />
        <Consumer name="Page" />
      </ProposalCountsProvider>
    </StrictMode>,
  );
  await act(async () => {});
  expect(screen.getByLabelText('Sidebar')).toHaveTextContent('2');
  expect(screen.getByLabelText('Page')).toHaveTextContent('2');
  expect(api.actionItemProposals.counts).toHaveBeenCalledTimes(1);
  expect(api.proposals.counts).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(15_000));
  expect(api.actionItemProposals.counts).toHaveBeenCalledTimes(2);
  expect(api.proposals.counts).toHaveBeenCalledTimes(2);
  unmount();
  await act(() => vi.advanceTimersByTimeAsync(45_000));
  expect(api.actionItemProposals.counts).toHaveBeenCalledTimes(2);
  expect(api.proposals.counts).toHaveBeenCalledTimes(2);
});

it('rereads after settlement when a mutation invalidates an outstanding initial read', async () => {
  let resolve!: (counts: ActionItemProposalCounts) => void;
  const initial = new Promise<ActionItemProposalCounts>((done) => {
    resolve = done;
  });
  vi.mocked(api.actionItemProposals.counts)
    .mockReturnValueOnce(initial)
    .mockResolvedValue(actionCounts(0));
  render(
    <PageRefreshProvider>
      <ProposalCountsProvider>
        <Consumer name="Sidebar" />
        <Consumer name="Page" />
      </ProposalCountsProvider>
    </PageRefreshProvider>,
  );
  await waitFor(() =>
    expect(api.actionItemProposals.counts).toHaveBeenCalledTimes(1),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Refresh Page' }));
  await act(async () => {
    resolve(actionCounts(2));
  });
  await waitFor(() =>
    expect(screen.getByLabelText('Sidebar')).toHaveTextContent('0'),
  );
  expect(screen.getByLabelText('Page')).toHaveTextContent('0');
  expect(api.actionItemProposals.counts).toHaveBeenCalledTimes(2);
});
