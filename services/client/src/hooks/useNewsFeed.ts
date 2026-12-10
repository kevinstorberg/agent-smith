import { useCallback, useState } from 'react';
import { api } from '../api';
import { usePagedFeed, type FeedPageQuery } from './usePagedFeed';

export function useNewsFeed(followLatest: () => boolean, project = '') {
  const [intervalMs] = useState(() => 3_000 + Math.floor(Math.random() * 300));
  const read = useCallback(
    (query: FeedPageQuery) => api.newsFeed.read({ ...query, project }),
    [project],
  );
  return usePagedFeed({ scope: project, read, followLatest, intervalMs });
}
