import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { POLL_INTERVAL_MS } from '../constants';
import { usePageVisible } from './usePageVisible';
import { usePageRefresh } from '../context/usePageRefresh';

interface UsePollingOptions {
  enabled?: boolean;
  intervalMs?: number | null;
}

function validateInterval(intervalMs: number) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(
      `usePolling intervalMs must be a positive finite number, got ${intervalMs}`,
    );
  }
}

export function usePolling(
  callback: () => void | Promise<void>,
  { enabled = true, intervalMs = POLL_INTERVAL_MS }: UsePollingOptions = {},
) {
  if (intervalMs !== null) validateInterval(intervalMs);
  const visible = usePageVisible();
  const { revision } = usePageRefresh();
  const observed = useRef(revision);
  const pending = useRef(false);
  const mounted = useRef(false);

  const live = useRef({ callback, enabled, visible });
  const inFlightRef = useRef(false);

  useLayoutEffect(() => {
    live.current = { callback, enabled, visible };
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const tick = useCallback(async function readCurrentPage() {
    if (
      !mounted.current ||
      !live.current.enabled ||
      !live.current.visible ||
      inFlightRef.current
    )
      return;
    inFlightRef.current = true;
    pending.current = false;
    try {
      await live.current.callback();
    } catch {
      // Read callbacks own their visible errors; keep the polling lifecycle alive.
    } finally {
      inFlightRef.current = false;
      if (pending.current) void readCurrentPage();
    }
  }, []);

  useEffect(() => {
    if (revision !== observed.current) {
      observed.current = revision;
      pending.current = true;
    }
    if (pending.current) void tick();
  }, [revision, enabled, visible, tick]);

  useEffect(() => {
    if (!enabled || !visible || intervalMs === null) return undefined;
    const intervalId = window.setInterval(() => void tick(), intervalMs);
    return () => window.clearInterval(intervalId);
  }, [enabled, intervalMs, visible, tick]);
}
