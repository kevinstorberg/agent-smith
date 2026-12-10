import { useCallback, useState, type ReactNode } from 'react';
import { api } from '../api';
import { useProposalCountRead } from '../hooks/useProposalCountRead';
import {
  ProposalCountsContext,
  ProposalCountRefreshContext,
} from './useProposalCounts';

const readActionItemCounts = () => api.actionItemProposals.counts();
const readHarnessCounts = () => api.proposals.counts();

export function ProposalCountsProvider({ children }: { children: ReactNode }) {
  const [revision, setRevision] = useState(0);
  const refreshCounts = useCallback(
    () => setRevision((value) => value + 1),
    [],
  );
  const actionItems = useProposalCountRead(readActionItemCounts, revision);
  const harness = useProposalCountRead(readHarnessCounts, revision);
  return (
    <ProposalCountsContext.Provider value={{ actionItems, harness }}>
      <ProposalCountRefreshContext.Provider value={refreshCounts}>
        {children}
      </ProposalCountRefreshContext.Provider>
    </ProposalCountsContext.Provider>
  );
}
