import { Cron } from 'croner';
import { knownZone } from './maintenance';
import { DEFAULT_TIMEZONE } from './utils';

/** When a heartbeat is due: every `periodSeconds`, or at the times a five-field `cron` names in `timezone`. */
export type HeartbeatSchedule =
  | { periodSeconds: number; cron?: never; timezone?: never }
  | { cron: string; timezone?: string; periodSeconds?: never };

/** Raw schedule fields as they appear on a config or public monitor object. */
export type ScheduleFields = {
  periodSeconds?: number | undefined;
  cron?: string | undefined;
  timezone?: string | undefined;
};

const CRON_FIELDS = 5;

/** Any date works: a five-field expression has no year, so whether it ever fires doesn't depend on it. */
const REACHABILITY_REFERENCE = new Date('2026-01-01T00:00:00Z');
const MAX_CACHED_CRONS = 64;

// Without a callback a Cron keeps no state between nextRun and previousRuns calls, so callers share one.
const crons = new Map<string, Cron>();

// Day of month OR day of week when both are restricted, as in Vixie cron and healthchecks.io.
function parseCron(cron: string, timezone: string | undefined): Cron {
  return new Cron(cron, { timezone: timezone ?? DEFAULT_TIMEZONE, domAndDow: false });
}

function cronOf(cron: string, timezone: string | undefined): Cron {
  const key = `${timezone ?? DEFAULT_TIMEZONE}\n${cron}`;
  let parsed = crons.get(key);
  if (!parsed) {
    if (crons.size >= MAX_CACHED_CRONS) crons.clear();
    parsed = parseCron(cron, timezone);
    crons.set(key, parsed);
  }
  return parsed;
}

/** First due time in unix seconds strictly after `afterSec`. */
export function nextDueAfter(schedule: HeartbeatSchedule, afterSec: number): number {
  if (schedule.cron === undefined) return afterSec + schedule.periodSeconds;
  const next = cronOf(schedule.cron, schedule.timezone).nextRun(new Date(afterSec * 1000));
  if (next === null) throw new Error(`cron never fires: ${schedule.cron}`);
  return Math.floor(next.getTime() / 1000);
}

/** When a job that last ran at `afterSec` goes down: its next due time plus `graceSeconds`. */
export function deadlineAfter(
  schedule: HeartbeatSchedule & { graceSeconds: number },
  afterSec: number,
): number {
  return nextDueAfter(schedule, afterSec) + schedule.graceSeconds;
}

/**
 * Latest `limit` due times of `schedule` in unix seconds within `(afterSec, untilSec]`,
 * oldest first.
 */
export function dueTimesAfter(
  schedule: HeartbeatSchedule,
  afterSec: number,
  untilSec: number,
  limit: number,
): number[] {
  if (afterSec >= untilSec || limit <= 0) return [];
  if (schedule.cron === undefined) {
    const count = Math.floor((untilSec - afterSec) / schedule.periodSeconds);
    const skipped = Math.max(0, count - limit);
    return Array.from(
      { length: count - skipped },
      (_, i) => afterSec + (skipped + i + 1) * schedule.periodSeconds,
    );
  }
  const cron = cronOf(schedule.cron, schedule.timezone);
  const due: number[] = [];
  let before = new Date((Math.floor(untilSec) + 1) * 1000);
  while (due.length < limit) {
    const [run] = cron.previousRuns(1, before); // a run exactly at `before` is excluded
    if (run === undefined) break;
    const at = Math.floor(run.getTime() / 1000);
    if (at <= afterSec) break;
    due.push(at);
    before = run;
  }
  return due.reverse();
}

/** The first thing wrong with a schedule as written in the config, or null. */
export function scheduleIssue(schedule: ScheduleFields): string | null {
  const { periodSeconds, cron, timezone } = schedule;
  if ((periodSeconds === undefined) === (cron === undefined)) {
    return 'HEARTBEAT needs exactly one of periodSeconds or cron';
  }
  if (cron === undefined) return timezone === undefined ? null : 'timezone needs cron';
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== CRON_FIELDS) return 'cron must have 5 fields';
  if (cron !== fields.join(' ')) return 'cron fields must be separated by single spaces';
  if (timezone !== undefined && knownZone(timezone) === undefined) {
    return 'timezone is not a valid IANA zone';
  }
  try {
    return parseCron(cron, timezone).nextRun(REACHABILITY_REFERENCE) === null
      ? 'cron never fires'
      : null;
  } catch {
    return 'cron is not a valid expression';
  }
}
