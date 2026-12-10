import { createContext, useContext } from 'react';
import type { ActionItemProposalCounts, ProposalCounts } from '../api';
import type { useProposalCountRead } from '../hooks/useProposalCountRead';

interface SharedProposalCounts {
  actionItems: ReturnType<
    typeof useProposalCountRead<ActionItemProposalCounts>
  >;
  harness: ReturnType<typeof useProposalCountRead<ProposalCounts>>;
}

export const ProposalCountsContext = createContext<SharedProposalCounts | null>(
  null,
);
export const ProposalCountRefreshContext = createContext<() => void>(() => {});

export function useRefreshProposalCounts() {
  return useContext(ProposalCountRefreshContext);
}

export function useProposalCounts() {
  const counts = useContext(ProposalCountsContext);
  if (!counts)
    throw new Error('Proposal counts require ProposalCountsProvider');
  return counts;
}
