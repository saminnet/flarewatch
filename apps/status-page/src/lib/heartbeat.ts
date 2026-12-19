import type { HeartbeatRun, HeartbeatStatus, StatusView } from '@flarewatch/shared';
import { HEARTBEAT_RUN_HISTORY } from '@flarewatch/shared';
import type { PublicMonitor } from '@/lib/public-view';

export type HeartbeatView = {
  phase: HeartbeatStatus;
  /** Last finished run, success or failure. */
  lastRunSec?: number;
  lastResult?: 'success' | 'fail';
  deadlineSec?: number;
  /** Up phase only: worker deadline minus graceSeconds. The checker deadline includes grace; this does not. */
  nextDueSec?: number;
  startedSec?: number;
  /** Duration of the last finished run, from the run's own startedAt. */
  lastDurationSec?: number;
  /** Failure reason reported by the job, capped by the ping handler. */
  message?: string;
  /** Recent run outcomes incl. cron-detected misses, oldest first. */
  runs?: HeartbeatRun[];
  /** Last check run (unix seconds), which anchors elapsed-time facts. */
  nowSec: number;
};

/** Ping runs plus cron-detected deadline misses, oldest first, capped at HEARTBEAT_RUN_HISTORY. */
export function mergeHeartbeatRuns(
  runs: HeartbeatRun[] | undefined,
  misses: number[] | undefined,
): HeartbeatRun[] {
  return [...(runs ?? []), ...(misses ?? []).map((at): HeartbeatRun => ({ at, outcome: 'miss' }))]
    .sort((a, b) => a.at - b.at)
    .slice(-HEARTBEAT_RUN_HISTORY);
}

// Worker-authored phase and deadline keep server and browser rendering identical.
export function deriveHeartbeat(
  monitor: Pick<PublicMonitor, 'id' | 'method' | 'graceSeconds'>,
  state: StatusView,
): HeartbeatView | null {
  if (monitor.method !== 'HEARTBEAT') return null;

  const signal = state.monitors[monitor.id]?.heartbeat;
  if (!signal) return { phase: 'pending', nowSec: state.lastUpdate };

  const { status, deadline, lastSuccess, lastFail, lastStart, message, runs, misses } = signal;
  const failed = lastFail !== undefined;
  const lastRunSec = failed ? lastFail : lastSuccess;
  const mergedRuns = mergeHeartbeatRuns(runs, misses);
  const lastPing = runs?.[runs.length - 1];
  const lastDurationSec =
    lastPing?.startedAt !== undefined && lastPing.startedAt < lastPing.at
      ? lastPing.at - lastPing.startedAt
      : undefined;

  return {
    phase: status,
    nowSec: state.lastUpdate,
    ...(lastRunSec !== undefined && { lastRunSec, lastResult: failed ? 'fail' : 'success' }),
    ...(status === 'up' &&
      deadline !== undefined &&
      monitor.graceSeconds !== undefined && {
        nextDueSec: deadline - monitor.graceSeconds,
      }),
    ...(deadline !== undefined && { deadlineSec: deadline }),
    ...(lastDurationSec !== undefined && { lastDurationSec }),
    ...(lastStart !== undefined && { startedSec: lastStart }),
    ...(message && { message }),
    ...(mergedRuns.length > 0 && { runs: mergedRuns }),
  };
}
