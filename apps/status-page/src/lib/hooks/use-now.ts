import { useState } from 'react';
import { useRefreshTimer } from './use-auto-refresh';
import { useHydrated } from './use-hydrated';

interface UseNowOptions {
  serverTime: number;
  lastUpdate?: number;
  latencyMonitorId?: string;
}

/** Returns `serverTime` until hydration completes to avoid an SSR mismatch, then live time. */
export function useNow({ serverTime, lastUpdate, latencyMonitorId }: UseNowOptions): number {
  const isHydrated = useHydrated();
  const [clientTime, setClientTime] = useState(serverTime);

  useRefreshTimer({ lastUpdate, latencyMonitorId, onClockTick: setClientTime });

  return isHydrated ? clientTime : serverTime;
}
