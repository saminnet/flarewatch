import {
  HEARTBEAT_RUN_HISTORY,
  failure,
  formatUtcShort,
  success,
  type CheckResult,
  type HeartbeatMonitor,
  type HeartbeatRun,
  type HeartbeatSignal,
  type HeartbeatState,
} from '@flarewatch/shared';
import { deadlineAfter, dueTimesAfter, nextDueAfter } from '@flarewatch/shared/schedule';

export type PingKind = 'success' | 'start' | 'fail';

type Evaluation = { result?: CheckResult; heartbeat: HeartbeatState };

function withStatus(
  signal: HeartbeatSignal,
  status: HeartbeatState['status'],
  deadline?: number,
): HeartbeatState {
  return { ...signal, status, ...(deadline !== undefined && { deadline }) };
}

/** A job's status at `now` from its last pings. Pending and running jobs have no check result. */
export function evaluateHeartbeat(
  monitor: HeartbeatMonitor,
  signal: HeartbeatSignal,
  now: number,
): Evaluation {
  const { lastSuccess, lastFail, lastStart } = signal;
  if (lastSuccess === undefined && lastFail === undefined && lastStart === undefined) {
    return { heartbeat: withStatus(signal, 'pending') };
  }

  const dueDeadline = lastSuccess === undefined ? undefined : deadlineAfter(monitor, lastSuccess);
  if (lastFail !== undefined) {
    return {
      result: failure('Job reported failure'),
      heartbeat: withStatus(signal, 'down', dueDeadline),
    };
  }

  const deadline = Math.max(
    dueDeadline ?? Number.NEGATIVE_INFINITY,
    lastStart === undefined ? Number.NEGATIVE_INFINITY : lastStart + monitor.graceSeconds,
  );
  const overdue = (): Evaluation => ({
    result: failure(
      `No heartbeat since ${formatUtcShort((lastSuccess ?? lastStart)!)} (expected by ${formatUtcShort(deadline)})`,
    ),
    heartbeat: withStatus(signal, 'down', deadline),
  });

  if (lastStart !== undefined && (lastSuccess === undefined || lastStart >= lastSuccess)) {
    return now <= deadline ? { heartbeat: withStatus(signal, 'running', deadline) } : overdue();
  }
  if (now <= deadline - monitor.graceSeconds) {
    return { result: success(0), heartbeat: withStatus(signal, 'up', deadline) };
  }
  if (now <= deadline) {
    return { result: success(0), heartbeat: withStatus(signal, 'late', deadline) };
  }
  return overdue();
}

export function withMisses(
  monitor: HeartbeatMonitor,
  heartbeat: HeartbeatState,
  previousMisses: number[] | undefined,
  now: number,
): HeartbeatState {
  const next: HeartbeatState = previousMisses?.length
    ? { ...heartbeat, misses: previousMisses }
    : heartbeat;
  if (next.status !== 'down' || next.lastFail !== undefined || next.deadline === undefined) {
    return next;
  }

  const grace = monitor.graceSeconds;
  const lastMiss = previousMisses?.[previousMisses.length - 1];
  let firstDue = next.deadline - grace;
  if (lastMiss !== undefined) {
    const previousDue = next.lastMissDue ?? lastMiss - grace;
    firstDue = Math.max(firstDue, nextDueAfter(monitor, previousDue));
  }
  const lastElapsedDue = now - grace - 1;
  if (firstDue > lastElapsedDue) return next;
  const later = dueTimesAfter(monitor, firstDue, lastElapsedDue, HEARTBEAT_RUN_HISTORY);
  const misses = [...(previousMisses ?? []), firstDue + grace, ...later.map((due) => due + grace)];
  // With shorter grace, a later occurrence can have an earlier deadline.
  if (lastMiss !== undefined && firstDue + grace < lastMiss) misses.sort((a, b) => a - b);
  return {
    ...next,
    lastMissDue: later[later.length - 1] ?? firstDue,
    misses: misses.slice(-HEARTBEAT_RUN_HISTORY),
  };
}

function appendRun(runs: HeartbeatRun[] | undefined, run: HeartbeatRun): HeartbeatRun[] {
  const next = [...(runs ?? [])];
  const last = next[next.length - 1];
  if (last && last.outcome === run.outcome && Math.abs(run.at - last.at) < 30) {
    next[next.length - 1] = run;
  } else {
    next.push(run);
  }
  return next.slice(-HEARTBEAT_RUN_HISTORY);
}

export function applyPing(
  monitor: HeartbeatMonitor,
  signal: HeartbeatSignal,
  kind: PingKind,
  now: number,
  message?: string,
  exitCode?: number,
): HeartbeatSignal {
  const next = { ...signal };
  const makeRun = (outcome: HeartbeatRun['outcome'], lateSec?: number): HeartbeatRun => ({
    at: now,
    outcome,
    ...(signal.lastStart !== undefined && { startedAt: signal.lastStart }),
    ...(lateSec !== undefined && { lateSec }),
  });

  if (kind === 'success') {
    const { deadline } = evaluateHeartbeat(monitor, signal, now).heartbeat;
    const run =
      deadline !== undefined && now > deadline ? makeRun('late', now - deadline) : makeRun('ok');
    next.runs = appendRun(signal.runs, run);
    next.lastSuccess = now;
    delete next.lastMissDue;
    delete next.lastFail;
    delete next.lastStart;
    delete next.message;
    delete next.exitCode;
  } else if (kind === 'start') {
    next.lastStart = now;
  } else {
    next.runs = appendRun(signal.runs, makeRun('fail'));
    next.lastFail = now;
    delete next.lastStart;
    if (exitCode !== undefined) {
      next.exitCode = exitCode;
      next.message = `exit ${exitCode}`;
    } else {
      delete next.exitCode;
      next.message = message ?? '';
    }
  }
  return next;
}
