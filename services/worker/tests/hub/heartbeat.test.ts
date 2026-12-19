import { createHub } from '../helpers/hub';
import { expect, it } from 'vite-plus/test';
import type { HeartbeatSignal } from '@flarewatch/shared';
import { createHeartbeat } from '@flarewatch/shared/testing/monitors';
import { applyPing, evaluateHeartbeat, type PingKind } from '../../src/hub/heartbeat';

it('replays pending, up, running, late and down across pings and clock checks', () => {
  const monitor = createHeartbeat({ periodSeconds: 60, graceSeconds: 10 });
  const events: (
    | { kind: PingKind; at: number; message?: string }
    | { kind: 'clock'; at: number; status: string; ok?: boolean; deadline?: number }
  )[] = [
    { kind: 'clock', at: 0, status: 'pending' },
    { kind: 'success', at: 100 },
    { kind: 'clock', at: 160, status: 'up', ok: true, deadline: 170 },
    { kind: 'clock', at: 161, status: 'late', ok: true, deadline: 170 },
    { kind: 'clock', at: 170, status: 'late', ok: true, deadline: 170 },
    { kind: 'clock', at: 171, status: 'down', ok: false, deadline: 170 },
    { kind: 'start', at: 180 },
    { kind: 'clock', at: 190, status: 'running', deadline: 190 },
    { kind: 'clock', at: 191, status: 'down', ok: false, deadline: 190 },
    { kind: 'fail', at: 192, message: 'Backup failed' },
    { kind: 'clock', at: 192, status: 'down', ok: false, deadline: 170 },
    { kind: 'start', at: 193 },
    { kind: 'clock', at: 193, status: 'down', ok: false, deadline: 170 },
    { kind: 'success', at: 194 },
    { kind: 'clock', at: 194, status: 'up', ok: true, deadline: 264 },
  ];
  let signal: HeartbeatSignal = {};
  for (const event of events) {
    if (event.kind === 'clock') {
      const evaluation = evaluateHeartbeat(monitor, signal, event.at);
      expect(evaluation.heartbeat.status).toBe(event.status);
      expect(evaluation.heartbeat.deadline).toBe(event.deadline);
      expect(evaluation.result?.ok).toBe(event.ok);
    } else {
      const previous = structuredClone(signal);
      const next = applyPing(monitor, signal, event.kind, event.at, event.message);
      expect(signal).toEqual(previous);
      signal = next;
    }
  }
  expect(signal).toEqual({
    lastSuccess: 194,
    runs: [
      { at: 100, outcome: 'ok' },
      { at: 192, outcome: 'fail', startedAt: 180 },
      { at: 194, outcome: 'late', startedAt: 193, lateSec: 24 },
    ],
  });
});

it('calls a success late only once it is past the deadline, and records how far', () => {
  const monitor = createHeartbeat({ periodSeconds: 60, graceSeconds: 10 });
  const run = (at: number) => applyPing(monitor, { lastSuccess: 100 }, 'success', at).runs?.[0];
  expect(run(170)).toEqual({ at: 170, outcome: 'ok' });
  expect(run(171)).toEqual({ at: 171, outcome: 'late', lateSec: 1 });
});

it('keeps a late run lateSec when the period or grace changes, and measures the next run anew', () => {
  const before = createHeartbeat({ periodSeconds: 60, graceSeconds: 10 });
  const after = createHeartbeat({ periodSeconds: 300, graceSeconds: 0 });
  const late = applyPing(before, { lastSuccess: 100 }, 'success', 200);
  expect(late.runs).toEqual([{ at: 200, outcome: 'late', lateSec: 30 }]);

  const onTime = applyPing(after, late, 'success', 500);
  expect(onTime.runs).toEqual([
    { at: 200, outcome: 'late', lateSec: 30 },
    { at: 500, outcome: 'ok' },
  ]);
  expect(applyPing(after, late, 'success', 600).runs?.[1]).toEqual({
    at: 600,
    outcome: 'late',
    lateSec: 100,
  });
});

it('tracks exitCode separately from /fail messages and clears it on /fail and success', () => {
  const monitor = createHeartbeat({ periodSeconds: 60, graceSeconds: 10 });
  const exited = applyPing(monitor, {}, 'fail', 100, undefined, 3);
  expect(exited.exitCode).toBe(3);
  expect(exited.message).toBe('exit 3');

  const failedWithBody = applyPing(monitor, exited, 'fail', 110, 'exit 3');
  expect(failedWithBody.exitCode).toBeUndefined();
  expect(failedWithBody.message).toBe('exit 3');

  const exitedAgain = applyPing(monitor, failedWithBody, 'fail', 120, undefined, 127);
  expect(exitedAgain.exitCode).toBe(127);
  expect(exitedAgain.message).toBe('exit 127');

  const recovered = applyPing(monitor, exitedAgain, 'success', 130);
  expect(recovered.exitCode).toBeUndefined();
  expect(recovered.message).toBeUndefined();
});

it.each([180, 185, 186])(
  'finishes the running cell at %i against its published deadline before cron',
  (at) => {
    const { hub, db } = createHub();
    const job = createHeartbeat({ periodSeconds: 60, graceSeconds: 10 });
    hub.ping(job, 'success', 100);
    hub.ping(job, 'start', 175);
    hub.record(176, [{ monitor: job }]);
    expect(hub.view().monitors[job.id]?.heartbeat).toMatchObject({
      status: 'running',
      deadline: 185,
    });
    hub.ping(job, 'success', at);
    const heartbeat = createHub(db).hub.view().monitors[job.id]?.heartbeat;
    expect(heartbeat?.runs?.[1]).toEqual({
      at,
      startedAt: 175,
      ...(at === 186 ? { outcome: 'late', lateSec: 1 } : { outcome: 'ok' }),
    });
    expect(heartbeat).toMatchObject({ status: 'up', deadline: at + 70 });
  },
);
