import { expect, it } from 'vite-plus/test';
import type { AlertPolicy } from '../../src/hub/alerts';
import { createHub } from '../helpers/hub';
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
  const rows = () => db.prepare("SELECT key FROM meta WHERE key LIKE 'early:%' ORDER BY key").all();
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
  final('second', [], now, newer);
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
  final(undefined, [], now + 1, [a, b]);
  final(undefined, [], now + 2, healthy);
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
