import { createContext, useContext } from 'react';

export const PageRefreshContext = createContext({
  revision: 0,
  refreshPage: () => {},
});

export function usePageRefresh() {
  return useContext(PageRefreshContext);
}
