import { expect, it } from 'vite-plus/test';
import type { AlertPolicy } from '../../src/hub/alerts';
import { rewindStatements } from '../helpers/schema-rewind';
import downgrade from '../../src/downgrade';
import { createHub, hubNamespace } from '../helpers/hub';
import { check, down, up } from '../helpers/check-records';

const now = 1_800_000_000;
const policy: AlertPolicy = { gracePeriodSeconds: 0, skipIds: [], skipErrorChanges: false };
const a = check('a', down());
const b = check('b', down());
const healthy = [check('a', up()), check('b', up())];
const monitors = [a.monitor, b.monitor];

function setup() {
  const { hub, db } = createHub();
  const early = (token: string, id = 0, time = now, records = [a]) =>
    hub.recordEarly(token, id, time, records, policy, false, {}, monitors);
  const final = (token?: string, released: number[] = [], time = now, records = [a, b]) =>
    hub.record(time, records, policy, false, {}, token ? { token, released } : undefined);
  const rows = () =>
    db
      .prepare(`SELECT key FROM meta WHERE key LIKE 'early:%'
    UNION ALL SELECT 'early:' || json_extract(j.value, '$[0]') AS key
    FROM meta AS m, json_each(m.markers) AS j WHERE m.key = 'last_update' ORDER BY key`)
      .all();
  const sweep = () => {
    final(undefined, [], now + 3602);
    expect(rows()).toEqual([]);
  };
  return { hub, db, early, final, rows, sweep };
}

it('firstRunEarlyUpsertsMeta and earlyRecordReservesRun without removing other monitors', () => {
  const { hub, db, early, final, sweep } = setup();
  expect(early('first', 0, now, [b])?.run).toBe(1);
  expect(hub.view().lastUpdate).toBe(0);
  expect(hub.view().monitors.b?.latest).toBeUndefined();
  expect(early('other', 0, now + 1)?.run).toBe(2);
  expect(hub.view().monitors.b?.status).toBe('down');
  expect(db.prepare('SELECT alert, alert_run FROM incidents ORDER BY monitor_id').all()).toEqual([
    { alert: 'sending', alert_run: 2 },
    { alert: 'sending', alert_run: 1 },
  ]);
  expect(final('first', [0]).alerts).toEqual([]);
  expect(hub.view().monitors.b?.latest?.time).toBe(now);
  sweep();
});

it('secondEarlyBatchSameRun and finalReusesReservedRun without applying a result twice', () => {
  const { hub, db, early, final, sweep } = setup();
  const threshold = { ...a, monitor: { ...a.monitor, downAfterChecks: 2 } };
  expect(early('both', 0, now, [threshold])).toMatchObject({ run: 1, updates: [], alerts: [] });
  expect(early('both', 1, now, [b])).toMatchObject({ run: 1, alerts: [{ monitorId: 'b' }] });
  expect(final('both', [0, 1], now, [threshold, b])).toMatchObject({
    updates: [{ monitorId: 'b', changeType: 'down' }],
    alerts: [],
  });
  expect(final('both', [0, 1], now, [threshold, b])).toEqual({ updates: [], alerts: [] });
  expect(hub.view().monitors.a?.status).toBe('up');
  expect(db.prepare("SELECT runs FROM meta WHERE key = 'last_update'").get()).toEqual({ runs: 1 });
  sweep();
});

it('olderRunSkipsNewerEarlyMonitor on both entry points and keeps run numbers unique', () => {
  const { hub, db, early, final, sweep } = setup();
  expect(early('new', 0, now + 1)?.run).toBe(1);
  const oldError = check('a', down('Older error'));
  expect(early('old', 0, now, [oldError])?.updates).toEqual([]);
  expect(final('old', [0], now, healthy).updates.map(({ monitorId }) => monitorId)).toEqual(['b']);
  expect(hub.view().monitors.a?.incidents[0]?.error).toEqual(['Unavailable']);
  final('new', [0], now + 1);
  expect(db.prepare("SELECT runs FROM meta WHERE key = 'last_update'").get()).toEqual({ runs: 2 });
  sweep();
});

it('earlyRecordStale and finalWithoutEarly leave no reservation', () => {
  const { hub, early, rows, final, sweep } = setup();
  final(undefined, [], now + 1, healthy);
  expect(early('stale')).toBeNull();
  expect(rows()).toEqual([]);
  expect(hub.view().monitors.a?.status).toBe('up');
  sweep();
});

it.each([{ released: [] }, { released: [0] }])(
  'lateEarlyRpcAfterFinalIsRefused and consumedMarkSwept (released $released)',
  ({ released }) => {
    const { hub, early, final, rows, sweep } = setup();
    if (released.length) expect(early('late', 0, now, [b])?.run).toBe(1);
    final('late', released, now, healthy);
    expect(rows()).toEqual([{ key: 'early:late' }]);
    expect(early('late', 1)).toBeNull();
    expect(hub.view().monitors.a?.status).toBe('up');
    sweep();
  },
);

it('keeps the replay marker through two same-second finals', () => {
  const { hub, early, final } = setup();
  final('first', [], now, healthy);
  const newer = [check('a', up(23)), healthy[1]!];
  hub.record(now, newer, policy, false, {}, { token: 'second', released: [] }, now * 1000 + 1);
  expect(early('first')).toBeNull();
  expect(final('first')).toEqual({ updates: [], alerts: [] });
  expect(hub.view().monitors.a).toMatchObject({ status: 'up', latest: { ping: 23, time: now } });
});

it.each(['early', 'final'] as const)(
  'sweeps only after a newer completion and rejects both old RPCs after the %s sweep',
  (sweeper) => {
    const { hub, early, final, rows } = setup();
    final('old', [], now, healthy);
    expect(early('new', 0, now + 1, [])?.alerts).toEqual([]);
    final('new', [], now + 1, healthy);
    expect(rows()).toContainEqual({ key: 'early:old' });

    if (sweeper === 'early') expect(early('sweep', 0, now + 2, [])?.alerts).toEqual([]);
    else expect(final(undefined, [], now + 2, healthy).alerts).toEqual([]);
    expect(rows()).not.toContainEqual({ key: 'early:old' });

    const newer = hub.view();
    expect(early('old')).toBeNull();
    expect(final('old')).toEqual({ updates: [], alerts: [] });
    expect(hub.view()).toEqual(newer);
  },
);

it('hands back a pending alert once after two newer completions, without stale callbacks', () => {
  const { hub, early, final, rows, sweep } = setup();
  const reply = early('stale');
  expect(reply?.alerts).toMatchObject([{ monitorId: 'a', kind: 'down' }]);
  expect(
    final(undefined, [], now + 1, [a, b])
      .updates.filter((u) => u.changeType === 'down')
      .map((u) => u.monitorId),
  ).toEqual(['a', 'b']);
  expect(final(undefined, [], now + 2, [a, b]).updates.every((u) => u.changeType === 'none')).toBe(
    true,
  );
  const newer = hub.view();
  expect(final('stale')).toEqual({ updates: [], alerts: reply?.alerts });
  expect(final('stale')).toEqual({ updates: [], alerts: [] });
  expect(early('stale', 1)).toBeNull();
  expect(hub.view()).toEqual(newer);
  expect(rows()).toEqual([]);
  sweep();
});

it('sweeps at most 100 markers per call, even when all are redundant', () => {
  const { final, rows } = setup();
  for (let i = 0; i < 101; i++) final(`run-${i}`, [], now, healthy);
  final(undefined, [], now + 1, healthy);
  expect(rows()).toHaveLength(101);
  final(undefined, [], now + 2, healthy);
  expect(rows()).toHaveLength(1);
  final(undefined, [], now + 3, healthy);
  expect(rows()).toEqual([]);
});

it('crashedReservationSwept and a stale alert outcome does not override the new claim', () => {
  const { db, hub, early, final, rows } = setup();
  const first = early('crash');
  const next = final(undefined, [], now + 3600, [a, healthy[1]!]);
  expect(rows()).toEqual([]);
  expect(first?.alerts).toHaveLength(1);
  expect(next.alerts).toMatchObject([{ monitorId: 'a', run: 2 }]);
  hub.confirmAlerts(first!.alerts.map((alert) => ({ ...alert, delivered: true })));
  expect(db.prepare("SELECT alert, alert_run FROM incidents WHERE monitor_id = 'a'").get()).toEqual(
    {
      alert: 'sending',
      alert_run: 2,
    },
  );
});

it.each([0, 1])('spills only beyond 8192 encoded bytes (extra bytes: %i)', (extra) => {
  const { db, final, rows, early } = setup();
  const fixed = JSON.stringify([['', { state: 'consumed', now }]]).length;
  const token = 'é'.repeat(4000) + 'x'.repeat(8192 - fixed - 8000 + extra);
  final(token, [], now, healthy);
  expect(
    db
      .prepare("SELECT length(CAST(markers AS BLOB)) AS bytes FROM meta WHERE key='last_update'")
      .get(),
  ).toEqual({ bytes: extra ? 2 : 8192 });
  expect(rows()).toEqual([{ key: `early:${token}` }]);
  expect(early(token)).toBeNull();
});

it('keeps handbacks across an upgrade, a restart and a failed mixed-layout write', () => {
  const { db, rows } = setup();
  const applied = db.prepare('SELECT MAX(id) AS id FROM _migrations').get()!.id;
  db.exec(rewindStatements(Number(applied), 19).join(';'));
  db.exec(`INSERT INTO meta(key,value,runs) VALUES ('last_update','0',1),
    ('early:legacy','{"state":"reserved","now":1800000000,"run":1,"batches":[{"id":0,"applied":[],"alerts":[],"updates":[]}]}',0)`);
  const hub = createHub(db).hub;
  const reply = hub.recordEarly('pending', 0, now, [a], policy, false, {}, monitors);
  expect(reply?.alerts).toMatchObject([{ monitorId: 'a', kind: 'down' }]);
  expect(rows()).toEqual([{ key: 'early:legacy' }, { key: 'early:pending' }]);
  db.exec(`CREATE TRIGGER reject_update BEFORE UPDATE ON meta WHEN NEW.key = 'last_update'
    BEGIN SELECT RAISE(ABORT, 'storage failed'); END`);
  const finish = () =>
    createHub(db).hub.record(now, [a, b], policy, false, {}, { token: 'legacy', released: [] });
  expect(finish).toThrow('storage failed');
  db.exec('DROP TRIGGER reject_update');
  expect(finish().alerts).toMatchObject([{ monitorId: 'b' }]);
  expect(finish()).toEqual({ updates: [], alerts: [] });
  const retry = () =>
    createHub(db).hub.record(now, [a, b], policy, false, {}, { token: 'pending', released: [] });
  expect(retry().alerts).toEqual(reply?.alerts);
  expect(retry()).toEqual({ updates: [], alerts: [] });
});

it('spills an existing marker when latest samples leave too little room', () => {
  const { db, early, rows, final } = setup();
  const reply = early('pending');
  const samples = JSON.stringify({ a: { ping: 1, loc: 'é'.repeat(949940), time: now } });
  db.prepare("UPDATE meta SET latest=? WHERE key='last_update'").run(samples);
  early('other', 0, now, []);
  expect(db.prepare("SELECT key FROM meta WHERE key='early:pending'").get()).toEqual({
    key: 'early:pending',
  });
  expect(rows()).toHaveLength(2);
  expect(final('pending').alerts).toEqual([
    ...reply!.alerts,
    expect.objectContaining({ monitorId: 'b', kind: 'down', run: 1 }),
  ]);
});

it('refuses a downgrade until the handback and confirmation, then preserves replay protection', () => {
  const { hub, db, early, final, rows } = setup();
  const prepare = () => hub.prepareReservationDowngrade();
  early('pending');
  expect(prepare).toThrow('Unfinished early check');
  const reply = final('pending', [], now, [a]);
  expect(reply.alerts).toMatchObject([{ monitorId: 'a' }]);
  expect(prepare).toThrow('Unconfirmed alert delivery');
  final(undefined, [], now + 1, healthy);
  expect(prepare).toThrow('Unconfirmed alert delivery');
  hub.confirmAlerts(reply.alerts.map((alert) => ({ ...alert, delivered: true })));
  db.exec(
    `CREATE TRIGGER reject_export BEFORE UPDATE ON meta BEGIN SELECT RAISE(ABORT, 'export failed'); END`,
  );
  expect(prepare).toThrow('export failed');
  expect(rows()).toEqual([{ key: 'early:pending' }]);
  db.exec('DROP TRIGGER reject_export');
  prepare();
  prepare();
  expect(db.prepare("SELECT markers FROM meta WHERE key='last_update'").get()).toEqual({
    markers: '[]',
  });
  expect(db.prepare("SELECT value FROM meta WHERE key='early:pending'").get()).toEqual({
    value: JSON.stringify({ state: 'consumed', now }),
  });
  expect(early('pending')).toBeNull();
});

it('reconciles identical reservations without repeating a handback or reopening a consumed token', () => {
  const { db, early, final, rows } = setup();
  const duplicate = () =>
    db.exec(`INSERT INTO meta(key,value)
    SELECT 'early:copy',json_extract(markers,'$[0][1]') FROM meta WHERE key='last_update'`);
  const reply = early('copy');
  expect(reply?.alerts).toMatchObject([{ monitorId: 'a' }]);
  duplicate();
  expect(rows()).toHaveLength(2);
  expect(final('copy', [], now, [a]).alerts).toEqual(reply?.alerts);
  expect(rows()).toEqual([{ key: 'early:copy' }]);
  duplicate();
  expect(early('copy')).toBeNull();
  expect(rows()).toEqual([{ key: 'early:copy' }]);
  expect(final('copy')).toEqual({ updates: [], alerts: [] });
});

it('refuses conflicting copies even at the same timestamp and rolls back earlier repairs', () => {
  const { db, early, final, hub, rows } = setup();
  early('a');
  early('b', 0, now, [b]);
  db.exec(`INSERT INTO meta(key,value) SELECT 'early:a',json_extract(markers,'$[0][1]') FROM meta WHERE key='last_update';
    INSERT INTO meta(key,value) VALUES ('early:b','{"state":"consumed","now":1800000000}')`);
  const before = hub.view();
  expect(() => final('b')).toThrow(
    'Conflicting early reservation: pause checks and follow docs/deploy.md',
  );
  expect(rows()).toHaveLength(4);
  expect(hub.view()).toEqual(before);
});

it('exports only on the explicit maintenance POST, not on restart or ordinary requests', async () => {
  const { db, final } = setup();
  final('closed', [], now, healthy);
  const env = { MONITOR_HUB: hubNamespace(createHub(db).hub) };
  const send = (method: string, path: string) =>
    downgrade.fetch(new Request(`https://internal${path}`, { method }), env);
  expect((await send('GET', '/prepare-downgrade')).status).toBe(404);
  expect((await send('POST', '/trigger')).status).toBe(404);
  const marker = db.prepare("SELECT key FROM meta WHERE key='early:closed'");
  expect(marker.get()).toBeUndefined();
  expect((await send('POST', '/prepare-downgrade')).status).toBe(204);
  expect(marker.get()).toEqual({ key: 'early:closed' });
});

it('matches reordered fields and rejects a different inline batch for the same token', () => {
  const { db, early, rows, final } = setup();
  const reply = early('copy');
  db.exec(`INSERT INTO meta(key,value) SELECT 'early:copy',json_object(
    'batches',json_extract(markers,'$[0][1].batches'),'run',1,'now',1800000000,'state','reserved')
    FROM meta WHERE key='last_update'`);
  expect(early('copy')).toBeNull();
  expect(rows()).toHaveLength(1);
  db.exec(`UPDATE meta SET markers=json_insert(markers,'$[#]',
    json_set(json_extract(markers,'$[0]'),'$[1].batches[0].alerts',json('[]')))
    WHERE key='last_update'`);
  expect(reply?.alerts).toHaveLength(1);
  expect(() => final('copy')).toThrow('Conflicting early reservation');
  expect(rows()).toHaveLength(2);
});

it('refuses export while a subscriber alarm still has mail to send', () => {
  const { hub, db, final } = setup();
  final('closed', [], now, healthy);
  db.exec(
    `INSERT INTO subscriber_outbox(kind,payload,created_at) VALUES ('confirm','{}',1800000000)`,
  );
  expect(() => hub.prepareReservationDowngrade()).toThrow('Pending subscriber mail');
  expect(db.prepare("SELECT key FROM meta WHERE key='early:closed'").get()).toBeUndefined();
});

it('returns a pending down callback before recovery and never hands back the stale alert', () => {
  const { hub, early, final } = setup();
  expect(early('late')?.alerts).toHaveLength(1);
  const next = final(undefined, [], now + 60, healthy);
  expect(next.updates.filter((u) => u.monitorId === 'a').map((u) => u.changeType)).toEqual([
    'down',
    'up',
  ]);
  expect(final('late')).toEqual({ alerts: [], updates: [] });
  expect(hub.view().monitors.a?.status).toBe('up');
  expect(() => hub.prepareReservationDowngrade()).toThrow('Unconfirmed alert delivery');
  const retry = final(undefined, [], now + 120, healthy).alerts;
  expect(retry).toMatchObject([
    { kind: 'recovered', run: 3, at: now + 60, incidentStartTime: now },
  ]);
  hub.confirmAlerts(retry.map((alert) => ({ ...alert, delivered: true })));
  hub.prepareReservationDowngrade();
});

it('does not give a held alert back after another run claims the same incident', () => {
  const { early, final } = setup();
  expect(early('late')?.alerts).toMatchObject([{ run: 1 }]);
  expect(final(undefined, [], now + 1200, [a]).alerts).toMatchObject([{ run: 2 }]);
  expect(final('late')).toEqual({ alerts: [], updates: [] });
});

it('skips unchanged outage reservations without postponing a reminder or changed error', () => {
  const { hub, rows } = setup();
  const target = { ...a, monitor: { ...a.monitor, reminderEveryChecks: 2 } };
  const begin = (time: number, record = target) =>
    hub.recordEarly('repeat', 0, time, [record], policy, false, {}, [target.monitor]);
  const first = hub.record(now, [target], policy);
  hub.confirmAlerts(first.alerts.map((alert) => ({ ...alert, delivered: true })));
  expect(begin(now + 60)).toBeNull();
  expect(rows()).toEqual([]);
  expect(hub.record(now + 60, [target], policy).alerts).toEqual([]);
  expect(begin(now + 120)?.alerts).toMatchObject([{ kind: 'reminder', run: 3 }]);
  hub.record(now + 120, [target], policy, false, {}, { token: 'repeat', released: [0] });
  const changed = { ...check('a', down('Timeout')), monitor: target.monitor };
  expect(
    hub.recordEarly('changed', 0, now + 180, [changed], policy, false, {}, [target.monitor])
      ?.alerts,
  ).toMatchObject([{ kind: 'error' }]);
});

it('defers a held error during recovery and sends it once if the failure returns', () => {
  const { hub, early, final } = setup();
  const record = (at: number, result: typeof a) => {
    const reply = final(undefined, [], at, [result]);
    hub.confirmAlerts(reply.alerts.map((alert) => ({ ...alert, delivered: true })));
    return reply.alerts;
  };
  record(now - 180, a);
  record(now - 120, healthy[0]!);
  expect(record(now - 60, a)).toMatchObject([{ kind: 'down' }]);
  const changed = check('a', down('Timeout'));
  expect(early('held', 0, now, [changed])?.alerts).toMatchObject([{ kind: 'error' }]);
  expect(record(now + 60, healthy[0]!)).toEqual([]);
  expect(final('held', [], now, [changed])).toEqual({ updates: [], alerts: [] });
  expect(record(now + 120, changed)).toMatchObject([{ kind: 'error', error: 'Timeout' }]);
  expect(record(now + 180, changed)).toEqual([]);
});
