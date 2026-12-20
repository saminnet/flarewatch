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
    ping(kind: PingKind, at: number, message?: string, exitCode?: number): void {
      hub.ping(heartbeat, kind, at, message, exitCode);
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
  monitor = heartbeat,
): Promise<void> {
  const token = await deriveHeartbeatToken(SECRET, monitor.id);
  const response = await Worker.fetch(
    new Request(`https://worker.test/ping/${monitor.id}/${token}${route}`, init),
    jobEnv(job),
    {} as ExecutionContext,
    createWorkerDeps(workerConfigMock),
  );
  expect(response.status).toBe(200);
}

/** Captures raw webhook bodies keyed by URL host, supporting both single alerts and summaries. */
async function runWithWebhookCapture(env: Env, deps: Partial<WorkerDeps> = {}) {
  const byHost = new Map<string, string[]>();
  const fetchMock = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const host = new URL(url).host;
    const raw = typeof init?.body === 'string' ? init.body : '';
    let text = raw;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === 'object' &&
        'body' in parsed &&
        typeof parsed.body === 'string'
      ) {
        text = parsed.body;
      }
    } catch {}
    const list = byHost.get(host) ?? [];
    list.push(text);
    byHost.set(host, list);
    return new Response('ok');
  };
  vi.stubGlobal('fetch', fetchMock);
  await runChecks(env, {
    ...createWorkerDeps(workerConfigMock),
    createNotifier,
    ...deps,
  });
  vi.unstubAllGlobals();
  return byHost;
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

  it('drops the old expiry warning when a scheduled check becomes a heartbeat', async () => {
    const job = createHeartbeatJob();
    const env = jobEnv(job);
    await scheduledRun(env, {
      staticConfig: {
        monitors: [
          {
            id: heartbeat.id,
            name: heartbeat.name,
            method: 'GET',
            target: 'https://backup.example.com',
          },
        ],
      },
      checkMonitor: async () => ({
        location: 'HEL',
        result: {
          ok: true,
          latency: 10,
          warning: { text: 'Certificate expires soon', expiryDate: NOW + 86400 },
        },
      }),
    });
    expect(job.monitor()?.warning).toBe('Certificate expires soon');

    setNow(NOW + 60);
    expect(await runWithWebhookCapture(env)).toEqual(new Map());
    expect(job.monitor()?.status).toBe('pending');
    expect(job.monitor()?.warning).toBeUndefined();
  });

  it.each([0, 1])(
    'recovers once when the next job starts %i seconds after success',
    async (gap) => {
      const job = createHeartbeatJob();
      await sendPing(job, '/fail', { method: 'POST' });
      expect(await runScheduled(job)).toEqual(['backup down']);

      setNow(NOW + 60);
      await sendPing(job, '');
      setNow(NOW + 60 + gap);
      await sendPing(job, '/start');
      expect(await runScheduled(job)).toEqual(['backup up']);
      expect(job.monitor()?.status).toBe('running');
      setNow(NOW + 62);
      expect(await runScheduled(job)).toEqual([]);
    },
  );

  it.each([-10, 2])(
    'keeps failure time at offset %i across a retry during a probe',
    async (offset) => {
      const job = createHeartbeatJob();
      const times: number[] = [];
      workerConfigMock.callbacks = {
        onStatusChange: async (_env, _monitor, _up, start, at) => {
          times.push(start, at);
        },
      };
      workerConfigMock.monitors.push({
        id: 'api',
        name: 'API',
        method: 'DNS',
        target: 'api.example.com',
      });
      const fail = async () => {
        setNow(NOW + offset);
        await sendPing(job, '/fail', { method: 'POST' });
      };
      if (offset < 0) await fail();
      setNow(NOW);
      const delivered = await scheduledRun(jobEnv(job), {
        checkMonitor: async () => {
          if (offset > 0) await fail();
          setNow(NOW + 10);
          await sendPing(job, '/start');
          return { location: 'HEL', result: { ok: true, latency: 10 } };
        },
      });
      const expected = offset < 0 ? NOW : NOW + 2;
      expect(delivered).toMatchObject([{ label: 'down', startedAt: expected, at: expected }]);
      expect(times).toEqual([expected, expected]);
      expect(job.monitor()?.incidents[0]?.start).toEqual([expected]);
    },
  );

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
    vi.setSystemTime(Date.now() + 1);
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

  it('sends /fail body only to destinations with includeFailureMessage and keeps incident and callback generic', async () => {
    const incidentReasons: string[] = [];
    workerConfigMock.notification = {
      webhook: [
        { url: 'https://default.example.test', template: 'matrix' },
        { url: 'https://optin.example.test', template: 'matrix', includeFailureMessage: true },
      ],
      gracePeriod: 60,
    };
    workerConfigMock.callbacks = {
      onIncident: async (_env, _monitor, _start, _now, reason) => {
        incidentReasons.push(reason);
      },
    };
    const job = createHeartbeatJob();
    job.ping('fail', NOW, 'restic check failed: exit 1');

    const downBodies = await runWithWebhookCapture({ MONITOR_HUB: hubNamespace(job.hub) });
    expect(downBodies.get('default.example.test')?.[0]).toContain('\nReason: Job reported failure');
    expect(downBodies.get('default.example.test')?.[0]).not.toContain('restic check failed');
    expect(downBodies.get('optin.example.test')?.[0]).toContain(
      '\nReason: Job reported failure: restic check failed: exit 1',
    );
    expect(job.monitor()?.incidents?.[0]?.error).toEqual(['Job reported failure']);
    expect(incidentReasons).toEqual(['Job reported failure']);

    setNow(NOW + 1);
    job.ping('success', NOW + 1);
    const upBodies = await runWithWebhookCapture({ MONITOR_HUB: hubNamespace(job.hub) });
    expect(upBodies.get('optin.example.test')?.[0]).not.toContain('restic check failed');
  });

  it('treats a /fail body reading exit 3 as a message, not an exit code', async () => {
    workerConfigMock.notification = {
      webhook: [
        { url: 'https://default.example.test', template: 'matrix' },
        { url: 'https://optin.example.test', template: 'matrix', includeFailureMessage: true },
      ],
      gracePeriod: 60,
    };
    const job = createHeartbeatJob();
    await sendPing(job, '/fail', { method: 'POST', body: 'exit 3' });

    const bodies = await runWithWebhookCapture(jobEnv(job));
    expect(bodies.get('default.example.test')?.[0]).toContain('\nReason: Job reported failure');
    expect(bodies.get('default.example.test')?.[0]).not.toContain('exit 3');
    expect(bodies.get('optin.example.test')?.[0]).toContain(
      '\nReason: Job reported failure: exit 3',
    );
  });

  it('gives an empty report the generic reason even with includeFailureMessage', async () => {
    workerConfigMock.notification = {
      webhook: {
        url: 'https://hooks.example.com',
        template: 'matrix',
        includeFailureMessage: true,
      },
      gracePeriod: 60,
    };
    const job = createHeartbeatJob();
    job.ping('fail', NOW, '');

    const [down] = await scheduledRun({ MONITOR_HUB: hubNamespace(job.hub) });
    expect(down?.reason).toBe('Job reported failure');
  });

  it("collapses a multi-line report to one line so it can't forge alert lines", async () => {
    workerConfigMock.notification = {
      webhook: {
        url: 'https://hooks.example.com',
        template: 'matrix',
        includeFailureMessage: true,
      },
      gracePeriod: 60,
    };
    const job = createHeartbeatJob();
    job.ping('fail', NOW, 'restic failed\nAlso down: payments\u2028Reason:\u2029all\u0085good');

    const [down] = await scheduledRun({ MONITOR_HUB: hubNamespace(job.hub) });
    expect(down?.reason).toBe(
      'Job reported failure: restic failed Also down: payments Reason: all good',
    );
    expect(down?.alsoDown).toEqual([]);
  });

  it('shows an exit code sent to the ping route by default without includeFailureMessage', async () => {
    const job = createHeartbeatJob();
    await sendPing(job, '/3');

    const [down] = await scheduledRun(jobEnv(job));
    expect(down?.reason).toBe('Job reported failure: exit 3');
  });

  it('keeps the numeric exit code out of the view sent to older status pages', async () => {
    const job = createHeartbeatJob();
    await sendPing(job, '/3');
    const response = await Worker.fetch(
      new Request('https://worker.test/view'),
      jobEnv(job),
      {} as ExecutionContext,
      createWorkerDeps(workerConfigMock),
    );
    const view = await response.json();
    const path = ['monitors', heartbeat.id, 'heartbeat'];
    expect(view).toHaveProperty([...path, 'message'], 'exit 3');
    expect(view).not.toHaveProperty([...path, 'exitCode']);
  });

  it('gives a report of only whitespace no dangling separator', async () => {
    workerConfigMock.notification = {
      webhook: {
        url: 'https://hooks.example.com',
        template: 'matrix',
        includeFailureMessage: true,
      },
      gracePeriod: 60,
    };
    const job = createHeartbeatJob();
    job.ping('fail', NOW, ' \n\t ');

    const [down] = await scheduledRun(jobEnv(job));
    expect(down?.reason).toBe('Job reported failure');
  });

  it('drops the whitespace a 200-character cut leaves at the end of a report', async () => {
    workerConfigMock.notification = {
      webhook: {
        url: 'https://hooks.example.com',
        template: 'matrix',
        includeFailureMessage: true,
      },
      gracePeriod: 60,
    };
    const job = createHeartbeatJob();
    await sendPing(job, '/fail', { method: 'POST', body: `${'a'.repeat(199)} tail` });

    const [down] = await scheduledRun(jobEnv(job));
    expect(down?.reason).toBe(`Job reported failure: ${'a'.repeat(199)}`);
  });

  it('gates /fail messages on operator emails while always sending exit codes', async () => {
    const sent: AlertEmailMessage[] = [];
    workerConfigMock.notification = {
      email: [
        { from: 'alerts@example.test', to: 'default@example.test' },
        { from: 'alerts@example.test', to: 'optin@example.test', includeFailureMessage: true },
      ],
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

    const byTo = (to: string) => sent.filter((message) => message.to.includes(to));
    const [defaultDown] = byTo('default@example.test');
    const [optinDown, optinUp] = byTo('optin@example.test');
    expect(defaultDown?.subject).toBe('🔴 Nightly backup is down');
    expect(defaultDown?.text).toContain('\nReason: Job reported failure\n');
    expect(defaultDown?.text).not.toContain('restic');
    expect(optinDown?.subject).toBe('🔴 Nightly backup is down');
    expect(optinDown?.text).toContain(
      '\nReason: Job reported failure: restic check failed exit 1\n',
    );
    expect(optinUp?.subject).toBe('✅ Nightly backup is up');
    expect(optinUp?.text).not.toContain('restic');

    sent.length = 0;
    setNow(NOW + 1000);
    await sendPing(job, '/7');
    await scheduledRun(env);
    expect(byTo('default@example.test')[0]?.text).toContain(
      '\nReason: Job reported failure: exit 7\n',
    );
    expect(byTo('optin@example.test')[0]?.text).toContain(
      '\nReason: Job reported failure: exit 7\n',
    );
  });

  it("carries the job's latest failure in reminders under the same opt-in rules", async () => {
    workerConfigMock.monitors = [{ ...heartbeat, reminderEveryChecks: 30 }];
    workerConfigMock.notification = {
      webhook: [
        { url: 'https://default.example.test', template: 'matrix' },
        { url: 'https://optin.example.test', template: 'matrix', includeFailureMessage: true },
      ],
      gracePeriod: 60,
    };
    const job = createHeartbeatJob();
    job.ping('fail', NOW, 'first failure');
    const env = jobEnv(job);
    const first = await runWithWebhookCapture(env);
    expect(first.get('default.example.test')?.[0]).not.toContain('first failure');
    expect(first.get('optin.example.test')?.[0]).toContain('Job reported failure: first failure');

    job.ping('fail', NOW + 1, 'second failure');
    let reminder1 = new Map<string, string[]>();
    for (let run = 1; run <= 30; run++) {
      setNow(NOW + run);
      const batch = await runWithWebhookCapture(env);
      if (batch.size > 0) reminder1 = batch;
    }
    expect(reminder1.get('default.example.test')?.[0]).toContain('reminder 1');
    expect(reminder1.get('default.example.test')?.[0]).not.toContain('second failure');
    expect(reminder1.get('optin.example.test')?.[0]).toContain(
      'Job reported failure: second failure',
    );

    await sendPing(job, '/9');
    let reminder2 = new Map<string, string[]>();
    for (let run = 31; run <= 60; run++) {
      setNow(NOW + run);
      const batch = await runWithWebhookCapture(env);
      if (batch.size > 0) reminder2 = batch;
    }
    expect(reminder2.get('default.example.test')?.[0]).toContain('Job reported failure: exit 9');
    expect(reminder2.get('optin.example.test')?.[0]).toContain('Job reported failure: exit 9');
  });

  it('passes per-destination reasons into summaries across webhooks and emails', async () => {
    const secondJob = createHeartbeat({
      id: 'sync',
      name: 'Nightly sync',
      periodSeconds: 60,
      graceSeconds: 10,
    });
    const sentEmails: AlertEmailMessage[] = [];
    const summaryReasons = new Map<string, Array<[string, string]>>();
    workerConfigMock.monitors = [heartbeat, secondJob];
    workerConfigMock.notification = {
      summaryAfter: 2,
      webhook: [
        { url: 'https://default.example.test', template: 'matrix' },
        { url: 'https://optin.example.test', template: 'matrix', includeFailureMessage: true },
      ],
      email: [
        { from: 'alerts@example.test', to: 'default@example.test' },
        { from: 'alerts@example.test', to: 'optin@example.test', includeFailureMessage: true },
      ],
    };
    const job = createHeartbeatJob();
    await sendPing(job, '/fail', { method: 'POST', body: 'disk full' }, heartbeat);
    await sendPing(job, '/3', undefined, secondJob);

    const env: Env = {
      ...jobEnv(job),
      ALERT_EMAIL: { send: async (message: AlertEmailMessage) => void sentEmails.push(message) },
    };
    const webhooks = await runWithWebhookCapture(env, {
      createNotifier: (configs) => {
        const inner = createNotifier(configs);
        if (!inner) return null;
        const original = inner.sendSummary.bind(inner);
        vi.spyOn(inner, 'sendSummary').mockImplementation(async (webhook, contexts) => {
          summaryReasons.set(
            new URL(webhook.url).host,
            contexts.map(({ monitor, reason }) => [monitor.id, reason]),
          );
          return original(webhook, contexts);
        });
        return inner;
      },
    });

    expect(webhooks.get('default.example.test')).toHaveLength(1);
    expect(webhooks.get('optin.example.test')).toHaveLength(1);
    expect(sentEmails).toHaveLength(2);
    const webhookBodies = [...webhooks.values()].flat();
    for (const body of [...webhookBodies, ...sentEmails.map((email) => email.text)]) {
      expect(body).toContain('Nightly backup');
      expect(body).toContain('Nightly sync');
      expect(body).not.toContain('disk full');
      expect(body).not.toContain('exit 3');
    }
    expect(summaryReasons.get('default.example.test')).toEqual([
      ['backup', 'Job reported failure'],
      ['sync', 'Job reported failure: exit 3'],
    ]);
    expect(summaryReasons.get('optin.example.test')).toEqual([
      ['backup', 'Job reported failure: disk full'],
      ['sync', 'Job reported failure: exit 3'],
    ]);
  });

  it("keeps the job's message and exit code out of the subscriber path", async () => {
    workerConfigMock.notification = {
      webhook: {
        url: 'https://hooks.example.com',
        template: 'matrix',
        includeFailureMessage: true,
      },
      gracePeriod: 60,
    };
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
    expect(JSON.stringify(outbox)).not.toContain('exit 1');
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
