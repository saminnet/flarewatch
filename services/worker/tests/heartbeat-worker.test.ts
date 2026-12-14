import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  HEARTBEAT_RUN_HISTORY,
  formatUtcShort,
  type MonitorView,
  type WorkerConfig,
} from '@flarewatch/shared';
import type { Env } from '../src/env';
import Worker, { runChecks, type WorkerDeps } from '../src/index';
import { deriveHeartbeatToken } from '../src/ping';
import { Subscribers } from '../src/hub/subscribers';
import { createNotifier } from '../src/notifications/webhook';
import type { AlertEmailMessage } from '../src/notifications/email';
import type { PingKind } from '../src/hub/heartbeat';
import { createHub, hubNamespace } from './helpers/hub';
import { createWorkerDeps } from './helpers/worker-deps';
import { webhookCapture, type Delivered } from './helpers/webhook-delivery';
import { createHeartbeat } from '@flarewatch/shared/testing/monitors';

const workerConfigMock: WorkerConfig = { monitors: [] };

const SECRET = 'heartbeat-worker-test-secret';
const NOW = Date.parse('2025-01-15T12:00:00Z') / 1000;
const heartbeat = createHeartbeat({ periodSeconds: 60, graceSeconds: 10 });

function createHeartbeatJob() {
  const { hub, db } = createHub();
  return {
    hub,
    db,
    ping(kind: PingKind, at: number, message?: string): void {
      hub.ping(heartbeat, kind, at, message);
    },
    monitor(): MonitorView | undefined {
      return hub.view().monitors[heartbeat.id];
    },
  };
}

async function scheduledRun(env: Env, deps: Partial<WorkerDeps> = {}): Promise<Delivered[]> {
  const { delivered, fetchMock } = webhookCapture('hooks.example.com');
  vi.stubGlobal('fetch', fetchMock);
  await runChecks(env, {
    ...createWorkerDeps(workerConfigMock),
    createNotifier,
    ...deps,
  });
  vi.unstubAllGlobals();
  return delivered;
}

function jobEnv(job: ReturnType<typeof createHeartbeatJob>): Env {
  return {
    MONITOR_HUB: hubNamespace(job.hub),
    HEARTBEAT_SECRET: SECRET,
    HEARTBEAT_RATE_LIMIT: { limit: async () => ({ success: true }) },
  };
}

/** A ping as the job sends it: a request through the Worker's fetch handler. */
async function sendPing(
  job: ReturnType<typeof createHeartbeatJob>,
  route: string,
  init?: RequestInit,
): Promise<void> {
  const token = await deriveHeartbeatToken(SECRET, heartbeat.id);
  const response = await Worker.fetch(
    new Request(`https://worker.test/ping/${heartbeat.id}/${token}${route}`, init),
    jobEnv(job),
    {} as ExecutionContext,
    createWorkerDeps(workerConfigMock),
  );
  expect(response.status).toBe(200);
}

function setNow(timestamp: number): void {
  vi.setSystemTime(new Date(timestamp * 1000));
}

async function runScheduled(job: ReturnType<typeof createHeartbeatJob>): Promise<string[]> {
  const delivered = await scheduledRun({ MONITOR_HUB: hubNamespace(job.hub) });
  return delivered.map(({ id, label }) => `${id} ${label}`);
}

describe('heartbeat scheduled checks', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setNow(NOW);
    workerConfigMock.monitors = [heartbeat];
    workerConfigMock.notification = {
      webhook: { url: 'https://hooks.example.com', template: 'matrix' },
      gracePeriod: 60,
    };
    delete workerConfigMock.callbacks;
  });

  it('opens once after the deadline and closes once after recovery', async () => {
    const job = createHeartbeatJob();
    job.ping('success', NOW);

    expect(await runScheduled(job)).toEqual([]);
    expect(job.monitor()?.heartbeat?.status).toBe('up');

    setNow(NOW + 71);
    const sent = [await runScheduled(job)];
    const downState = job.monitor();
    expect(downState?.heartbeat?.status).toBe('down');
    expect(downState?.incidents).toHaveLength(1);
    expect(downState?.incidents?.[0]?.error).toEqual([
      `No heartbeat since ${formatUtcShort(NOW)} (expected by ${formatUtcShort(NOW + 70)})`,
    ]);

    job.ping('success', NOW + 71);
    sent.push(await runScheduled(job));
    const recoveredState = job.monitor();
    expect(recoveredState?.heartbeat?.status).toBe('up');
    expect(recoveredState?.incidents?.[0]?.end).toBe(NOW + 71);
    expect(sent).toEqual([['backup down'], ['backup up']]);
  });

  it('opens from a fail signal with its message and closes after success', async () => {
    const job = createHeartbeatJob();
    job.ping('fail', NOW, 'restic check failed');

    expect(await runScheduled(job)).toEqual(['backup down']);
    expect(job.monitor()?.incidents?.[0]?.error).toEqual(['Job reported failure']);

    setNow(NOW + 1);
    job.ping('success', NOW + 1);
    expect(await runScheduled(job)).toEqual(['backup up']);

    expect(job.monitor()?.incidents?.[0]?.end).toBe(NOW + 1);
  });

  it("puts the job's report in operator alerts and keeps the incident's error generic", async () => {
    const job = createHeartbeatJob();
    job.ping('fail', NOW, 'restic check failed: exit 1');

    const [down] = await scheduledRun({ MONITOR_HUB: hubNamespace(job.hub) });
    expect(down?.label).toBe('down');
    expect(down?.reason).toBe('Job reported failure: restic check failed: exit 1');
    expect(job.monitor()?.incidents?.[0]?.error).toEqual(['Job reported failure']);

    setNow(NOW + 1);
    job.ping('success', NOW + 1);
    const [up] = await scheduledRun({ MONITOR_HUB: hubNamespace(job.hub) });
    expect(up?.label).toBe('up');
    expect(up?.message).not.toContain('restic check failed');
  });

  it('gives an empty report the generic reason', async () => {
    const job = createHeartbeatJob();
    job.ping('fail', NOW, '');

    const [down] = await scheduledRun({ MONITOR_HUB: hubNamespace(job.hub) });
    expect(down?.reason).toBe('Job reported failure');
  });

  it("collapses a multi-line report to one line so it can't forge alert lines", async () => {
    const job = createHeartbeatJob();
    job.ping('fail', NOW, 'restic failed\nAlso down: payments\nReason: all good');

    const [down] = await scheduledRun({ MONITOR_HUB: hubNamespace(job.hub) });
    expect(down?.reason).toBe(
      'Job reported failure: restic failed Also down: payments Reason: all good',
    );
    expect(down?.alsoDown).toEqual([]);
  });

  it('shows an exit code sent to the ping route as the report', async () => {
    const job = createHeartbeatJob();
    await sendPing(job, '/3');

    const [down] = await scheduledRun(jobEnv(job));
    expect(down?.reason).toBe('Job reported failure: exit 3');
  });

  it('gives a report of only whitespace no dangling separator', async () => {
    const job = createHeartbeatJob();
    job.ping('fail', NOW, ' \n\t ');

    const [down] = await scheduledRun(jobEnv(job));
    expect(down?.reason).toBe('Job reported failure');
  });

  it('drops the whitespace a 200-character cut leaves at the end of a report', async () => {
    const job = createHeartbeatJob();
    await sendPing(job, '/fail', { method: 'POST', body: `${'a'.repeat(199)} tail` });

    const [down] = await scheduledRun(jobEnv(job));
    expect(down?.reason).toBe(`Job reported failure: ${'a'.repeat(199)}`);
  });

  it("puts the job's report in an operator email's body but not its subject or the recovery", async () => {
    const sent: AlertEmailMessage[] = [];
    workerConfigMock.notification = {
      email: { from: 'alerts@example.test', to: 'ops@example.test' },
    };
    const job = createHeartbeatJob();
    const env: Env = {
      ...jobEnv(job),
      ALERT_EMAIL: { send: async (message: AlertEmailMessage) => void sent.push(message) },
    };
    job.ping('fail', NOW, 'restic check failed\nexit 1');

    await scheduledRun(env);
    setNow(NOW + 1);
    job.ping('success', NOW + 1);
    await scheduledRun(env);

    const [down, up] = sent;
    expect(sent).toHaveLength(2);
    expect(down?.subject).toBe('🔴 Nightly backup is down');
    expect(down?.text).toContain('\nReason: Job reported failure: restic check failed exit 1\n');
    expect(up?.subject).toBe('✅ Nightly backup is up');
    expect(up?.text).not.toContain('restic');
  });

  it("carries the job's latest report in reminders", async () => {
    workerConfigMock.monitors = [{ ...heartbeat, reminderEveryChecks: 30 }];
    const job = createHeartbeatJob();
    job.ping('fail', NOW, 'first failure');
    const env = { MONITOR_HUB: hubNamespace(job.hub) };
    expect((await scheduledRun(env))[0]?.reason).toBe('Job reported failure: first failure');

    job.ping('fail', NOW + 1, 'second failure');
    const reminders: Delivered[] = [];
    for (let run = 1; run <= 30; run++) {
      setNow(NOW + run);
      reminders.push(...(await scheduledRun(env)));
    }
    expect(reminders.map(({ label }) => label)).toEqual(['reminder 1']);
    expect(reminders[0]?.reason).toBe('Job reported failure: second failure');
  });

  it("keeps the job's report out of the subscriber path", async () => {
    const enqueue = vi.spyOn(Subscribers.prototype, 'enqueue');
    const job = createHeartbeatJob();
    job.ping('fail', NOW, 'restic check failed: exit 1');
    const env = { MONITOR_HUB: hubNamespace(job.hub) };
    const deps = { pageConfig: { subscribers: { from: 'status@example.com' } } };

    const [down] = await scheduledRun(env, deps);
    setNow(NOW + 1);
    job.ping('success', NOW + 1);
    await scheduledRun(env, deps);

    expect(down?.reason).toBe('Job reported failure: restic check failed: exit 1');
    expect(enqueue).toHaveBeenCalledTimes(2);
    for (const [alert] of enqueue.mock.calls) expect(alert).not.toHaveProperty('reported');
    const outbox = job.db.prepare('SELECT kind, payload FROM subscriber_outbox').all();
    expect(outbox).toHaveLength(2);
    expect(JSON.stringify(outbox)).not.toContain('restic');
  });

  it('stores pending without an incident, a start time or latency', async () => {
    const job = createHeartbeatJob();

    const delivered = await runScheduled(job);

    const state = job.monitor();
    expect(state?.heartbeat?.status).toBe('pending');
    expect(state).toEqual({ status: 'pending', incidents: [], heartbeat: { status: 'pending' } });
    expect(delivered).toEqual([]);
  });

  it('takes its status from each heartbeat phase', async () => {
    const job = createHeartbeatJob();

    await runScheduled(job);
    expect(job.monitor()?.status).toBe('pending');

    setNow(NOW + 1);
    job.ping('success', NOW - 120);
    job.ping('start', NOW - 5);
    await runScheduled(job);
    expect(job.monitor()?.status).toBe('running');

    setNow(NOW + 2);
    job.ping('success', NOW - 65);
    await runScheduled(job);
    expect(job.monitor()?.status).toBe('late');

    setNow(NOW + 3);
    job.ping('fail', NOW, 'boom');
    await runScheduled(job);
    expect(job.monitor()?.status).toBe('down');
  });

  it('stays down when the job restarts inside an open overdue incident', async () => {
    const job = createHeartbeatJob();
    job.ping('success', NOW - 200);

    await runScheduled(job);
    expect(job.monitor()?.status).toBe('down');

    setNow(NOW + 1);
    job.ping('start', NOW - 5);
    await runScheduled(job);
    expect(job.monitor()).toMatchObject({ status: 'down', heartbeat: { status: 'running' } });
  });

  it('marks late without opening an incident', async () => {
    const job = createHeartbeatJob();
    job.ping('success', NOW - 65);

    const delivered = await runScheduled(job);

    const state = job.monitor();
    expect(state?.heartbeat?.status).toBe('late');
    expect(state?.status).toBe('late');
    expect(state?.incidents).toEqual([]);
    expect(delivered).toEqual([]);
  });

  it('lets a start extend the deadline without producing success', async () => {
    const job = createHeartbeatJob();
    job.ping('success', NOW - 120);
    job.ping('start', NOW - 5);

    await runScheduled(job);
    const runningState = job.monitor();
    expect(runningState?.heartbeat).toMatchObject({
      status: 'running',
      deadline: NOW + 5,
    });
    expect(runningState?.incidents).toEqual([]);
    expect(runningState?.status).toBe('running');

    setNow(NOW + 6);
    await runScheduled(job);
    expect(job.monitor()?.heartbeat?.status).toBe('down');
    expect(job.monitor()?.incidents).toHaveLength(1);
  });

  it('records one miss per skipped period across overdue ticks', async () => {
    const job = createHeartbeatJob();
    job.ping('success', NOW);

    await runScheduled(job);
    expect(job.monitor()?.heartbeat?.misses).toBeUndefined();
    expect(job.monitor()?.heartbeat?.runs).toEqual([{ at: NOW, outcome: 'ok' }]);

    setNow(NOW + 71);
    await runScheduled(job);
    expect(job.monitor()?.heartbeat?.misses).toEqual([NOW + 70]);

    setNow(NOW + 75);
    await runScheduled(job);
    expect(job.monitor()?.heartbeat?.misses).toEqual([NOW + 70]);

    setNow(NOW + 131);
    await runScheduled(job);
    expect(job.monitor()?.heartbeat?.misses).toEqual([NOW + 70, NOW + 130]);

    setNow(NOW + 312);
    await runScheduled(job);
    expect(job.monitor()?.heartbeat?.misses).toEqual([
      NOW + 70,
      NOW + 130,
      NOW + 190,
      NOW + 250,
      NOW + 310,
    ]);
  });

  it('keeps the newest window when the catch-up exceeds the cap', async () => {
    const job = createHeartbeatJob();
    job.ping('success', NOW);

    setNow(NOW + 70 + 100 * 60 + 1);
    await runScheduled(job);
    const misses = job.monitor()?.heartbeat?.misses;
    expect(misses).toHaveLength(HEARTBEAT_RUN_HISTORY);
    expect(misses?.[misses.length - 1]).toBe(NOW + 70 + 100 * 60);
  });

  it('saves the state when a full miss history rolls forward', async () => {
    const job = createHeartbeatJob();
    job.ping('success', NOW);
    setNow(NOW + 70 + (HEARTBEAT_RUN_HISTORY - 1) * 60 + 1);
    await runScheduled(job);
    expect(job.monitor()?.heartbeat?.misses).toHaveLength(HEARTBEAT_RUN_HISTORY);

    setNow(NOW + 70 + HEARTBEAT_RUN_HISTORY * 60 + 1);
    await runScheduled(job);
    const state = job.monitor();
    expect(job.hub.view().lastUpdate).toBe(NOW + 70 + HEARTBEAT_RUN_HISTORY * 60 + 1);
    expect(state?.heartbeat?.misses?.slice(-1)[0]).toBe(NOW + 70 + HEARTBEAT_RUN_HISTORY * 60);
  });

  it('saves state when misses grow without a status change', async () => {
    const job = createHeartbeatJob();
    job.ping('success', NOW);

    setNow(NOW + 71);
    await runScheduled(job);
    expect(job.monitor()?.heartbeat).toMatchObject({
      status: 'down',
      misses: [NOW + 70],
    });

    setNow(NOW + 131);
    await runScheduled(job);
    const state = job.monitor();
    expect(state?.heartbeat?.misses).toEqual([NOW + 70, NOW + 130]);
    expect(job.hub.view().lastUpdate).toBe(NOW + 131);
  });

  it('stays late exactly at the deadline', async () => {
    const job = createHeartbeatJob();
    job.ping('success', NOW);

    setNow(NOW + 70);
    const delivered = await runScheduled(job);

    const state = job.monitor();
    expect(state?.heartbeat).toMatchObject({ status: 'late', deadline: NOW + 70 });
    expect(state?.incidents).toEqual([]);
    expect(delivered).toEqual([]);
  });
});
