import { expect, it } from 'vite-plus/test';
import { HEARTBEAT_RUN_HISTORY, type HeartbeatSignal } from '@flarewatch/shared';
import { createCronHeartbeat, createHeartbeat } from '@flarewatch/shared/testing/monitors';
import { applyPing, evaluateHeartbeat, withMisses } from '../../src/hub/heartbeat';
import { createHub } from '../helpers/hub';

it('keeps a new start in the same second as the previous success', () => {
  const { hub } = createHub();
  const job = createHeartbeat();
  hub.ping(job, 'success', 1000);
  hub.ping(job, 'start', 1000);
  expect(hub.view().monitors[job.id]?.heartbeat?.status).toBe('running');
});

it('dates heartbeat changes at the ping when it arrives during a check run', () => {
  const { hub } = createHub();
  const monitor = createHeartbeat();
  const policy = { gracePeriodSeconds: 0, skipIds: [], skipErrorChanges: false };
  hub.ping(monitor, 'success', 1001);
  hub.ping(monitor, 'fail', 1002);
  const down = hub.record(1000, [{ monitor }], policy);
  expect(down.alerts).toMatchObject([{ kind: 'down', incidentStartTime: 1002, at: 1002 }]);
  expect(down.updates[0]?.checkedAt).toBe(1002);
  hub.confirmAlerts(down.alerts.map((alert) => ({ ...alert, delivered: true })));
  hub.ping(monitor, 'success', 1062);
  const recovery = hub.record(1060, [{ monitor }], policy);
  expect(recovery.alerts).toMatchObject([{ kind: 'recovered', at: 1062 }]);
  expect(hub.view().monitors[monitor.id]?.incidents).toMatchObject([{ start: [1002], end: 1062 }]);
});

it('counts only elapsed deadlines during an outage', () => {
  const { hub } = createHub();
  const monitor = createHeartbeat({ periodSeconds: 60, graceSeconds: 10 });
  hub.ping(monitor, 'success', 1000);
  const misses = () => hub.view().monitors[monitor.id]?.heartbeat?.misses;
  hub.record(1130, [{ monitor }]);
  expect(misses()).toEqual([1070]);
  hub.record(1131, [{ monitor }]);
  expect(misses()).toEqual([1070, 1130]);
});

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
  expect(misses?.slice(-1)).toEqual([now - 5 * 60]);
});

it('keeps period misses aligned to the first deadline after a long outage', () => {
  const monitor = createHeartbeat({ periodSeconds: 60, graceSeconds: 10 });
  const now = 170 + 60 * 1000 + 5;
  const { misses } = withMisses(monitor, { status: 'down', deadline: 170 }, undefined, now);
  expect(misses).toHaveLength(HEARTBEAT_RUN_HISTORY);
  expect(misses?.slice(-1)).toEqual([170 + 60 * 1000]);
});

it('keeps the latest business hours across weekends, with or without prior misses', () => {
  const monitor = createCronHeartbeat({ cron: '0 9-17 * * 1-5' });
  const deadline = utc('2026-12-07T10:00:00Z');
  const down = { status: 'down' as const, deadline };
  const weekdays = [7, 8, 9, 10, 11, 14, 15, 16, 17, 18, 21, 22, 23, 24, 25, 28];
  const deadlines = weekdays.flatMap((day) =>
    Array.from({ length: 9 }, (_, hour) => deadline + (day - 7) * DAY + hour * HOUR),
  );
  const previous = deadlines.slice(0, 30);
  const mid = deadline + 15 * DAY + 1800;
  const beforeGap = deadlines.filter((at) => at <= mid);
  expect(beforeGap.length).toBeGreaterThan(HEARTBEAT_RUN_HISTORY);
  expect(beforeGap.length - previous.length).toBeLessThan(HEARTBEAT_RUN_HISTORY);
  expect(withMisses(monitor, down, previous, mid).misses).toEqual(
    beforeGap.slice(-HEARTBEAT_RUN_HISTORY),
  );

  const end = deadline + 3 * WEEK + 1800;
  const all = deadlines.filter((at) => at <= end);
  expect(all.length - previous.length).toBeGreaterThan(HEARTBEAT_RUN_HISTORY);
  const latest = all.slice(-HEARTBEAT_RUN_HISTORY);
  expect(latest).toHaveLength(HEARTBEAT_RUN_HISTORY);
  expect(withMisses(monitor, down, previous, end).misses).toEqual(latest);
  expect(withMisses(monitor, down, undefined, end).misses).toEqual(latest);
});

it.each([
  ['* * 1 * *', '2026-12-01T00:01:00Z', '2027-01-15T12:00:00Z', '2027-01-02T00:00:00Z'],
  ['* * * 1 *', '2026-02-01T00:00:00Z', '2027-12-31T12:00:00Z', '2027-02-01T00:00:00Z'],
])('retains the final minute of every run in the last burst of %s', (cron, start, end, last) => {
  const monitor = createCronHeartbeat({ cron, graceSeconds: 60 });
  const down = { status: 'down' as const, deadline: utc(start) };
  const expected = Array.from(
    { length: HEARTBEAT_RUN_HISTORY },
    (_, i) => utc(last) - (HEARTBEAT_RUN_HISTORY - 1 - i) * 60,
  );
  expect(withMisses(monitor, down, undefined, utc(end)).misses).toEqual(expected);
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
    deadline,
  ]);
  expect(withMisses(monitor, down, undefined, utc('2026-03-09T09:40:01Z')).misses).toEqual([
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
  const down = { status: 'down' as const, deadline };
  expect(withMisses(monitor, down, undefined, utc('2026-11-02T09:40:00Z')).misses).toEqual([
    deadline,
  ]);
  expect(withMisses(monitor, down, undefined, utc('2026-11-02T09:40:01Z')).misses).toEqual([
    deadline,
    utc('2026-11-02T09:40:00Z'),
  ]);
});
