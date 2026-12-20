import { useState, useEffect, useEffectEvent } from 'react';
import { staleAtMs, stepRefresh, type RefreshState } from './auto-refresh';
import { useQueryClient } from '@tanstack/react-query';
import { useWindowVisibility } from './use-window-visibility';
import { useHydrated } from './use-hydrated';
import { qk } from '@/lib/query/keys';
import { REFRESH_THRESHOLD_SECONDS, AUTO_REFRESH_MIN_OPEN_SECONDS, TIME_MS } from '@/lib/constants';

interface UseAutoRefreshOptions {
  lastUpdate: number; // Unix timestamp in seconds
}

interface UseAutoRefreshReturn {
  currentTime: number;
  isHydrated: boolean;
  isStale: boolean;
  willRefreshSoon: boolean;
  refreshCountdown: number | null;
}

export function useAutoRefresh({ lastUpdate }: UseAutoRefreshOptions): UseAutoRefreshReturn {
  const isWindowVisible = useWindowVisibility();
  const isHydrated = useHydrated();

  const [state, setState] = useState<RefreshState>({
    status: 'waiting',
    currentTime: lastUpdate,
  });
  useRefreshTimer({ lastUpdate, onRefreshTick: setState });
  const currentTime = state.currentTime;
  const openTime = state.status === 'open' ? state.openTime : lastUpdate;

  // Use stable time for SSR to avoid hydration mismatch
  const displayTime = isHydrated ? currentTime : lastUpdate;
  const displayOpenTime = isHydrated ? openTime : lastUpdate;

  const dataAge = displayTime - lastUpdate;
  const isStale = displayTime * TIME_MS.SECOND > staleAtMs(lastUpdate);
  const pageOpenedLongEnough = currentTime - displayOpenTime > AUTO_REFRESH_MIN_OPEN_SECONDS;
  const needsRefresh = dataAge > REFRESH_THRESHOLD_SECONDS;
  const willRefreshSoon = needsRefresh && pageOpenedLongEnough && isWindowVisible;
  const refreshCountdown = needsRefresh
    ? Math.max(0, AUTO_REFRESH_MIN_OPEN_SECONDS - (currentTime - displayOpenTime))
    : null;

  return {
    currentTime: displayTime,
    isHydrated,
    isStale,
    willRefreshSoon,
    refreshCountdown,
  };
}

interface RefreshTimerOptions {
  lastUpdate?: number;
  latencyMonitorId?: string;
  onRefreshTick?: (state: RefreshState) => void;
  onClockTick?: (nowMs: number) => void;
}

export function useRefreshTimer({
  lastUpdate,
  latencyMonitorId,
  onRefreshTick,
  onClockTick,
}: RefreshTimerOptions): void {
  const queryClient = useQueryClient();
  const period = lastUpdate === undefined ? TIME_MS.MINUTE : TIME_MS.SECOND;
  const clockTick = useEffectEvent((nowMs: number) => onClockTick?.(nowMs));
  const crossedStaleThreshold = useEffectEvent((fromMs: number, toMs: number) => {
    if (!lastUpdate) return false;
    const staleAt = staleAtMs(lastUpdate);
    return fromMs <= staleAt && toMs > staleAt;
  });
  const refreshTick = useEffectEvent((previous: RefreshState | undefined, nowMs: number) => {
    if (lastUpdate === undefined) return previous;
    const transition = stepRefresh(previous ?? { status: 'waiting', currentTime: lastUpdate }, {
      type: 'tick',
      time: Math.round(nowMs / 1000),
      visible: document.visibilityState === 'visible',
      lastUpdate,
    });
    onRefreshTick?.(transition.state);
    if (transition.invalidate) {
      const options = { cancelRefetch: false };
      void queryClient.invalidateQueries({ queryKey: qk.snapshot }, options);
      if (latencyMonitorId !== undefined) {
        void queryClient.refetchQueries(
          { queryKey: qk.latency(latencyMonitorId), exact: true, type: 'active', stale: true },
          options,
        );
      }
    }
    return transition.state;
  });

  useEffect(() => {
    let previous: RefreshState | undefined;
    let lastClockAt = Date.now();
    const initialClock = setTimeout(() => clockTick(Date.now()), 0);
    const interval = setInterval(() => {
      const nowMs = Date.now();
      previous = refreshTick(previous, nowMs);
      if (
        period === TIME_MS.MINUTE ||
        Math.abs(nowMs - lastClockAt) >= TIME_MS.MINUTE ||
        crossedStaleThreshold(lastClockAt, nowMs)
      ) {
        lastClockAt = nowMs;
        clockTick(nowMs);
      }
    }, period);
    return () => {
      clearTimeout(initialClock);
      clearInterval(interval);
    };
  }, [period]);
}
