import { afterEach, expect, it, vi } from 'vite-plus/test';
import type { Fetcher, MonitorTarget, WorkerConfig } from '@flarewatch/shared';
import { runChecks } from '../src/index';
import { createNotifier } from '../src/notifications/webhook';
import type { AlertEmailBinding } from '../src/notifications/email';
import { createHub, hubNamespace } from './helpers/hub';
import { createWorkerDeps } from './helpers/worker-deps';

const start = 1_800_000_000_000;

function setup(
  notification: NonNullable<WorkerConfig['notification']>,
  fetcher: Fetcher,
  ids = ['a'],
) {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const { hub } = createHub();
  const confirmation = vi.spyOn(hub, 'confirmAlerts');
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const monitors = ids.map((id): MonitorTarget => ({
    id,
    name: id,
    method: 'GET',
    target: `https://${id}.example.test`,
  }));
  const deps = {
    ...createWorkerDeps(
      { monitors, notification },
      {
        fetcher: async () => new Response(null, { status: 503 }),
      },
    ),
    createNotifier: (webhooks: Parameters<typeof createNotifier>[0]) =>
      createNotifier(webhooks, fetcher),
  };
  return {
    confirmation,
    run: (options: { email?: AlertEmailBinding; spent?: number; triggered?: boolean } = {}) =>
      runChecks(
        { MONITOR_HUB: hubNamespace(hub), ...(options.email && { ALERT_EMAIL: options.email }) },
        deps,
        start,
        options.spent,
        options.triggered,
      ),
    timing: () =>
      JSON.parse(
        String(
          info.mock.calls.find(([line]) => String(line).includes('"message":"Complete"'))?.[0],
        ),
      ) as unknown,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

const flush = () => vi.advanceTimersByTimeAsync(0);
const hook = (id: string) => `https://${id}.example.test/`;
const ok = () => new Response(null, { status: 204 });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('bounds operator concurrency and confirms only after the last completion', async () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const gates = ids.map(() => deferred<Response>());
  const starts: string[] = [];
  const { confirmation, run, timing } = setup(
    {
      summaryAfter: 2,
      webhook: ids.map((id) => ({ url: hook(id), monitors: id === 'b' ? ['b', 'c'] : [id] })),
    },
    (url) => {
      starts.push(url);
      return gates[ids.findIndex((id) => hook(id) === url)]!.promise;
    },
    ids,
  );

  const pending = run();
  await flush();
  expect(starts).toEqual(ids.slice(0, 4).map(hook));
  await vi.advanceTimersByTimeAsync(10);
  gates[2]!.resolve(ok());
  await flush();
  expect(starts).toEqual(ids.map(hook));
  gates[1]!.resolve(new Response(null, { status: 503 }));
  for (const i of [3, 4]) gates[i]!.resolve(ok());
  await vi.advanceTimersByTimeAsync(60);
  expect(confirmation).not.toHaveBeenCalled();
  gates[0]!.resolve(ok());
  await pending;

  expect(
    confirmation.mock.calls.map(([outcomes]) =>
      outcomes.map(({ monitorId, delivered, deferred }) => ({ monitorId, delivered, deferred })),
    ),
  ).toEqual([
    ids.map((monitorId) => ({ monitorId, delivered: monitorId !== 'b', deferred: undefined })),
  ]);
  expect(timing()).toMatchObject({
    deliveryAttempts: 5,
    deliverySuccesses: 4,
    deliveryWindowMs: 70,
  });
});

it('keeps URL aliases, template rewrites and duplicate email recipients in configuration order', async () => {
  const release = deferred<void>();
  const releaseEmail = deferred<void>();
  const starts: string[] = [];
  const matrixUrls: string[] = [];
  const pairs = [
    [
      { url: 'https://HOOK.example.test:443/a/../in#one' },
      { url: 'https://hook.example.test/in#two' },
    ],
    [
      { url: 'https://matrix.example.test/send', template: 'matrix' as const, monitors: ['a'] },
      { url: 'https://matrix.example.test/send/', template: 'matrix' as const, monitors: ['b'] },
    ],
    [
      { url: 'https://bot:one@chat.example.test/messages', template: 'zulip' as const },
      { url: 'https://bot:two@chat.example.test/messages', template: 'zulip' as const },
    ],
  ];
  const { run } = setup(
    {
      summaryAfter: 2,
      webhook: pairs.flatMap((pair, i) =>
        pair.map((config, j) => ({ ...config, headers: { 'x-order': `${i}:${j}` } })),
      ),
      email: ['Ops@inbox.example.test', 'ops@inbox.example.test'].map((to, i) => ({
        to,
        from: `sender${i}@mail.example.test`,
      })),
    },
    async (url, init) => {
      const order = new Headers(init?.headers).get('x-order')!;
      if (order.startsWith('1:')) matrixUrls.push(url);
      starts.push(order);
      if (order.endsWith(':0')) await release.promise;
      return ok();
    },
    ['a', 'b'],
  );
  const pending = run({
    email: {
      async send({ from }) {
        starts.push(from);
        if (from.startsWith('sender0')) await releaseEmail.promise;
      },
    },
  });
  await flush();
  expect(starts).toEqual(['0:0', '1:0', '2:0', 'sender0@mail.example.test']);
  release.resolve();
  await flush();
  expect(starts.slice(4).sort()).toEqual(['0:1', '1:1', '2:1']);
  releaseEmail.resolve();
  await pending;
  expect(starts.slice(7)).toEqual(['sender1@mail.example.test']);
  expect(matrixUrls).toEqual([
    expect.stringMatching(/^https:\/\/matrix\.example\.test\/send\/a%3A/),
    expect.stringMatching(/^https:\/\/matrix\.example\.test\/send\/b%3A/),
  ]);
});

it('allocates spare requests in configuration order before spending channel reserves', async () => {
  const release = deferred<void>();
  const first: unknown[] = [];
  const second: unknown[] = [];
  const email: string[] = [];
  const { run } = setup(
    {
      webhook: ['first', 'second'].map((id) => ({ url: hook(id), payload: '$MSG' })),
      email: { from: 'sender@mail.example.test', to: 'ops@inbox.example.test' },
    },
    async (url, init) => {
      const text: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      if (url === hook('first')) {
        first.push(text);
        await release.promise;
      } else second.push(text);
      return ok();
    },
    ['a', 'b', 'c', 'd'],
  );
  const pending = run({
    spent: 38,
    email: {
      async send({ text }) {
        email.push(text);
      },
    },
  });
  await flush();
  expect(first).toEqual([expect.stringContaining('a is down')]);
  expect(second).toEqual(['Down\n- a\n- b\n- c\n- d']);
  expect(email).toEqual([expect.stringContaining('Down\n- a\n- b\n- c\n- d')]);
  release.resolve();
  await pending;
  expect(first).toEqual([
    expect.stringContaining('a is down'),
    expect.stringContaining('b is down'),
    'Down\n- c\n- d',
  ]);
});

it('defers unsent alerts when the deadline passes within a destination and while a destination waits', async () => {
  const release = deferred<Response>();
  const starts: string[] = [];
  const { confirmation, run, timing } = setup(
    {
      webhook: [
        { url: hook('a'), monitors: ['a', 'b', 'b2'] },
        ...['c', 'd', 'e', 'f'].map((id) => ({ url: hook(id), monitors: [id] })),
      ],
    },
    (url) => {
      starts.push(url);
      return release.promise;
    },
    ['a', 'b', 'b2', 'c', 'd', 'e', 'f'],
  );
  const pending = run({ triggered: true });
  await flush();
  expect(starts).toEqual(['a', 'c', 'd', 'e'].map(hook));
  await vi.advanceTimersByTimeAsync(22_001);
  release.resolve(ok());
  await pending;
  expect(starts).toEqual(['a', 'c', 'd', 'e'].map(hook));
  expect(
    confirmation.mock.calls[0]?.[0]
      .filter(({ deferred }) => deferred)
      .map(({ monitorId, delivered }) => ({ monitorId, delivered })),
  ).toEqual([
    { monitorId: 'b', delivered: false },
    { monitorId: 'b2', delivered: false },
    { monitorId: 'f', delivered: false },
  ]);
  expect(timing()).toMatchObject({ deliveryAttempts: 4, deliverySuccesses: 4 });
});

it.each([
  { spent: 0, elapsed: 22_001, expected: ['a is down'] },
  { spent: 40, elapsed: 0, expected: ['a is down', 'b is down', 'FlareWatch (2 alerts)'] },
])(
  'protects the trigger deadline and later alerts on Resend conflict ($spent spent)',
  async ({ spent, elapsed, expected }) => {
    const subjects: string[] = [];
    const { run } = setup(
      { webhook: { url: hook('mail'), template: 'resend' } },
      async (_, init) => {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
          subject: string;
        };
        subjects.push(body.subject);
        vi.setSystemTime(start + elapsed);
        return Response.json({ name: 'invalid_idempotent_request' }, { status: 409 });
      },
      ['a', 'b', 'c', 'd'],
    );
    await run({ spent, triggered: true });
    expect(subjects).toEqual(expected.map((subject): unknown => expect.stringContaining(subject)));
  },
);

it('keeps unused reserves available to a destination with a shorter margin', async () => {
  const release = deferred<Response>();
  const starts: string[] = [];
  const { confirmation, run } = setup(
    {
      webhook: [
        { url: hook('slow'), timeout: 25_000 },
        { url: hook('slow') },
        { url: hook('fast'), timeout: 1_000 },
      ],
    },
    (url) => {
      starts.push(url);
      return url === hook('slow') ? release.promise : Promise.resolve(ok());
    },
  );
  const pending = run({ spent: 44, triggered: true });
  await flush();
  await vi.advanceTimersByTimeAsync(22_001);
  release.resolve(new Response(null, { status: 503 }));
  await pending;
  expect(starts).toEqual([hook('slow'), hook('fast')]);
  expect(confirmation.mock.calls[0]?.[0]).toMatchObject([{ monitorId: 'a', delivered: true }]);
});
