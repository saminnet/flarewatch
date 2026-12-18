import { expect, it, vi } from 'vite-plus/test';
import type { Fetcher, Webhook } from '@flarewatch/shared';
import { createHub, hubNamespace } from '../helpers/hub';
import { check, down, up } from '../helpers/check-records';
import { createWorkerDeps } from '../helpers/worker-deps';
import { runChecks } from '../../src';

const now = 1_800_000_000;
const policy = { gracePeriodSeconds: 0, skipIds: [], skipErrorChanges: false };
const failure = check('api', down());
const healthy = check('api', up());
const monitors = [failure.monitor];

it('orders distinct runs within a second at early and final commit', () => {
  const { hub, db } = createHub();
  const start = now * 1000;
  hub.record(now, [healthy], policy, false, {}, undefined, start + 500);
  const retry = createHub(db).hub;
  expect(
    retry.recordEarly('old', 0, now, [failure], policy, false, {}, monitors, start + 1),
  ).toBeNull();
  expect(retry.record(now, [failure], policy, false, {}, undefined, start + 500).alerts).toEqual(
    [],
  );
  expect(retry.view().monitors.api?.status).toBe('up');
  expect(
    retry.record(now, [failure], policy, false, {}, undefined, start + 501).alerts,
  ).toMatchObject([{ kind: 'down' }]);
});

it('does not undo a later partial commit with an older same-second final', () => {
  const { hub } = createHub();
  hub.recordEarly('new', 0, now, [failure], policy, false, {}, monitors, now * 1000 + 5);
  hub.record(now, [healthy], policy, false, {}, undefined, now * 1000 + 1);
  expect(hub.view().monitors.api?.status).toBe('down');
});

it('reclaims a lost handoff in transition order and fences the late callback receipt', () => {
  const { hub, db } = createHub();
  hub.recordEarly('lost', 0, now, [failure], policy, false, {}, monitors, now * 1000, true);
  hub.recordEarly(
    'change',
    0,
    now + 1,
    [check('api', down('Timeout'))],
    policy,
    false,
    {},
    monitors,
    (now + 1) * 1000,
    true,
  );
  const record = (at: number) =>
    createHub(db).hub.record(at, [healthy], policy, false, {}, undefined, at * 1000, true);
  const lost = record(now + 60);
  const events = ['down', 'error', 'up'];
  expect(lost.updates.map((u) => u.changeType)).toEqual(events);
  expect(record(now + 100).updates.filter((u) => u.changeType !== 'none')).toEqual([]);
  const reclaimed = record(now + 1260);
  expect(reclaimed.updates.slice(0, 3).map((u) => u.changeType)).toEqual(events);
  hub.confirmAlerts([], lost.callbackClaim);
  const again = record(now + 2460);
  expect(again.updates.slice(0, 3).map((u) => u.checkedAt)).toEqual([now, now + 1, now + 60]);
  const afterExpiry = record(now + 3660);
  expect(afterExpiry.updates.map((u) => u.changeType)).toEqual(events);
  expect(db.prepare('SELECT COUNT(*) AS n FROM callbacks').get()).toEqual({ n: 3 });
  hub.confirmAlerts([], afterExpiry.callbackClaim);
  expect(record(now + 4860).updates.filter((u) => u.changeType !== 'none')).toEqual([]);
});

it('confirms operator delivery before the callback and its claim after invocation', async () => {
  const { hub, db } = createHub();
  const network: Fetcher = async (url) =>
    new Response('', { status: String(url).startsWith('https://hooks.example/') ? 200 : 503 });
  vi.stubGlobal('fetch', network);
  const receipts: unknown[] = [];
  const deps = createWorkerDeps(
    {
      monitors,
      notification: { webhook: { url: 'https://hooks.example/send' } },
      callbacks: {
        onIncident: async () => {
          receipts.push(
            db
              .prepare('SELECT alert, (SELECT count(*) FROM callbacks) AS pending FROM incidents')
              .get(),
          );
        },
      },
    },
    { fetcher: network },
  );
  await runChecks({ MONITOR_HUB: hubNamespace(hub) }, deps);
  expect(receipts).toEqual([{ alert: 'sent', pending: 1 }]);
  expect(db.prepare('SELECT id FROM callbacks').all()).toEqual([]);
});

it.each([true, false])(
  'reserves one extra request only for a configured callback (%s)',
  async (configured) => {
    const { hub } = createHub();
    const targets = Array.from({ length: 47 }, (_, i) => check('api' + i, up()).monitor);
    const probed = new Set<string>();
    const network: Fetcher = async (url) => {
      probed.add(String(url));
      return new Response('ok');
    };
    const deps = createWorkerDeps(
      {
        monitors: targets.map((m) => ({ ...m, target: 'https://example.com/' + m.id })),
        callbacks: configured ? { onIncident: async () => {} } : {},
        notification: { webhook: { url: 'https://hooks.example/send' } },
      },
      { fetcher: network },
    );
    await runChecks({ MONITOR_HUB: hubNamespace(hub) }, deps);
    expect(probed.size).toBe(configured ? 45 : 46);
  },
);

it('passes routine down samples directly without growing the durable callback queue', () => {
  const { hub, db } = createHub();
  const records = Array.from({ length: 120 }, (_, i) => check('api' + i, down()));
  const run = (at: number) =>
    hub.record(now + at, records, undefined, false, {}, undefined, undefined, true);
  const first = run(0);
  expect(first.updates).toHaveLength(100);
  hub.confirmAlerts([], first.callbackClaim);
  const second = run(60);
  expect(second.updates.filter((u) => u.changeType === 'down')).toHaveLength(20);
  expect(second.updates.filter((u) => u.changeType === 'none')).toHaveLength(120);
  hub.confirmAlerts([], second.callbackClaim);
  expect(run(120).callbackClaim).toBeUndefined();
  expect(db.prepare('SELECT id FROM callbacks').all()).toEqual([]);
});

it('reports only the actual recovery after a lost final reply, close and restart', () => {
  const { hub, db } = createHub();
  hub.recordEarly('held', 0, now, [failure], policy, false, {}, monitors);
  const lost = hub.record(now, [failure], policy, false, {}, { token: 'held', released: [] });
  const record = (at: number) => createHub(db).hub.record(now + at, [healthy], policy).alerts;
  expect(record(60)).toEqual([]);
  expect(record(1199)).toEqual([]);
  const retry = record(1200);
  const history = [{ kind: 'recovered', incidentStartTime: now, at: now + 60 }];
  expect(retry).toMatchObject(history);
  hub.confirmAlerts(lost.alerts.map((a) => ({ ...a, delivered: true })));
  expect(record(1260)).toEqual([]);
  hub.confirmAlerts(retry.map((a) => ({ ...a, delivered: false, deferred: true })));
  expect(db.prepare('SELECT kind FROM pending_recoveries').all()).toEqual([{ kind: 'down' }]);
  const refused = record(1320);
  expect(refused).toMatchObject(history);
  hub.confirmAlerts(refused.map((a) => ({ ...a, delivered: false })));
  const lostRecovery = record(1380);
  expect(lostRecovery).toMatchObject(history);
  const sent = record(2580);
  expect(sent).toMatchObject(history);
  hub.confirmAlerts(lostRecovery.map((a) => ({ ...a, delivered: true })));
  expect(db.prepare('SELECT kind FROM pending_recoveries').all()).toEqual([{ kind: 'down' }]);
  hub.confirmAlerts(sent.map((a) => ({ ...a, delivered: true })));
  hub.confirmAlerts(lost.alerts.map((a) => ({ ...a, delivered: true })));
  expect(record(3780)).toEqual([]);
  expect(db.prepare('SELECT kind FROM pending_recoveries').all()).toEqual([]);
});

it('does not recreate a cancelled recovery on late acceptance of the down alert', () => {
  const { hub } = createHub();
  const claim = hub.record(now, [failure], policy).alerts;
  hub.record(now + 60, [healthy], policy);
  hub.record(now + 120, [healthy], { ...policy, skipIds: ['api'] });
  hub.confirmAlerts(claim.map((a) => ({ ...a, delivered: true })));
  expect(hub.record(now + 180, [healthy], policy).alerts).toEqual([]);
});

const resend: Webhook = {
  url: 'https://hooks.example/send',
  template: 'resend',
  options: { from: 'status@example.com', to: 'ops@example.com' },
};
const conflict = (name = 'invalid_idempotent_request') => Response.json({ name }, { status: 409 });

function mailRun(webhook: Webhook | Webhook[] = resend) {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { db } = createHub();
  const mail: { body: string; key: string | null }[] = [];
  const run = (at: number, status: number, replies: Response[] = [], spent = 0) => {
    vi.setSystemTime((now + at) * 1000);
    const network: Fetcher = async (url, init) => {
      if (!String(url).startsWith('https://hooks.example/')) return new Response('', { status });
      mail.push({
        body: typeof init?.body === 'string' ? init.body : '',
        key: new Headers(init?.headers).get('Idempotency-Key'),
      });
      return replies.shift() ?? new Response('ok');
    };
    vi.stubGlobal('fetch', network);
    const deps = createWorkerDeps({ monitors, notification: { webhook } }, { fetcher: network });
    return runChecks({ MONITOR_HUB: hubNamespace(createHub(db).hub) }, deps, undefined, spent);
  };
  const interrupt = async (at: number, status: number, replies: Response[] = []) => {
    db.exec(
      "CREATE TRIGGER lose BEFORE UPDATE ON incidents WHEN NEW.alert='sent' BEGIN SELECT RAISE(ABORT,'lost'); END",
    );
    await expect(run(at, status, replies)).rejects.toThrow('lost');
    db.exec('DROP TRIGGER lose');
  };
  return { mail, run, interrupt };
}

it('sends Resend the original outage duration under a new recovery key after a lost receipt', async () => {
  const { mail, run, interrupt } = mailRun();
  await interrupt(0, 503);
  await run(180, 200);
  await run(1200, 200);
  await run(2400, 200);
  expect(mail.map((m) => m.body)).toEqual([
    expect.stringContaining('is down'),
    expect.stringContaining('Recovered after 3 minutes'),
  ]);
  expect(mail[1]?.key).toBeTruthy();
  expect(mail[1]?.key).not.toBe(mail[0]?.key);
});

it('requires acceptance under a new Resend key before ordinary recovery', async () => {
  const { mail, run, interrupt } = mailRun();
  await interrupt(0, 503);
  await run(1200, 502, [conflict()]);
  expect(mail[1]?.body).not.toBe(mail[0]?.body);
  expect(mail[1]?.key).toBe(mail[0]?.key);
  expect(mail[2]?.key).toBeTruthy();
  expect(mail[2]?.key).not.toBe(mail[1]?.key);
  expect(mail[2]?.body).toBe(mail[1]?.body);
  await run(1260, 200);
  expect(mail.slice(3).map((m) => m.body)).toEqual([
    expect.stringContaining('Recovered after 21 minutes'),
  ]);
});

it('replays the same replacement after an interrupted Resend confirmation', async () => {
  const { mail, run, interrupt } = mailRun();
  await run(0, 503, [conflict(), new Response('', { status: 400 })]);
  await interrupt(60, 502, [conflict()]);
  await run(1260, 502, [conflict()]);
  expect(mail[2]?.key).toBe(mail[0]?.key);
  expect(mail[3]?.body).not.toBe(mail[1]?.body);
  expect(mail[3]?.key).toBeTruthy();
  expect(mail[3]?.key).not.toBe(mail[1]?.key);
  expect(mail.slice(4)).toEqual(mail.slice(2, 4));
  await run(1320, 200, [conflict()]);
  expect(mail.slice(6).map((m) => m.body)).toEqual([
    expect.stringContaining('Recovered after 22 minutes'),
  ]);
});

it.each([409, 422])(
  'stops after one replacement and sends no recovery on refusal (%i)',
  async (status) => {
    const { mail, run } = mailRun();
    await run(0, 503, [new Response('', { status: 400 })]);
    await run(60, 502, [conflict(), status === 409 ? conflict() : new Response('', { status })]);
    await run(120, 200);
    expect(mail.slice(2).map((m) => m.body)).toEqual([mail[1]?.body]);
    expect(mail[2]?.key).not.toBe(mail[1]?.key);
  },
);

it.each(['concurrent', 'custom', 'budget', 'other template', 'other status'])(
  'does not replace or confirm a refused key (%s)',
  async (reason) => {
    const { mail, run, interrupt } = mailRun({
      ...resend,
      ...(reason === 'custom' && { headers: { 'idempotency-key': 'operator-key' } }),
      ...(reason === 'other template' && { template: 'slack' as const }),
    });
    await interrupt(0, 503);
    const refusal =
      reason === 'other status'
        ? Response.json({ name: 'invalid_idempotent_request' }, { status: 400 })
        : conflict(reason === 'concurrent' ? 'concurrent_idempotent_requests' : undefined);
    await run(1200, 502, [refusal], reason === 'budget' ? 45 : 0);
    await run(1260, 200);
    expect(mail[1]?.body).not.toBe(mail[0]?.body);
    expect(mail[1]?.key).toBe(reason === 'custom' ? 'operator-key' : mail[0]?.key);
    expect(mail.slice(2)).toEqual([]);
  },
);

it('charges the only spare request without taking the next route slot', async () => {
  const { mail, run } = mailRun([
    resend,
    { ...resend, options: { ...resend.options, to: 'second@example.com' } },
  ]);
  await run(0, 503, [conflict(), conflict(), conflict()], 43);
  expect(mail.map((m) => (JSON.parse(m.body) as { to: string }).to)).toEqual([
    'ops@example.com',
    'ops@example.com',
    'second@example.com',
  ]);
});

it('reuses a receiver identity across an accepted but unconfirmed webhook', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { hub, db } = createHub();
  const calls: { url: string; key: string | null }[] = [];
  const network: Fetcher = async (url, options) => {
    if (String(url).startsWith('https://hooks.example/')) {
      calls.push({ url: String(url), key: new Headers(options?.headers).get('Idempotency-Key') });
      return new Response('ok');
    }
    return new Response('down', { status: 503 });
  };
  vi.stubGlobal('fetch', network);
  const deps = createWorkerDeps(
    {
      monitors,
      notification: { webhook: { url: 'https://hooks.example/send', template: 'matrix' } },
    },
    { fetcher: network },
  );
  const run = (at: number) => {
    vi.setSystemTime((now + at) * 1000);
    return runChecks({ MONITOR_HUB: hubNamespace(hub) }, deps);
  };
  db.exec(
    "CREATE TRIGGER lose BEFORE UPDATE ON incidents WHEN NEW.alert='sent' BEGIN SELECT RAISE(ABORT,'interrupted'); END",
  );
  await expect(run(0)).rejects.toThrow('interrupted');
  db.exec('DROP TRIGGER lose');
  await run(1200);
  expect(calls[0]?.key).toBeTruthy();
  expect(calls[1]).toEqual(calls[0]);
});

it.each([true, false])(
  'honors a legacy expiry outcome (deferred: %s) without undoing acceptance',
  (deferred) => {
    const { hub, db } = createHub();
    const warning = check('api', {
      ok: true,
      latency: 1,
      warning: { text: 'Soon', expiryDate: now + 86400 },
    });
    const record = (at: number) => hub.record(now + at, [warning], policy).alerts;
    const first = record(0);
    db.exec('UPDATE expiry_alerts SET lease_until=0');
    hub.confirmAlerts(first.map((a) => ({ ...a, delivered: false, deferred })));
    if (!deferred) {
      for (let i = 1; i < 60; i++) expect(record(i)).toEqual([]);
    }
    const retry = record(60);
    expect(retry).toMatchObject([{ kind: 'expiry' }]);
    hub.confirmAlerts(retry.map((a) => ({ ...a, delivered: true })));
    hub.confirmAlerts(retry.map((a) => ({ ...a, delivered: false, deferred })));
    expect(record(1260)).toEqual([]);
    expect(db.prepare('SELECT retry_run FROM expiry_alerts').get()).toEqual({ retry_run: null });
  },
);

it('reclaims interrupted expiry delivery but ignores obsolete receipts', () => {
  const { hub, db } = createHub();
  const warning = check('api', {
    ok: true,
    latency: 1,
    warning: { text: 'Soon', expiryDate: now + 86400 },
  });
  const record = (at: number) => createHub(db).hub.record(now + at, [warning], policy).alerts;
  const first = record(0);
  expect(first).toMatchObject([{ kind: 'expiry', expiryDate: now + 86400 }]);
  expect(record(1199)).toEqual([]);
  const retry = record(1200);
  expect(retry).toMatchObject([{ kind: 'expiry' }]);
  hub.confirmAlerts(first.map((a) => ({ ...a, delivered: true })));
  const last = record(2400);
  expect(last).toMatchObject([{ kind: 'expiry' }]);
  hub.confirmAlerts(last.map((a) => ({ ...a, delivered: true })));
  hub.confirmAlerts(last.map((a) => ({ ...a, delivered: false, deferred: true })));
  expect(record(3600)).toEqual([]);
  expect(record(4800)).toEqual([]);
});
