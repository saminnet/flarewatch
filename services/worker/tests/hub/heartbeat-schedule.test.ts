import { expect, it } from 'vite-plus/test';
import {
  HEARTBEAT_RUN_HISTORY,
  nextDueAfter,
  type HeartbeatMonitor,
  type HeartbeatSignal,
} from '@flarewatch/shared';
import { createCronHeartbeat, createHeartbeat } from '@flarewatch/shared/testing/monitors';
import { applyPing, evaluateHeartbeat, withMisses } from '../../src/hub/heartbeat';

const utc = (iso: string) => Date.parse(iso) / 1000;
const WEDNESDAY = '2026-12-09T10:00:00Z';
const HOUR = 3600;
const DAY = 86400;
const WEEK = 7 * DAY;

it('evaluates a cron job against its next fire time plus grace', () => {
  const monitor = createCronHeartbeat();
  const signal: HeartbeatSignal = { lastSuccess: utc('2026-12-09T10:20:00Z') };
  const deadline = utc('2026-12-16T11:00:00Z');
  const at = (iso: string) => evaluateHeartbeat(monitor, signal, utc(iso));

  expect(at('2026-12-16T09:59:59Z').heartbeat).toMatchObject({ status: 'up', deadline });
  expect(at('2026-12-16T10:00:00Z').heartbeat).toMatchObject({ status: 'up', deadline });
  expect(at('2026-12-16T10:00:01Z').heartbeat).toMatchObject({ status: 'late', deadline });
  expect(at('2026-12-16T11:00:00Z').heartbeat.status).toBe('late');
  expect(at('2026-12-16T11:00:01Z')).toMatchObject({
    result: { ok: false },
    heartbeat: { status: 'down', deadline },
  });
});

it('expects the run after a long overrun at the following fire time', () => {
  const monitor = createCronHeartbeat();
  const signal: HeartbeatSignal = {
    lastStart: utc(WEDNESDAY),
    lastSuccess: utc('2026-12-10T06:00:00Z'),
  };
  const { heartbeat } = evaluateHeartbeat(monitor, signal, utc('2026-12-10T07:00:00Z'));
  expect(heartbeat).toMatchObject({ status: 'up', deadline: utc('2026-12-16T11:00:00Z') });
});

it('keeps the next due time plus grace as the deadline for an early start, and extends it for a late one', () => {
  const monitor = createCronHeartbeat();
  const prior: HeartbeatSignal = { lastSuccess: utc('2026-12-02T10:05:00Z') };
  const startedAt = (start: string) => {
    const started = applyPing(monitor, prior, 'start', utc(start));
    return evaluateHeartbeat(monitor, started, utc(start)).heartbeat;
  };

  expect(startedAt('2026-12-04T08:00:00Z')).toMatchObject({
    status: 'running',
    deadline: utc('2026-12-09T11:00:00Z'),
  });
  expect(startedAt('2026-12-09T10:30:00Z')).toMatchObject({
    status: 'running',
    deadline: utc('2026-12-09T11:30:00Z'),
  });
  expect(startedAt('2026-12-09T12:00:00Z')).toMatchObject({
    status: 'running',
    deadline: utc('2026-12-09T13:00:00Z'),
  });
});

it('is pending before its first ping', () => {
  expect(evaluateHeartbeat(createCronHeartbeat(), {}, utc(WEDNESDAY))).toEqual({
    heartbeat: { status: 'pending' },
  });
});

it('keeps the deadline after the last success once the job reports a failure', () => {
  const monitor = createCronHeartbeat();
  const signal: HeartbeatSignal = {
    lastSuccess: utc('2026-12-02T10:05:00Z'),
    lastFail: utc('2026-12-05T08:00:00Z'),
  };
  expect(evaluateHeartbeat(monitor, signal, utc('2026-12-05T08:00:01Z'))).toMatchObject({
    result: { ok: false },
    heartbeat: { status: 'down', deadline: utc('2026-12-09T11:00:00Z') },
  });
});

it('records a cron success as late only after the fire time plus grace', () => {
  const monitor = createCronHeartbeat();
  const signal: HeartbeatSignal = { lastSuccess: utc('2026-12-02T10:05:00Z') };
  const run = (iso: string) => applyPing(monitor, signal, 'success', utc(iso)).runs?.[0];
  expect(run('2026-12-09T11:00:00Z')).toEqual({ at: utc('2026-12-09T11:00:00Z'), outcome: 'ok' });
  expect(run('2026-12-09T11:00:01Z')).toEqual({
    at: utc('2026-12-09T11:00:01Z'),
    outcome: 'late',
    lateSec: 1,
  });
  expect(run('2026-12-09T11:30:00Z')?.lateSec).toBe(1800);
});

it('appends one miss per missed cron deadline', () => {
  const monitor = createCronHeartbeat();
  const deadline = utc('2026-12-09T11:00:00Z');
  const down = { status: 'down' as const, deadline };
  const now = deadline + 2 * WEEK + HOUR;
  expect(withMisses(monitor, down, undefined, now).misses).toEqual([
    deadline,
    deadline + WEEK,
    deadline + 2 * WEEK,
  ]);
  expect(withMisses(monitor, down, [deadline, deadline + WEEK], now).misses).toEqual([
    deadline,
    deadline + WEEK,
    deadline + 2 * WEEK,
  ]);
});

it('bounds the misses of a frequent schedule after a week down', () => {
  const monitor = createCronHeartbeat({ cron: '*/5 * * * *', graceSeconds: 60 });
  const deadline = utc(WEDNESDAY) + 60;
  const now = deadline + WEEK;
  const { misses } = withMisses(monitor, { status: 'down', deadline }, undefined, now);
  expect(misses).toHaveLength(HEARTBEAT_RUN_HISTORY);
  expect(misses?.slice(-1)).toEqual([now]);
});

it('keeps period misses aligned to the first deadline after a long outage', () => {
  const monitor = createHeartbeat({ periodSeconds: 60, graceSeconds: 10 });
  const now = 170 + 60 * 1000 + 5;
  const { misses } = withMisses(monitor, { status: 'down', deadline: 170 }, undefined, now);
  expect(misses).toHaveLength(HEARTBEAT_RUN_HISTORY);
  expect(misses?.slice(-1)).toEqual([170 + 60 * 1000]);
});

function stepMisses(monitor: HeartbeatMonitor, firstMiss: number, now: number): number[] {
  const misses: number[] = [];
  for (
    let miss = firstMiss;
    miss <= now;
    miss = nextDueAfter(monitor, miss - monitor.graceSeconds) + monitor.graceSeconds
  ) {
    misses.push(miss);
  }
  return misses;
}

it('keeps the full history of misses for an irregular business-hours cron down for 3 weeks', () => {
  const monitor = createCronHeartbeat({ cron: '0 9-17 * * 1-5' });
  const deadline = utc('2026-12-07T10:00:00Z');
  const now = deadline + 3 * WEEK + 30 * 60;
  const expected = stepMisses(monitor, deadline, now).slice(-HEARTBEAT_RUN_HISTORY);
  const { misses } = withMisses(monitor, { status: 'down', deadline }, undefined, now);

  expect(expected).toHaveLength(HEARTBEAT_RUN_HISTORY);
  expect(misses).toHaveLength(HEARTBEAT_RUN_HISTORY);
  expect(misses).toEqual(expected);
});

it('retains 1st-of-month misses across a month boundary into a quiet stretch', () => {
  const monitor = createCronHeartbeat({ cron: '* * 1 * *', graceSeconds: 60 });
  const deadline = utc('2026-12-01T00:01:00Z');
  const now = utc('2027-01-15T12:00:00Z');
  const expected = stepMisses(monitor, utc('2027-01-01T22:31:00Z'), now);
  const { misses } = withMisses(monitor, { status: 'down', deadline }, undefined, now);

  expect(expected).toHaveLength(HEARTBEAT_RUN_HISTORY);
  expect(misses).toEqual(expected);
  expect(misses?.slice(-1)).toEqual([utc('2027-01-02T00:00:00Z')]);
});

it('continues cleanly from previousMisses after a long gap without holes or duplicates', () => {
  const monitor = createCronHeartbeat({ cron: '0 9-17 * * 1-5' });
  const deadline = utc('2026-12-07T10:00:00Z');
  const down = { status: 'down' as const, deadline };

  // Gap where previousMisses plus new misses exceed history, keeping part of previousMisses.
  const midNow = deadline + 15 * DAY + 30 * 60;
  const midAll = stepMisses(monitor, deadline, midNow);
  const previous = midAll.slice(0, 30);
  expect(midAll.length).toBeGreaterThan(HEARTBEAT_RUN_HISTORY);
  expect(midAll.length - previous.length).toBeLessThan(HEARTBEAT_RUN_HISTORY);
  expect(withMisses(monitor, down, previous, midNow).misses).toEqual(
    midAll.slice(-HEARTBEAT_RUN_HISTORY),
  );

  // Longer gap where new misses alone exceed history, so no hole can appear after previousMisses.
  const longNow = deadline + 3 * WEEK + 30 * 60;
  const longAll = stepMisses(monitor, deadline, longNow);
  expect(longAll.length - previous.length).toBeGreaterThan(HEARTBEAT_RUN_HISTORY);
  expect(withMisses(monitor, down, previous, longNow).misses).toEqual(
    longAll.slice(-HEARTBEAT_RUN_HISTORY),
  );
});

it('stays bounded when a long quiet gap is followed by a dense burst', () => {
  const monitor = createCronHeartbeat({ cron: '* * * 1 *', graceSeconds: 60 });
  const deadline = utc('2026-02-01T00:00:00Z');
  const now = utc('2027-12-31T12:00:00Z');
  const expected = stepMisses(monitor, utc('2027-01-31T22:31:00Z'), now);
  const { misses } = withMisses(monitor, { status: 'down', deadline }, undefined, now);

  expect(expected).toHaveLength(HEARTBEAT_RUN_HISTORY);
  expect(misses).toEqual(expected);
});

it('records a miss for a hung cron /start run at lastStart + grace followed by later fires', () => {
  const monitor = createCronHeartbeat();
  const startedAt = utc('2026-12-10T06:00:00Z');
  const signal = applyPing(monitor, {}, 'start', startedAt);
  const now = startedAt + 2 * WEEK;
  const { heartbeat } = evaluateHeartbeat(monitor, signal, now);

  expect(heartbeat).toMatchObject({ status: 'down', deadline: startedAt + HOUR });
  expect(withMisses(monitor, heartbeat, undefined, now).misses).toEqual([
    startedAt + HOUR,
    utc('2026-12-16T11:00:00Z'),
    utc('2026-12-23T11:00:00Z'),
  ]);
});

it('follows the Los Angeles wall clock across a spring-forward jump', () => {
  // 2026-03-08 02:00 PST jumps to 03:00 PDT (10:00Z), so a 02:30 job is due at 03:00 PDT.
  const monitor = createCronHeartbeat({
    cron: '30 2 * * *',
    timezone: 'America/Los_Angeles',
    graceSeconds: 600,
  });
  const signal: HeartbeatSignal = { lastSuccess: utc('2026-03-07T10:30:00Z') };
  const deadline = utc('2026-03-08T10:10:00Z');
  const at = (iso: string) => evaluateHeartbeat(monitor, signal, utc(iso));

  expect(at('2026-03-08T09:59:59Z').heartbeat).toMatchObject({ status: 'up', deadline });
  expect(at('2026-03-08T10:10:00Z').heartbeat).toMatchObject({ status: 'late', deadline });
  expect(at('2026-03-08T10:10:01Z').heartbeat).toMatchObject({ status: 'down', deadline });

  const down = { status: 'down' as const, deadline };
  expect(withMisses(monitor, down, undefined, utc('2026-03-09T09:40:00Z')).misses).toEqual([
    utc('2026-03-08T10:10:00Z'),
    utc('2026-03-09T09:40:00Z'),
  ]);
  const ping = (iso: string) => applyPing(monitor, signal, 'success', utc(iso)).runs?.[0]?.outcome;
  expect(ping('2026-03-08T10:10:00Z')).toBe('ok');
  expect(ping('2026-03-08T10:10:01Z')).toBe('late');
});

it('records one miss on a Los Angeles fall-back day for a fixed-time job', () => {
  // 2026-11-01 02:00 PDT falls back to 01:00 PST, so 01:30 happens twice but is due once, at 01:30 PDT.
  const monitor = createCronHeartbeat({
    cron: '30 1 * * *',
    timezone: 'America/Los_Angeles',
    graceSeconds: 600,
  });
  const signal: HeartbeatSignal = { lastSuccess: utc('2026-10-31T08:30:00Z') };
  const deadline = utc('2026-11-01T08:40:00Z');

  expect(evaluateHeartbeat(monitor, signal, utc('2026-11-01T08:40:01Z')).heartbeat).toMatchObject({
    status: 'down',
    deadline,
  });
  expect(
    withMisses(monitor, { status: 'down', deadline }, undefined, utc('2026-11-02T09:40:00Z'))
      .misses,
  ).toEqual([utc('2026-11-01T08:40:00Z'), utc('2026-11-02T09:40:00Z')]);
});
