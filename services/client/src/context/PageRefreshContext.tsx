import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { PageRefreshContext } from './usePageRefresh';

export function PageRefreshProvider({ children }: { children: ReactNode }) {
  const [revision, setRevision] = useState(0);
  const refreshPage = useCallback(() => setRevision((value) => value + 1), []);
  const value = useMemo(
    () => ({ revision, refreshPage }),
    [revision, refreshPage],
  );
  return (
    <PageRefreshContext.Provider value={value}>
      {children}
    </PageRefreshContext.Provider>
  );
}
