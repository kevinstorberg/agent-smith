import type { ReactNode } from 'react';
import { PageRefreshProvider } from '../context/PageRefreshContext';
import { ProposalCountsProvider } from '../context/ProposalCountsContext';

export function ProposalReviewProviders({ children }: { children: ReactNode }) {
  return (
    <PageRefreshProvider>
      <ProposalCountsProvider>{children}</ProposalCountsProvider>
    </PageRefreshProvider>
  );
}
