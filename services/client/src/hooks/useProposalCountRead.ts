import { useCallback, useRef } from 'react';
import { useApiRead } from './useApiRead';
import { usePageVisible } from './usePageVisible';
import { usePolling } from './usePolling';

export function useProposalCountRead<T extends { pending: number }>(
  readCounts: () => Promise<T>,
  refreshRevision = 0,
) {
  const visible = usePageVisible();
  const inFlight = useRef<{
    read: typeof readCounts;
    promise: Promise<T>;
  } | null>(null);
  const read = useApiRead(
    useCallback(() => {
      if (inFlight.current?.read === readCounts)
        return inFlight.current.promise;
      const request = {
        read: readCounts,
        promise: Promise.resolve()
          .then(readCounts)
          .then((counts) => {
            if (!Number.isSafeInteger(counts?.pending) || counts.pending < 0)
              throw new Error(
                'Pending proposal count must be a nonnegative integer',
              );
            return counts;
          }),
      };
      inFlight.current = request;
      request.promise = request.promise.finally(() => {
        if (inFlight.current === request) inFlight.current = null;
      });
      return request.promise;
    }, [readCounts]),
    { enabled: visible },
  );
  usePolling(() => read.refresh({ showLoading: false }), {
    enabled: !read.loading,
    refreshRevision,
  });
  return read;
}
