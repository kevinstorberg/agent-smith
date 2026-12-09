import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { api, type NewsFeedPage } from '../api';
import { NEWS_FEED_PAGE_SIZE } from '../constants';
import { usePolling } from './usePolling';
import { usePageLifetime } from './usePageLifetime';

interface FeedView {
  page: NewsFeedPage | null;
  beforeId: number;
  index: number;
  mode: 'latest' | 'history';
}

interface HistoryRequest {
  beforeId: number;
  index: number;
}

function validatePage(page: NewsFeedPage, beforeId?: number, offset = 0): void {
  const hasMore = offset + NEWS_FEED_PAGE_SIZE < page.total;
  if (
    !Array.isArray(page.items) ||
    page.items.length > NEWS_FEED_PAGE_SIZE ||
    !Number.isSafeInteger(page.total) ||
    page.total < 0 ||
    page.items.length !==
      Math.min(NEWS_FEED_PAGE_SIZE, Math.max(0, page.total - offset)) ||
    page.has_more !== hasMore ||
    typeof page.has_more !== 'boolean' ||
    page.items.some(
      (item, index) =>
        !Number.isSafeInteger(item.id) ||
        item.id < 1 ||
        item.id >= Number.MAX_SAFE_INTEGER ||
        (beforeId !== undefined && item.id >= beforeId) ||
        (index > 0 && page.items[index - 1].id <= item.id),
    ) ||
    page.next_after_id !== (page.items[0]?.id ?? 0) ||
    page.next_before_id !== (page.items.at(-1)?.id ?? null) ||
    (page.has_more && !page.items.length)
  ) {
    throw new Error(
      'The news feed returned an invalid page. Retry to load updates.',
    );
  }
}

export function useNewsFeed(followLatest: () => boolean, project = '') {
  const isMounted = usePageLifetime();
  const activeProject = useRef(project);
  const [view, setView] = useState<FeedView>({
    page: null,
    beforeId: 1,
    index: 0,
    mode: 'latest',
  });
  const currentView = useRef(view);
  const follow = useRef(followLatest);
  useLayoutEffect(() => {
    follow.current = followLatest;
  }, [followLatest]);
  const latest = useRef<NewsFeedPage | null>(null);
  const [latestId, setLatestId] = useState(0);
  const newestSeen = useRef(0);
  const latestRequest = useRef(0);
  const navigationRequest = useRef(0);
  const latestInFlight = useRef<number | null>(null);
  const historyInFlight = useRef(false);
  const failedHistory = useRef<HistoryRequest | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [navigating, setNavigating] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [failures, setFailures] = useState(0);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [intervalMs] = useState(() => 3_000 + Math.floor(Math.random() * 300));

  const commitView = useCallback((next: FeedView) => {
    currentView.current = next;
    setView(next);
  }, []);

  useLayoutEffect(() => {
    activeProject.current = project;
    latestRequest.current += 1;
    navigationRequest.current += 1;
    latestInFlight.current = null;
    historyInFlight.current = false;
    failedHistory.current = null;
    latest.current = null;
    newestSeen.current = 0;
    commitView({ page: null, beforeId: 1, index: 0, mode: 'latest' });
    setLatestId(0);
    setRefreshing(false);
    setNavigating(false);
    setRefreshError(null);
    setHistoryError(null);
    setFailures(0);
    setLastUpdated(null);
  }, [project, commitView]);

  const showSnapshot = useCallback(
    (page: NewsFeedPage) => {
      commitView({
        page,
        beforeId: page.next_after_id + 1,
        index: 0,
        mode: 'latest',
      });
    },
    [commitView],
  );

  const refresh = useCallback(
    async ({ show = false, force = false } = {}) => {
      if (project !== activeProject.current) return false;
      if (
        !force &&
        (latestInFlight.current !== null || historyInFlight.current)
      )
        return false;
      const request = ++latestRequest.current;
      latestInFlight.current = request;
      setRefreshing(true);
      try {
        const page = await api.newsFeed.read({ project });
        if (!isMounted() || request !== latestRequest.current) return false;
        validatePage(page);
        // A delayed snapshot must never replace updates observed by a newer read.
        if (page.next_after_id < newestSeen.current) return false;
        newestSeen.current = page.next_after_id;
        latest.current = page;
        setLatestId(page.next_after_id);
        setLastUpdated(new Date());
        setFailures(0);
        setRefreshError(null);
        if (
          show ||
          !currentView.current.page ||
          (currentView.current.mode === 'latest' &&
            follow.current() &&
            !historyInFlight.current)
        ) {
          showSnapshot(page);
        }
        return true;
      } catch (error) {
        if (isMounted() && request === latestRequest.current) {
          setFailures((previous) => previous + 1);
          setRefreshError(
            error instanceof Error ? error.message : String(error),
          );
        }
        return false;
      } finally {
        if (latestInFlight.current === request) {
          latestInFlight.current = null;
          if (isMounted()) setRefreshing(false);
        }
      }
    },
    [isMounted, showSnapshot, project],
  );

  useEffect(() => {
    void refresh({ show: true, force: true });
    return () => {
      latestRequest.current += 1;
      navigationRequest.current += 1;
    };
  }, [refresh]);

  usePolling(
    async () => {
      await refresh();
    },
    { intervalMs, enabled: failures < 3 },
  );

  const loadHistory = useCallback(
    async (target: HistoryRequest) => {
      if (project !== activeProject.current) return false;
      const request = ++navigationRequest.current;
      latestRequest.current += 1;
      latestInFlight.current = null;
      setRefreshing(false);
      historyInFlight.current = true;
      setNavigating(true);
      setHistoryError(null);
      failedHistory.current = target;
      const { beforeId } = target;
      const offset = target.index * NEWS_FEED_PAGE_SIZE;
      try {
        const page = await api.newsFeed.read({ beforeId, offset, project });
        if (!isMounted() || request !== navigationRequest.current) return false;
        validatePage(page, beforeId, offset);
        commitView({ ...target, page, mode: 'history' });
        failedHistory.current = null;
        return true;
      } catch (error) {
        if (isMounted() && request === navigationRequest.current) {
          setHistoryError(
            error instanceof Error ? error.message : String(error),
          );
        }
        return false;
      } finally {
        if (request === navigationRequest.current) {
          historyInFlight.current = false;
          if (isMounted()) setNavigating(false);
        }
      }
    },
    [commitView, isMounted, project],
  );

  async function goToPage(offset: number) {
    const current = currentView.current;
    if (
      historyInFlight.current ||
      !current.page ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= current.page.total ||
      offset % NEWS_FEED_PAGE_SIZE !== 0 ||
      offset === current.index * NEWS_FEED_PAGE_SIZE
    )
      return false;
    return loadHistory({
      beforeId: current.beforeId,
      index: offset / NEWS_FEED_PAGE_SIZE,
    });
  }

  async function backToLatest() {
    navigationRequest.current += 1;
    historyInFlight.current = false;
    setNavigating(false);
    setHistoryError(null);
    failedHistory.current = null;
    if (latest.current) {
      latestRequest.current += 1;
      latestInFlight.current = null;
      setRefreshing(false);
      showSnapshot(latest.current);
      return true;
    }
    return refresh({ show: true, force: true });
  }

  async function refreshAfterPost() {
    navigationRequest.current += 1;
    historyInFlight.current = false;
    failedHistory.current = null;
    setNavigating(false);
    setHistoryError(null);
    return refresh({ show: true, force: true });
  }

  return {
    page: view.page,
    pageNumber: view.index + 1,
    browsingHistory: view.mode === 'history',
    hasNew: latestId > view.beforeId - 1,
    refreshing,
    navigating,
    refreshError,
    historyError,
    paused: failures >= 3,
    lastUpdated,
    goToPage,
    backToLatest,
    retry: () => refresh({ force: true }),
    retryHistory: () =>
      failedHistory.current
        ? loadHistory(failedHistory.current)
        : Promise.resolve(false),
    refreshAfterPost,
  };
}
