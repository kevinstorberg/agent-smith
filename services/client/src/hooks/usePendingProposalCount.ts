import { useCallback } from 'react';
import { useApiRead } from './useApiRead';
import { usePageVisible } from './usePageVisible';
import { usePolling } from './usePolling';

export function usePendingProposalCount(
  readCounts: () => Promise<{ pending: number }>,
) {
  const visible = usePageVisible();
  const read = useApiRead(
    useCallback(async () => {
      const counts = await readCounts();
      if (!Number.isSafeInteger(counts?.pending) || counts.pending < 0)
        throw new Error('Pending proposal count must be a nonnegative integer');
      return counts.pending;
    }, [readCounts]),
    { enabled: visible },
  );
  usePolling(() => read.refresh({ showLoading: false }), {
    enabled: !read.loading,
  });
  return { count: read.data, error: read.error };
}
