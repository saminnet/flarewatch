import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import type { Fetcher, MonitorTarget, WorkerConfig } from '@flarewatch/shared';
import { runChecks } from '../src/index';
import { probeHeadroom } from '../src/checkers';
import { createNotifier } from '../src/notifications/webhook';
import { createHub, hubNamespace } from './helpers/hub';
import { createWorkerDeps } from './helpers/worker-deps';
import { check, down } from './helpers/check-records';
import { finishedMeasurement } from './helpers/globalping';

const start = 1_800_000_000_000;
const now = start / 1000;
const downResponse = () => new Response(null, { status: 503 });
const healthy = () => Response.json({ Status: 0, Answer: [{ type: 1, data: '192.0.2.1' }] });
const flush = () => vi.advanceTimersByTimeAsync(0);
const textBody = (body: unknown) => (typeof body === 'string' ? body : '');
const downIds = (messages: string[]) =>
  messages.map((message) => /\b(\w+) is down\b/.exec(message)?.[1]);
const target = (id: string): MonitorTarget => ({
  id,
  name: id,
  method: 'DNS',
  target: `${id}.example.test`,
});
const hook = (id: string, monitors?: string[]) => ({
  url: `https://${id}.webhook.example.test/`,
  template: 'text' as const,
  ...(monitors && { monitors }),
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function setup(
  monitors: MonitorTarget[],
  config: Omit<WorkerConfig, 'monitors'> = { notification: { webhook: hook('ops') } },
) {
  const { hub, db } = createHub();
  const probes = new Map(monitors.map(({ id }) => [id, deferred<Response>()]));
  const sends: string[] = [];
  const fetcher: Fetcher = (url) =>
    probes.get(new URL(url).searchParams.get('name')!.split('.')[0]!)!.promise;
  const notifier = (fetchHook: Fetcher) => (webhooks: Parameters<typeof createNotifier>[0]) =>
    createNotifier(webhooks, fetchHook);
  const deps = {
    ...createWorkerDeps({ ...config, monitors }, { fetcher }),
    createNotifier: notifier(async (_url, init) => {
      sends.push(textBody(init?.body));
      return new Response(null, { status: 204 });
    }),
  };
  return {
    hub,
    db,
    probes,
    sends,
    deps,
    notifier,
    run: () => runChecks({ MONITOR_HUB: hubNamespace(hub) }, deps, start),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('dispatches only after the open incident and claim exist, while a healthy probe is still open', async () => {
  const { hub, db, probes, deps, notifier, run } = setup(['a', 'slow'].map(target));
  const observed: unknown[] = [];
  deps.createNotifier = notifier(async () => {
    observed.push({
      time: hub.view().lastUpdate,
      incident: hub.view().monitors.a?.incidents[0],
      claim: db.prepare('SELECT alert, alert_run FROM incidents').get(),
    });
    return new Response(null, { status: 204 });
  });
  const pending = run();
  probes.get('a')!.resolve(downResponse());
  await flush();
  expect(observed).toEqual([
    {
      time: 0,
      incident: { start: [now], error: ['DNS resolver HTTP 503'] },
      claim: { alert: 'sending', alert_run: 1 },
    },
  ]);
  probes.get('slow')!.resolve(healthy());
  await pending;
  expect(hub.view().lastUpdate).toBe(now);
  expect(observed).toHaveLength(1);
});

it.each(['committed', 'late', 'after final'] as const)(
  'hands back a %s RPC in hub commit order and returns callbacks once',
  async (mode) => {
    const callbacks: string[] = [];
    const { hub, probes, sends, run } = setup(['a', 'b', 'c'].map(target), {
      notification: { webhook: hook('ops') },
      callbacks: {
        onStatusChange: async (_env, monitor) => {
          callbacks.push(monitor.id);
        },
      },
    });
    const recordEarly = hub.recordEarly.bind(hub);
    let late: Parameters<typeof recordEarly> | undefined;
    const replies: number[] = [];
    vi.spyOn(hub, 'recordEarly').mockImplementation((...args) => {
      if (args[1] === 0) {
        if (mode === 'committed') recordEarly(...args);
        else late = args;
        throw new Error('RPC response lost');
      }
      const reply = recordEarly(...args);
      replies.push(args[1]);
      return reply;
    });
    const pending = run();
    probes.get('a')!.resolve(downResponse());
    await flush();
    probes.get('b')!.resolve(downResponse());
    await flush();
    expect(replies).toEqual([]);
    expect(sends).toEqual([]);
    expect(callbacks).toEqual([]);
    if (mode === 'late') expect(recordEarly(...late!)?.alerts[0]?.monitorId).toBe('a');
    probes.get('c')!.resolve(downResponse());
    await pending;
    const expected = ['a', 'b', 'c'];
    expect(downIds(sends)).toEqual(expected);
    expect(callbacks).toEqual(expected);
    if (mode === 'after final') expect(recordEarly(...late!)).toBeNull();
  },
);

it('returns a committed callback after a lost reply even without an alert', async () => {
  const callbacks: string[] = [];
  const { hub, probes, sends, run } = setup(['a', 'slow'].map(target), {
    notification: { webhook: hook('ops'), gracePeriod: 2 },
    callbacks: {
      onStatusChange: async (_env, monitor) => {
        callbacks.push(monitor.id);
      },
    },
  });
  const recordEarly = hub.recordEarly.bind(hub);
  vi.spyOn(hub, 'recordEarly').mockImplementation((...args) => {
    expect(recordEarly(...args)?.alerts).toEqual([]);
    throw new Error('RPC response lost');
  });
  const pending = run();
  probes.get('a')!.resolve(downResponse());
  await flush();
  expect(hub.view().monitors.a?.status).toBe('down');
  expect(callbacks).toEqual([]);
  probes.get('slow')!.resolve(healthy());
  await pending;
  expect(sends).toEqual([]);
  expect(callbacks).toEqual(['a']);
});

it('keeps configuration order within a batch and one serial destination across batches and final', async () => {
  const { deps, notifier, probes, run } = setup(['a', 'b', 'c', 'd', 'e'].map(target));
  const first = deferred<Response>();
  const started: string[] = [];
  deps.createNotifier = notifier((_url, init) => {
    started.push(textBody(init?.body));
    return started.length === 1
      ? first.promise
      : Promise.resolve(new Response(null, { status: 204 }));
  });
  const pending = run();
  probes.get('c')!.resolve(downResponse());
  probes.get('b')!.resolve(downResponse());
  await flush();
  expect(started).toEqual([expect.stringContaining('b is down')]);
  probes.get('a')!.resolve(downResponse());
  await flush();
  probes.get('d')!.resolve(downResponse());
  probes.get('e')!.resolve(healthy());
  await flush();
  expect(started).toHaveLength(1);
  first.resolve(new Response(null, { status: 204 }));
  await pending;
  expect(downIds(started)).toEqual(['b', 'c', 'a', 'd']);
});

it('keeps at most four destinations active across early and final delivery and keeps accepted outcomes', async () => {
  const channels = ['one', 'two', 'three', 'four', 'five'];
  const gates = channels.map(() => deferred<Response>());
  const { db, probes, deps, notifier, run } = setup(['a', 'b'].map(target), {
    notification: { webhook: channels.map((id, i) => hook(id, [i < 4 ? 'a' : 'b'])) },
  });
  const starts: string[] = [];
  deps.createNotifier = notifier((url) => {
    const id = new URL(url).hostname.split('.')[0]!;
    starts.push(id);
    return gates[channels.indexOf(id)]!.promise;
  });
  const pending = run();
  probes.get('a')!.resolve(downResponse());
  await flush();
  expect(starts).toEqual(channels.slice(0, 4));
  probes.get('b')!.resolve(downResponse());
  await flush();
  expect(starts).toHaveLength(4);
  gates[0]!.resolve(new Response(null, { status: 204 }));
  await flush();
  expect(starts).toEqual(channels);
  for (const gate of gates.slice(1)) gate.resolve(downResponse());
  await pending;
  expect(
    db.prepare('SELECT monitor_id, alert, alert_attempts FROM incidents ORDER BY monitor_id').all(),
  ).toEqual([
    { monitor_id: 'a', alert: 'sent', alert_attempts: 0 },
    { monitor_id: 'b', alert: 'pending', alert_attempts: 1 },
  ]);
});

it('queues a subscriber-only notice once with its settings before final', async () => {
  const { hub, db, probes, deps } = setup(['public', 'slow'].map(target), {});
  const pending = runChecks(
    { MONITOR_HUB: hubNamespace(hub) },
    {
      ...deps,
      pageConfig: { subscribers: { from: 'status@mail.example.test' } },
    },
    start,
  );
  probes.get('public')!.resolve(downResponse());
  await flush();
  const notices = () => db.prepare('SELECT monitor_id, kind FROM subscriber_outbox').all();
  expect(notices()).toEqual([{ monitor_id: 'public', kind: 'down' }]);
  expect(
    db
      .prepare(
        "SELECT json_extract(value, '$.subscribers.from') AS sender FROM meta WHERE key = 'subscriber_settings'",
      )
      .get(),
  ).toEqual({ sender: 'status@mail.example.test' });
  probes.get('slow')!.resolve(healthy());
  await pending;
  expect(notices()).toEqual([{ monitor_id: 'public', kind: 'down' }]);
});

it('keeps healthy hub calls at one final record', async () => {
  const { hub, probes, run } = setup(['a', 'b'].map(target));
  const early = vi.spyOn(hub, 'recordEarly');
  const record = vi.spyOn(hub, 'record');
  const confirm = vi.spyOn(hub, 'confirmAlerts');
  const pending = run();
  probes.get('a')!.resolve(healthy());
  await flush();
  probes.get('b')!.resolve(healthy());
  await pending;
  expect(early).not.toHaveBeenCalled();
  expect(record).toHaveBeenCalledTimes(1);
  expect(confirm).not.toHaveBeenCalled();
});

it('keeps dependency, maintenance and threshold failures quiet before final', async () => {
  const monitors = [
    target('root'),
    { ...target('child'), dependsOn: ['root'] },
    target('quiet'),
    { ...target('threshold'), downAfterChecks: 2 },
    target('slow'),
  ];
  const { hub, probes, sends, run } = setup(monitors);
  hub.putMaintenance({
    id: 'm',
    title: 'Maintained',
    body: 'Test window',
    createdAt: start - 1000,
    updatedAt: start - 1000,
    start: new Date(start - 1000).toISOString(),
    end: new Date(start + 30000).toISOString(),
    monitors: ['quiet'],
  });
  const early = vi.spyOn(hub, 'recordEarly');
  const pending = run();
  probes.get('root')!.resolve(downResponse());
  probes.get('child')!.resolve(downResponse());
  await flush();
  expect(early).not.toHaveBeenCalled();
  for (const { id } of monitors.slice(2, -1)) probes.get(id)!.resolve(downResponse());
  await flush();
  expect(sends).toEqual([]);
  expect(hub.view().monitors.root).toBeUndefined();
  expect(hub.view().monitors.child).toBeUndefined();
  probes.get('slow')!.resolve(healthy());
  await pending;
  expect(sends).toEqual([expect.stringContaining('root is down')]);
});

it.each([false, true])(
  'keeps five singles when two RDAP recoveries also have expiry warnings (cached=%s)',
  async (cached) => {
    const monitors = [
      target('broken'),
      target('slow'),
      ...['x', 'y'].map((id): MonitorTarget => ({
        ...target(id),
        method: 'DOMAIN',
        target: `${id}.test`,
        checkEveryMinutes: cached ? 1440 : 1,
      })),
    ];
    const { hub, probes, notifier } = setup(monitors);
    const incidents = monitors
      .slice(2)
      .map((monitor) => ({ ...check(monitor.id, down()), monitor }));
    const earlier = hub.record(now - 60, incidents, {
      gracePeriodSeconds: 0,
      skipIds: [],
      skipErrorChanges: false,
    });
    hub.confirmAlerts(earlier.alerts.map((alert) => ({ ...alert, delivered: true })));
    if (cached) {
      const recovered = hub.record(
        now - 30,
        incidents.map(({ monitor }) => ({
          monitor,
          check: {
            location: 'test-edge',
            result: {
              ok: true,
              latency: 1,
              warning: { text: 'Domain expires', expiryDate: now + 86400 },
            },
          },
        })),
        { gracePeriodSeconds: 0, skipIds: [], skipErrorChanges: false },
      );
      expect(recovered.alerts).toHaveLength(4);
      hub.confirmAlerts(
        recovered.alerts.map((alert) => ({ ...alert, delivered: false, deferred: true })),
      );
    }
    const fetcher: Fetcher = (url) => {
      const request = new URL(url);
      const name = request.searchParams.get('name');
      if (name) return probes.get(name.split('.')[0]!)!.promise;
      if (request.hostname === 'data.iana.org')
        return Promise.resolve(
          Response.json({ services: [[['test'], ['https://rdap.example.test']]] }),
        );
      const domain = request.pathname.split('/')[2]!;
      const hops = Number(request.searchParams.get('hop'));
      if (hops < (domain === 'x.test' ? 17 : 19)) {
        request.searchParams.set('hop', String(hops + 1));
        return Promise.resolve(Response.redirect(request.toString(), 302));
      }
      return Promise.resolve(
        Response.json({
          objectClassName: 'domain',
          ldhName: domain,
          events: [
            { eventAction: 'expiration', eventDate: new Date(start + 86400000).toISOString() },
          ],
        }),
      );
    };
    const messages: string[] = [];
    const deps = {
      ...createWorkerDeps(
        { monitors, notification: { webhook: hook('ops', ['broken', 'x', 'y']) } },
        { fetcher },
      ),
      createNotifier: notifier(async (_url, init) => {
        messages.push(textBody(init?.body));
        return new Response(null, { status: 204 });
      }),
    };
    const pending = runChecks({ MONITOR_HUB: hubNamespace(hub) }, deps, start, cached ? 40 : 0);
    await flush();
    probes.get('broken')!.resolve(downResponse());
    await flush();
    probes.get('slow')!.resolve(healthy());
    await pending;
    expect(messages).toHaveLength(5);
    for (const [i, message] of [
      'broken is down',
      'x is up',
      'y is up',
      'Domain expires',
      'Domain expires',
    ].entries()) {
      expect(messages[i]).toContain(message);
    }
  },
);

it.each(['redirect', 'globalping'] as const)(
  'protects every %s request when a fast check fails',
  async (kind) => {
    const other: MonitorTarget = {
      ...target('other'),
      method: 'GET',
      target: 'https://other.example.test',
      ...(kind === 'globalping' && { checkProxy: 'globalping://test-token' }),
    };
    const broken = target('broken');
    const first = deferred<void>();
    let requests = 0;
    const fetcher: Fetcher = async (url, init) => {
      const source = new URL(url);
      if (source.searchParams.get('name') === broken.target) return downResponse();
      requests++;
      if (requests === 1) await first.promise;
      if (kind === 'redirect') {
        return requests <= 20
          ? Response.redirect(`https://other.example.test/${requests}`)
          : new Response(null, { status: 204 });
      }
      if (init?.method === 'POST') return Response.json({ id: 'm' }, { status: 202 });
      return Response.json(
        requests < 4 ? { status: 'in-progress', results: [] } : finishedMeasurement(),
      );
    };
    const { hub, notifier } = setup([broken, other]);
    const sends: string[] = [];
    const deps = {
      ...createWorkerDeps(
        { monitors: [broken, other], notification: { webhook: hook('ops', ['broken']) } },
        { fetcher },
      ),
      createNotifier: notifier(async (_url, init) => {
        sends.push(textBody(init?.body));
        return new Response(null, { status: 204 });
      }),
    };
    const pending = runChecks(
      { MONITOR_HUB: hubNamespace(hub) },
      deps,
      start,
      kind === 'redirect' ? 24 : 41,
    );
    await flush();
    expect(sends).toEqual([]);
    first.resolve();
    await vi.runAllTimersAsync();
    await pending;
    expect(requests).toBe(kind === 'redirect' ? 21 : 4);
    expect(hub.view().monitors.other?.status).toBe('up');
    expect(downIds(sends)).toEqual(['broken']);
  },
);

it.each([
  { spent: 39, expected: ['a'] },
  { spent: 38, expected: ['a', 'a'] },
])(
  'uses only spare early capacity for a Resend conflict ($spent spent)',
  async ({ spent, expected }) => {
    const { hub, probes, deps, notifier, sends } = setup(['a', 'slow'].map(target), {
      notification: { webhook: { ...hook('ops'), template: 'resend' } },
    });
    deps.createNotifier = notifier(async (_url, init) => {
      sends.push(textBody(init?.body));
      return Response.json({ name: 'invalid_idempotent_request' }, { status: 409 });
    });
    const pending = runChecks({ MONITOR_HUB: hubNamespace(hub) }, deps, start, spent);
    probes.get('a')!.resolve(downResponse());
    await flush();
    expect(downIds(sends)).toEqual(expected);
    probes.get('slow')!.resolve(healthy());
    await pending;
  },
);

it('confirms an early delivery even if the final record throws', async () => {
  const { hub, db, probes, sends, run } = setup(['a', 'slow'].map(target));
  vi.spyOn(hub, 'record').mockImplementation(() => {
    throw new Error('Final record unavailable');
  });
  const pending = expect(run()).rejects.toThrow('Final record unavailable');
  probes.get('a')!.resolve(downResponse());
  await flush();
  expect(downIds(sends)).toEqual(['a']);
  probes.get('slow')!.resolve(healthy());
  await pending;
  expect(db.prepare('SELECT alert FROM incidents').get()).toEqual({ alert: 'sent' });
});

it('holds dispatch while five unrelated probes wait for headers', async () => {
  const { hub, probes, sends, run } = setup(['broken', 'a', 'b', 'c', 'd', 'e'].map(target));
  const pending = run();
  probes.get('broken')!.resolve(downResponse());
  await flush();
  expect(hub.view().monitors.broken).toBeUndefined();
  expect(sends).toEqual([]);
  probes.get('a')!.resolve(healthy());
  await flush();
  expect(hub.view().monitors.broken?.status).toBe('down');
  expect(downIds(sends)).toEqual(['broken']);
  for (const id of ['b', 'c', 'd', 'e']) probes.get(id)!.resolve(healthy());
  await pending;
  expect(downIds(sends)).toEqual(['broken']);
});

it.each([
  { name: 'direct HTTP', overrides: { method: 'GET' }, requests: 20, connections: 1 },
  {
    name: 'external proxy',
    overrides: { method: 'GET', checkProxy: 'https://proxy.example.test' },
    requests: 0,
    connections: 1,
  },
  { name: 'RDAP lookup', overrides: { method: 'DOMAIN' }, requests: 20, connections: 1 },
  { name: 'DNS lookup', overrides: { method: 'DNS' }, requests: 0, connections: 1 },
  { name: 'TCP socket', overrides: { method: 'TCP_PING' }, requests: 0, connections: 1 },
  {
    name: 'VPC with fallback and parallel confirmations',
    overrides: {
      method: 'GET',
      checkProxy: 'vpc',
      checkProxyFallback: true,
      confirmVia: ['vpc', 'https://second.example.test'],
    },
    requests: 63,
    connections: 2,
  },
  {
    name: 'Globalping confirmation',
    overrides: { method: 'GET', confirmVia: 'globalping://test-token' },
    requests: Infinity,
    connections: 1,
  },
] satisfies {
  name: string;
  overrides: Partial<MonitorTarget>;
  requests: number;
  connections: number;
}[])('reserves probe headroom for $name', ({ overrides, requests, connections }) => {
  expect(probeHeadroom({ ...target('a'), ...overrides })).toEqual({ requests, connections });
});

it('reports a stranded down callback once at its original time before recovery', async () => {
  const events: [boolean, number][] = [];
  const { hub, probes, sends, run } = setup([target('a')], {
    notification: { webhook: hook('ops') },
    callbacks: {
      onStatusChange: async (_env, _monitor, up, _since, at) => {
        events.push([up, at]);
      },
    },
  });
  const policy = { gracePeriodSeconds: 0, skipIds: [], skipErrorChanges: false };
  const record = { ...check('a', down()), monitor: target('a') };
  const first = hub.recordEarly('interrupted', 0, now - 60, [record], policy, false, {}, [
    record.monitor,
  ]);
  expect(first?.alerts).toHaveLength(1);
  const pending = run();
  probes.get('a')!.resolve(healthy());
  await pending;
  expect(events).toEqual([
    [false, now - 60],
    [true, now],
  ]);
  expect(sends).toEqual([]);
  expect(
    hub.record(now - 60, [record], policy, false, {}, { token: 'interrupted', released: [] }),
  ).toEqual({ updates: [], alerts: [] });
});
