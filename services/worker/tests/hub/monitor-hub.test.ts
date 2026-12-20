import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vite-plus/test';
import { handleHubRequest } from '../../src/hub/routes';
import type { CheckResult, HeartbeatMonitor, MonitorTarget } from '@flarewatch/shared';
import { createCronHeartbeat } from '@flarewatch/shared/testing/monitors';
import type { AlertPolicy } from '../../src/hub/alerts';
import type { CheckRecord } from '../../src/hub/monitor-hub';
import { check, down, up } from '../helpers/check-records';
import { createHub, hubNamespace } from '../helpers/hub';
import { RELEASE_STEP, rewindStatements } from '../helpers/schema-rewind';

const T0 = Date.parse('2025-01-15T12:00:00Z') / 1000;
const DAY = 24 * 60 * 60;
const POLICY: AlertPolicy = { gracePeriodSeconds: 0, skipIds: [], skipErrorChanges: false };

function monitor(id: string): MonitorTarget {
  return { id, name: id, method: 'GET', target: `https://${id}.example.com` };
}

describe('MonitorHub incidents', () => {
  it('opens an incident on the first failure and reports it as a down change', () => {
    const { hub } = createHub();

    const [update] = hub.record(T0, [check('api', down())]).updates;

    expect(update).toEqual({
      monitorId: 'api',
      changeType: 'down',
      isUp: false,
      incidentStartTime: T0,
      error: 'Unavailable',
    });
    expect(hub.view().monitors.api).toMatchObject({
      status: 'down',
      startedAt: T0,
      incidents: [{ start: [T0], error: ['Unavailable'] }],
    });
  });

  it('marks a monitor down when a successful check carries an expired certificate', () => {
    const { hub } = createHub();
    const ssl = { ...monitor('ssl'), sslCheckEnabled: true } as const;
    const result: CheckResult = {
      ok: true,
      latency: 5,
      ssl: { expiryDate: T0 - DAY, daysUntilExpiry: -1 },
    };

    const [update] = hub.record(T0, [
      { monitor: ssl, check: { location: 'PROXY', result } },
    ]).updates;

    expect(update).toMatchObject({
      changeType: 'down',
      isUp: false,
      error: 'Certificate has expired',
      incidentStartTime: T0,
    });
    expect(hub.view().monitors.ssl).toMatchObject({
      status: 'down',
      incidents: [{ start: [T0], error: ['Certificate has expired'] }],
    });
  });

  it('adds a segment only when the error changes, then closes on recovery', () => {
    const { hub } = createHub();
    hub.record(T0, [check('api', down('Timeout'))]);

    const [same] = hub.record(T0 + 60, [check('api', down('Timeout'))]).updates;
    const [changed] = hub.record(T0 + 120, [check('api', down('HTTP 502'))]).updates;
    const [recovered] = hub.record(T0 + 180, [check('api', up())]).updates;

    expect(same).toMatchObject({ changeType: 'none', incidentStartTime: T0 });
    expect(changed).toMatchObject({
      changeType: 'error',
      incidentStartTime: T0,
    });
    expect(recovered).toMatchObject({
      changeType: 'up',
      incidentStartTime: T0,
    });
    expect(hub.view().monitors.api).toMatchObject({
      status: 'up',
      incidents: [{ start: [T0, T0 + 120], end: T0 + 180, error: ['Timeout', 'HTTP 502'] }],
    });
  });

  it('adds no segment when only the confirmation note changes', () => {
    const { hub } = createHub();
    const confirmed = 'Timeout (confirmed elsewhere)';
    const unconfirmed = 'Timeout (no confirmation available)';
    hub.record(T0, [check('api', down(confirmed))]);

    const [flipped] = hub.record(T0 + 60, [check('api', down(unconfirmed))]).updates;
    const [back] = hub.record(T0 + 120, [check('api', down(confirmed))]).updates;
    const [changed] = hub.record(T0 + 180, [
      check('api', down('HTTP 502 (no confirmation available)')),
    ]).updates;

    expect(flipped).toMatchObject({ changeType: 'none' });
    expect(back).toMatchObject({ changeType: 'none' });
    expect(changed).toMatchObject({ changeType: 'error' });
    expect(hub.view().monitors.api).toMatchObject({
      incidents: [
        { start: [T0, T0 + 180], error: [confirmed, 'HTTP 502 (no confirmation available)'] },
      ],
    });
  });

  it('keeps the first and the latest segments of an incident whose error keeps changing', () => {
    const { hub } = createHub();
    for (let i = 0; i < 1000; i++) hub.record(T0 + i * 60, [check('api', down(`err-${i}`))]);

    const [incident] = hub.view().monitors.api?.incidents ?? [];
    expect(incident?.start).toHaveLength(100);
    expect(incident?.error).toHaveLength(100);
    expect(incident?.start[0]).toBe(T0);
    expect(incident?.error[0]).toBe('err-0');
    expect(incident?.start.slice(-1)).toEqual([T0 + 999 * 60]);
    expect(incident?.error.slice(-1)).toEqual(['err-999']);
    expect(incident?.error[1]).toBe('err-901');
  });

  it('keeps a flapping monitor in one incident until it stays up for 15 minutes', () => {
    const { hub, db } = createHub();
    for (let i = 0; i < 1440; i++) {
      hub.record(T0 + i * 60, [check('api', i % 2 === 0 ? down() : up())]);
    }
    expect(hub.view().monitors.api).toMatchObject({
      status: 'down',
      incidents: [{ start: [T0], error: ['Unavailable'] }],
    });

    const lastUp = T0 + 1439 * 60;
    const held = createHub(db).hub.record(lastUp + 14 * 60, [check('api', up())]).updates;
    const closed = createHub(db).hub.record(lastUp + 15 * 60, [check('api', up())]).updates;

    expect(held).toMatchObject([{ changeType: 'none', isUp: true }]);
    expect(closed).toMatchObject([{ changeType: 'up', incidentStartTime: T0 }]);
    expect(hub.view().monitors.api).toMatchObject({
      status: 'up',
      incidents: [{ start: [T0], error: ['Unavailable'], end: lastUp }],
    });
  });

  it('alerts a flapping monitor only once it stays down for the grace period', () => {
    const { hub } = createHub();
    const policy = { ...POLICY, gracePeriodSeconds: 150 };
    const run = (now: number, result: CheckResult) =>
      hub.record(now, [check('api', result)], policy).alerts.map(({ kind }) => kind);
    const flaps = [down(), up(), down(), up(), down(), up(), down()].map((result, i) =>
      run(T0 + i * 60, result),
    );

    expect(flaps.flat()).toEqual([]);
    expect(run(T0 + 420, down())).toEqual([]);
    expect(run(T0 + 480, down())).toEqual([]);
    expect(run(T0 + 540, down())).toEqual(['down']);
  });

  it('restarts a recovery hold when the monitor fails with a new error', () => {
    const { hub } = createHub();
    hub.record(T0, [check('api', down())]);
    hub.record(T0 + 60, [check('api', up())]);
    hub.record(T0 + 120, [check('api', down())]);
    hub.record(T0 + 180, [check('api', up())]);
    hub.record(T0 + 240, [check('api', down('Other'))]);
    hub.record(T0 + 300, [check('api', up())]);

    hub.record(T0 + 180 + 15 * 60, [check('api', up())]);
    expect(hub.view().monitors.api?.status).toBe('down');
    hub.record(T0 + 300 + 15 * 60, [check('api', up())]);
    expect(hub.view().monitors.api?.incidents).toEqual([
      { start: [T0, T0 + 240], error: ['Unavailable', 'Other'], end: T0 + 300 },
    ]);
  });

  it('opens a new incident when the monitor fails more than 15 minutes after recovering', () => {
    const { hub } = createHub();
    hub.record(T0, [check('api', down('Timeout'))]);
    hub.record(T0 + 60, [check('api', up())]);

    const [update] = hub.record(T0 + 60 + 15 * 60 + 1, [check('api', down('HTTP 502'))]).updates;

    expect(update).toMatchObject({ changeType: 'down', incidentStartTime: T0 + 60 + 15 * 60 + 1 });
    expect(hub.view().monitors.api?.incidents).toEqual([
      { start: [T0], error: ['Timeout'], end: T0 + 60 },
      { start: [T0 + 60 + 15 * 60 + 1], error: ['HTTP 502'] },
    ]);
  });

  it('adds a segment when a reopened incident fails with a new error', () => {
    const { hub } = createHub();
    hub.record(T0, [check('api', down('Timeout'))]);
    hub.record(T0 + 60, [check('api', up())]);

    const [update] = hub.record(T0 + 120, [check('api', down('HTTP 502'))]).updates;

    expect(update).toMatchObject({
      changeType: 'down',
      incidentStartTime: T0,
    });
    expect(hub.view().monitors.api?.incidents).toEqual([
      { start: [T0, T0 + 120], error: ['Timeout', 'HTTP 502'] },
    ]);
  });

  it('keeps a history too long for one storage row', () => {
    const { hub, db } = createHub();
    const gap = 17 * 60;
    const error = (i: number) => `err-${i} `.padEnd(500, 'x');
    for (let i = 0; i < 1002; i++) {
      hub.record(T0 + i * gap, [check('api', down(error(i)))]);
      hub.record(T0 + i * gap + 60, [check('api', up())]);
    }
    hub.record(T0 + 1002 * gap, [check('api', down(error(1002)))]);
    hub.record(T0 + 1002 * gap + 60, [check('api', down('Timeout'))]);

    const incidents = createHub(db).hub.view().monitors.api?.incidents ?? [];
    expect(incidents).toHaveLength(1001);
    expect(incidents[0]).toEqual({
      start: [T0 + 2 * gap],
      error: [error(2)],
      end: T0 + 2 * gap + 60,
    });
    expect(incidents[999]?.error).toEqual([error(1001)]);
    expect(incidents[1000]).toEqual({
      start: [T0 + 1002 * gap, T0 + 1002 * gap + 60],
      error: [error(1002), 'Timeout'],
    });
  }, 30_000);

  it('stores the first 500 characters of an error', () => {
    const { hub } = createHub();
    const long = 'x'.repeat(600);

    const [first] = hub.record(T0, [check('api', down(long))]).updates;
    const [same] = hub.record(T0 + 60, [check('api', down(`${long}y`))]).updates;

    expect(first?.error).toBe('x'.repeat(500));
    expect(same?.changeType).toBe('none');
    expect(hub.view().monitors.api?.incidents).toEqual([{ start: [T0], error: ['x'.repeat(500)] }]);
  });

  it('keeps an open incident and drops closed ones 90 days after they end', () => {
    const { hub } = createHub();
    hub.record(T0, [check('old', down()), check('open', down())]);
    hub.record(T0 + 60, [check('old', up()), check('open', down())]);

    hub.record(T0 + 60 + 90 * DAY + 1, [check('old', up()), check('open', down())]);

    const { monitors } = hub.view();
    expect(monitors.old?.incidents).toEqual([]);
    expect(monitors.open?.incidents).toHaveLength(1);
  });

  it('ends the outage of a monitor that left the config and forgets it with its incidents', () => {
    const { hub } = createHub();
    hub.record(T0, [check('api', down()), check('gone', down())]);
    hub.view();

    hub.record(T0 + 60, [check('api', down())]);
    expect(hub.view().monitors.gone).toMatchObject({
      status: 'up',
      incidents: [{ start: [T0], error: ['Unavailable'], end: T0 + 60 }],
    });

    hub.record(T0 + 60 + 90 * DAY + 1, [check('api', down())]);
    expect(hub.view().monitors.gone).toBeUndefined();
    expect(hub.view().monitors.api?.incidents).toEqual([{ start: [T0], error: ['Unavailable'] }]);
  });

  it('ignores a check run that started before the last one it recorded', () => {
    const { hub } = createHub();
    hub.record(T0, [check('api', down())]);
    hub.record(T0 + 120, [check('api', up(20))]);

    const late = hub.record(T0 + 60, [check('api', down('Late'))], POLICY);

    expect(late).toEqual({ updates: [], alerts: [] });
    expect(hub.view()).toMatchObject({
      lastUpdate: T0 + 120,
      monitors: {
        api: { status: 'up', incidents: [{ start: [T0], error: ['Unavailable'], end: T0 + 120 }] },
      },
    });
    expect(hub.latency('api', T0 + 120)).toEqual([
      { ping: 0, loc: 'HEL', time: T0 },
      { ping: 20, loc: 'HEL', time: T0 + 120 },
    ]);
  });

  it('shows each incident change in a view read before it', () => {
    const { hub } = createHub();
    const incidents = () => hub.view().monitors.api?.incidents;
    const segments = { start: [T0 + 60, T0 + 120], error: ['Timeout', 'HTTP 502'] };

    hub.record(T0, [check('api', up())]);
    expect(incidents()).toEqual([]);
    hub.record(T0 + 60, [check('api', down('Timeout'))]);
    expect(incidents()).toEqual([{ start: [T0 + 60], error: ['Timeout'] }]);
    hub.record(T0 + 120, [check('api', down('HTTP 502'))]);
    expect(incidents()).toEqual([segments]);
    hub.record(T0 + 180, [check('api', up())]);
    expect(incidents()).toEqual([{ ...segments, end: T0 + 180 }]);
    hub.record(T0 + 240, [check('api', down('HTTP 502'))]);
    expect(incidents()).toEqual([segments]);
    hub.record(T0 + 300, [check('api', up())]);
    expect(incidents()).toEqual([segments]);
    hub.record(T0 + 300 + 15 * 60, [check('api', up())]);
    expect(incidents()).toEqual([{ ...segments, end: T0 + 300 }]);
    hub.record(T0 + 300 + 90 * DAY + 1, [check('api', up())]);
    expect(incidents()).toEqual([]);
  });
});

describe('MonitorHub latency', () => {
  it('keeps one sample per check run for 12 hours', () => {
    const { hub } = createHub();
    hub.record(T0, [check('api', up(30))]);
    hub.record(T0 + 60, [check('api', up(40), 'AMS')]);
    hub.record(T0 + 12 * 60 * 60 + 30, [check('api', up(50))]);

    expect(hub.latency('api', T0 + 12 * 60 * 60 + 30)).toEqual([
      { ping: 40, loc: 'AMS', time: T0 + 60 },
      { ping: 50, loc: 'HEL', time: T0 + 12 * 60 * 60 + 30 },
    ]);
    expect(hub.view().monitors.api?.latest).toEqual({
      ping: 50,
      loc: 'HEL',
      time: T0 + 12 * 60 * 60 + 30,
    });
  });

  it('keeps the first 64 characters of a location', () => {
    const { hub } = createHub();
    hub.record(T0, [check('api', up(1), 'x'.repeat(100))]);

    expect(hub.latency('api', T0)).toEqual([{ ping: 1, loc: 'x'.repeat(64), time: T0 }]);
  });

  it('returns only the asked monitor and handles ids that look like JSON paths', () => {
    const { hub } = createHub();
    hub.record(T0, [check('a.b', up(1)), check('$[0]', up(2)), check('x"y', up(3))]);

    expect(hub.latency('a.b', T0)).toEqual([{ ping: 1, loc: 'HEL', time: T0 }]);
    expect(hub.latency('$[0]', T0)).toEqual([{ ping: 2, loc: 'HEL', time: T0 }]);
    expect(hub.latency('x"y', T0)).toEqual([{ ping: 3, loc: 'HEL', time: T0 }]);
  });

  it('shows no samples for a monitor without any whose id names an object property', () => {
    const { hub } = createHub();
    const job: HeartbeatMonitor = {
      id: 'constructor',
      name: 'Job',
      method: 'HEARTBEAT',
      periodSeconds: 3600,
      graceSeconds: 600,
    };
    hub.record(T0, [check('api', up(1)), { monitor: job }]);

    expect(hub.latency('constructor', T0)).toEqual([]);
    expect(hub.view().monitors.constructor).not.toHaveProperty('latest');
  });

  it('returns only the 12 hours before now once check runs have stopped', () => {
    const { hub } = createHub();
    hub.record(T0, [check('api', up(10))]);
    hub.record(T0 + 60, [check('api', up(20))]);

    expect(hub.latency('api', T0 + 12 * 60 * 60 + 30)).toEqual([
      { ping: 20, loc: 'HEL', time: T0 + 60 },
    ]);
  });
});

describe('MonitorHub heartbeat state', () => {
  const job: HeartbeatMonitor = {
    id: 'backup',
    name: 'Backup',
    method: 'HEARTBEAT',
    periodSeconds: 3600,
    graceSeconds: 600,
  };

  it('records one miss per skipped period while the job stays overdue', () => {
    const { hub } = createHub();
    hub.ping(job, 'success', T0 - 4200);
    const deadline = T0 - 4200 + 3600 + 600;

    hub.record(T0 + 60, [{ monitor: job }]);
    hub.record(T0 + 2 * 3600 + 60, [{ monitor: job }]);

    expect(hub.view().monitors.backup?.heartbeat?.misses).toEqual([
      deadline,
      deadline + 3600,
      deadline + 7200,
    ]);
  });

  it('shows a job that never pinged as pending, without a start time or incident', () => {
    const { hub } = createHub();

    const { updates } = hub.record(T0, [{ monitor: job }]);

    expect(updates).toEqual([]);
    expect(hub.view().monitors.backup).toEqual({
      status: 'pending',
      incidents: [],
      heartbeat: { status: 'pending' },
    });
  });

  it('updates the live signal at ping and closes the incident at the next check run', () => {
    const { hub } = createHub();
    hub.ping(job, 'fail', T0, 'disk full');
    hub.record(T0 + 1, [{ monitor: job }]);
    expect(hub.view().monitors.backup?.status).toBe('down');

    hub.ping(job, 'success', T0 + 30);
    expect(hub.view().monitors.backup).toMatchObject({
      status: 'down',
      heartbeat: {
        status: 'up',
        lastSuccess: T0 + 30,
        runs: [{ outcome: 'fail' }, { outcome: 'ok' }],
      },
    });

    const [update] = hub.record(T0 + 60, [{ monitor: job }]).updates;
    expect(update).toMatchObject({ changeType: 'up', incidentStartTime: T0 + 1 });
    expect(hub.view().monitors.backup?.status).toBe('up');
    expect(hub.view().monitors.backup?.heartbeat).not.toHaveProperty('message');
  });

  it('counts each cron occurrence once when grace changes during an outage', () => {
    const { hub, db } = createHub();
    const hourly = createCronHeartbeat({ cron: '0 * * * *', graceSeconds: 60 });
    hub.ping(hourly, 'success', T0 - 3600);
    hub.record(T0 + 61, [{ monitor: hourly }]);
    expect(hub.view().monitors.backup?.heartbeat?.misses).toEqual([T0 + 60]);

    const reopened = createHub(db).hub;
    const longer = { ...hourly, graceSeconds: 5400 };
    reopened.record(T0 + 5401, [{ monitor: longer }]);
    expect(reopened.view().monitors.backup?.heartbeat?.misses).toEqual([T0 + 60]);
    reopened.record(T0 + 9001, [{ monitor: longer }]);
    expect(reopened.view().monitors.backup?.heartbeat?.misses).toEqual([T0 + 60, T0 + 9000]);

    reopened.record(T0 + 9061, [{ monitor: hourly }]);
    expect(reopened.view().monitors.backup?.heartbeat?.misses).toEqual([
      T0 + 60,
      T0 + 7260,
      T0 + 9000,
    ]);
  });

  it('judges a cron completion against the extended start deadline and updates the live signal', () => {
    const { hub } = createHub();
    const daily = createCronHeartbeat({ cron: '0 12 * * *' });
    hub.ping(daily, 'success', T0 - DAY);
    hub.ping(daily, 'start', T0 + 1800);
    expect(hub.view().monitors.backup?.heartbeat).toMatchObject({
      status: 'running',
      deadline: T0 + 5400,
    });
    hub.ping(daily, 'success', T0 + 4500);
    const live = hub.view().monitors.backup?.heartbeat;
    expect(live).toMatchObject({ status: 'up', deadline: T0 + DAY + 3600 });
    expect(live?.runs?.[1]).toEqual({ at: T0 + 4500, startedAt: T0 + 1800, outcome: 'ok' });
  });

  it('moves a period job deadline to the next one when a success arrives, before any check run', () => {
    const { hub } = createHub();
    hub.ping(job, 'success', T0 - 4200);
    hub.record(T0 + 60, [{ monitor: job }]);
    expect(hub.view().monitors.backup?.heartbeat).toMatchObject({ status: 'down', deadline: T0 });

    hub.ping(job, 'success', T0 + 100);

    expect(hub.view().monitors.backup?.heartbeat).toMatchObject({
      status: 'up',
      deadline: T0 + 100 + 3600 + 600,
    });
  });

  it('moves a cron job deadline to the next due time plus grace when a success arrives', () => {
    const { hub } = createHub();
    const cronJob = createCronHeartbeat();
    const at = (iso: string) => Date.parse(iso) / 1000;
    hub.ping(cronJob, 'success', at('2026-12-02T10:05:00Z'));
    hub.record(at('2026-12-09T11:00:01Z'), [{ monitor: cronJob }]);
    expect(hub.view().monitors.backup?.heartbeat).toMatchObject({
      status: 'down',
      deadline: at('2026-12-09T11:00:00Z'),
    });

    hub.ping(cronJob, 'success', at('2026-12-09T11:30:00Z'));

    expect(hub.view().monitors.backup?.heartbeat).toMatchObject({
      status: 'up',
      deadline: at('2026-12-16T11:00:00Z'),
    });
  });

  it('keeps the stored deadline for a start or failure ping', () => {
    const { hub } = createHub();
    hub.ping(job, 'success', T0 - 4200);
    hub.record(T0 + 60, [{ monitor: job }]);

    hub.ping(job, 'start', T0 + 70);
    hub.ping(job, 'fail', T0 + 80);

    expect(hub.view().monitors.backup?.heartbeat).toMatchObject({ deadline: T0 });
  });

  it('forgets the job once its id becomes a checked monitor', () => {
    const { hub } = createHub();
    hub.ping(job, 'fail', T0, 'disk full');
    hub.record(T0 + 1, [{ monitor: job }]);

    hub.record(T0 + 60, [check('backup', up())]);

    expect(hub.view().monitors.backup).toMatchObject({ status: 'up' });
    expect(hub.view().monitors.backup).not.toHaveProperty('heartbeat');
  });
});

describe('MonitorHub storage', () => {
  it('keeps its data when a second instance opens the same storage', () => {
    const { hub, db } = createHub();
    hub.record(T0, [check('api', down())]);

    const { hub: reopened } = createHub(db);

    expect(reopened.view().monitors.api?.status).toBe('down');
    expect(reopened.view().lastUpdate).toBe(T0);
  });

  it('keeps a chart’s 12 hours of samples after hibernation', () => {
    const { hub, db } = createHub();
    for (let i = 0; i <= 12 * 60; i++) hub.record(T0 + i * 60, [check('api', up(i))]);

    expect(createHub(db).hub.latency('api', T0 + 12 * 60 * 60)).toHaveLength(12 * 60 + 1);
  });

  it('reports nothing before the first check run', () => {
    const { hub } = createHub();
    expect(hub.view()).toEqual({
      lastUpdate: 0,
      monitors: {},
      maintenances: [],
      announcements: [],
    });
  });
});

describe('MonitorHub maintenance windows', () => {
  const window = (id: string, start: number, end?: number, monitors?: string[]) => ({
    id,
    body: id,
    start: new Date(start * 1000).toISOString(),
    ...(end !== undefined && { end: new Date(end * 1000).toISOString() }),
    ...(monitors && { monitors }),
    createdAt: 0,
    updatedAt: 0,
  });

  function maintenanceRequests() {
    const { db, hub } = createHub();
    let target = hub;
    return {
      restart: () => {
        target = createHub(db).hub;
      },
      send: (method: string, version?: number, record?: ReturnType<typeof window>) =>
        handleHubRequest(
          new Request(`https://internal/maintenances${method === 'GET' ? '' : '/w'}`, {
            method,
            headers:
              version === undefined ? {} : { 'X-FlareWatch-Maintenance-Version': String(version) },
            body: record ? JSON.stringify(record) : null,
          }),
          { MONITOR_HUB: hubNamespace(target) },
        ),
    };
  }

  it.each(['edit', 'delete'] as const)(
    'rejects a late save after another operator can %s',
    async (other) => {
      const { send, restart } = maintenanceRequests();
      const original = window('w', T0, T0 + 60);
      expect((await send('PUT', undefined, original))?.status).toBe(204);
      expect(await (await send('GET'))?.json()).toEqual([original]);
      const newer = { ...original, body: 'Newer edit' };
      expect(
        (other === 'edit'
          ? await send('PUT', original.updatedAt, newer)
          : await send('DELETE', original.updatedAt)
        )?.status,
      ).toBe(204);
      restart();

      const stale = await send('PUT', original.updatedAt, { ...original, body: 'Late edit' });
      expect(await (await send('GET'))?.json()).toEqual(
        other === 'edit' ? [{ ...newer, updatedAt: 1 }] : [],
      );
      expect(stale?.status).toBe(other === 'edit' ? 409 : 404);
    },
  );

  it('rejects a stale delete after a same-clock edit and accepts a fresh retry', async () => {
    const { send } = maintenanceRequests();
    const original = window('w', T0);
    expect((await send('PUT', undefined, original))?.status).toBe(204);
    expect((await send('PUT', 0, { ...original, body: 'Edited' }))?.status).toBe(204);
    const stale = await send('DELETE', 0);
    expect(await (await send('GET'))?.json()).toEqual([
      { ...original, body: 'Edited', updatedAt: 1 },
    ]);
    expect(stale?.status).toBe(409);
    expect((await send('DELETE', 1))?.status).toBe(204);
    expect((await send('DELETE', 1))?.status).toBe(404);
  });

  it('does not let a create overwrite an existing id or an edit create a missing id', async () => {
    const { send } = maintenanceRequests();
    const original = window('w', T0);
    const missing = await send('PUT', 0, original);
    expect(await (await send('GET'))?.json()).toEqual([]);
    expect(missing?.status).toBe(404);
    expect((await send('PUT', undefined, original))?.status).toBe(204);
    expect((await send('PUT', undefined, { ...original, body: 'Duplicate' }))?.status).toBe(409);
    expect(await (await send('GET'))?.json()).toEqual([original]);
  });

  it('keeps windows by id, oldest start first, and deletes them', () => {
    const { hub } = createHub();
    hub.putMaintenance(window('a-late', T0 + 600));
    hub.putMaintenance(window('b-early', T0));
    expect(hub.editMaintenance({ ...window('b-early', T0), body: 'edited' }, 0)).toBe(204);

    expect(hub.view().maintenances.map(({ id, body }) => [id, body])).toEqual([
      ['b-early', 'edited'],
      ['a-late', 'a-late'],
    ]);
    expect(hub.deleteMaintenance('a-late')).toBe(204);
    expect(hub.deleteMaintenance('a-late')).toBe(404);
    expect(hub.view().maintenances.map(({ id }) => id)).toEqual(['b-early']);
  });

  it('refuses a new window past 100 and still updates an existing one', () => {
    const { hub } = createHub();
    for (let index = 1; index <= 100; index++) {
      expect(hub.putMaintenance(window(`w${index}`, T0))).toBe(204);
    }

    expect(hub.putMaintenance(window('w101', T0))).toBe(400);
    expect(hub.editMaintenance({ ...window('w50', T0), body: 'edited' }, 0)).toBe(204);

    const stored = hub.view().maintenances;
    expect(stored).toHaveLength(100);
    expect(stored.find(({ id }) => id === 'w50')?.body).toBe('edited');
    expect(stored.some(({ id }) => id === 'w101')).toBe(false);
  });

  it('deletes a window 90 days after it ends and keeps one without an end', () => {
    const { hub } = createHub();
    hub.putMaintenance(window('expired', T0 - 100 * DAY, T0 - 90 * DAY - 1));
    hub.putMaintenance({
      ...window('expired-ms', T0 - 100 * DAY),
      end: (T0 - 90 * DAY - 1) * 1000,
    });
    hub.putMaintenance(window('recent', T0 - 100 * DAY, T0 - 89 * DAY));
    hub.putMaintenance(window('open', T0 - 200 * DAY));

    hub.record(T0, [check('api', up())]);

    expect(hub.view().maintenances.map(({ id }) => id)).toEqual(['open', 'recent']);
  });

  it('deletes a repeating window 90 days after its until and never one without', () => {
    const { hub } = createHub();
    const daily = (id: string, start: number, until?: number) => ({
      ...window(id, start, start + 3600),
      repeat: {
        every: 'day' as const,
        ...(until !== undefined && { until: new Date(until * 1000).toISOString() }),
      },
    });
    hub.putMaintenance(daily('ended', T0 - 180 * DAY, T0 - 91 * DAY));
    hub.putMaintenance(daily('recent', T0 - 150 * DAY, T0 - 90 * DAY));
    hub.putMaintenance(daily('forever', T0 - 200 * DAY));

    hub.record(T0, [check('api', up())]);

    expect(hub.view().maintenances.map(({ id }) => id)).toEqual(['forever', 'recent']);
  });

  it('neither throws on nor uses a stored row with a zone that is not normalized', () => {
    const { hub } = createHub();
    const nightly = (id: string, timeZone: string) => ({
      ...window(id, T0 - 10 * DAY - 60, T0 - 10 * DAY + 60, ['db']),
      repeat: { every: 'day' as const, timeZone },
    });
    hub.putMaintenance(nightly('padded', ' Europe/Berlin '));
    hub.putMaintenance(nightly('unknown', 'Mars/Olympus'));

    const run = hub.record(T0, [check('db', down())], POLICY);

    expect(run.alerts.map(({ monitorId }) => monitorId)).toEqual(['db']);
    expect(hub.view().maintenances).toEqual([]);
  });

  it("holds back alerts during a repeating window's run, not between runs", () => {
    const { hub } = createHub();
    hub.putMaintenance({
      ...window('nightly', T0 - 10 * DAY - 60, T0 - 10 * DAY + 60, ['db']),
      repeat: { every: 'day' },
    });

    const inside = hub.record(T0, [check('db', down())], POLICY);
    const afterRun = hub.record(T0 + 60, [check('db', down('Other'))], POLICY);

    expect(inside.alerts).toEqual([]);
    expect(afterRun.alerts.map(({ monitorId }) => monitorId)).toEqual(['db']);
  });

  it('holds back alerts inside a window that covers the monitor, up to its end', () => {
    const { hub } = createHub();
    hub.putMaintenance(window('db-only', T0 - 60, T0 + 60, ['db']));
    hub.putMaintenance(window('everything', T0 + 120, T0 + 180));

    const inside = hub.record(T0, [check('db', down()), check('api', down())], POLICY);
    const atEnd = hub.record(T0 + 60, [check('db', down('Other'))], POLICY);
    const everything = hub.record(T0 + 120, [check('web', down())], POLICY);

    expect(inside.alerts.map(({ monitorId }) => monitorId)).toEqual(['api']);
    expect(atEnd.alerts.map(({ monitorId }) => monitorId)).toEqual(['db']);
    expect(everything.alerts).toEqual([]);
  });
});

describe('MonitorHub after an upgrade from a release without alert tracking', () => {
  it('never alerts for an incident that was already open, and alerts for the next one', () => {
    // The schema as releases before alert tracking left it, with one open incident.
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE _migrations (id INTEGER PRIMARY KEY);
      INSERT INTO _migrations (id) VALUES (1), (2);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE monitors (id TEXT PRIMARY KEY, started_at INTEGER, heartbeat TEXT) WITHOUT ROWID;
      CREATE TABLE incidents (
        id INTEGER PRIMARY KEY, monitor_id TEXT NOT NULL, starts TEXT NOT NULL,
        errors TEXT NOT NULL, end_at INTEGER
      );
      CREATE TABLE samples (at INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE maintenances (id TEXT PRIMARY KEY, data TEXT NOT NULL) WITHOUT ROWID;
      INSERT INTO monitors (id, started_at) VALUES ('api', ${T0 - 3600});
      INSERT INTO incidents (monitor_id, starts, errors) VALUES ('api', '[${T0 - 600}]', '["Timeout"]');
    `);
    const { hub } = createHub(db);

    expect(hub.record(T0, [check('api', down('HTTP 502'))], POLICY).alerts).toEqual([]);
    expect(hub.record(T0 + 60, [check('api', up())], POLICY).alerts).toEqual([]);
    expect(hub.record(T0 + 120, [check('api', down())], POLICY).alerts).toMatchObject([
      { monitorId: 'api', kind: 'down' },
    ]);
  });
});

describe('MonitorHub after an upgrade from 3.2', () => {
  it('reminds about an outage alerted before the upgrade once 30 runs have passed since it', () => {
    const db = new DatabaseSync(':memory:');
    const before = createHub(db).hub;
    const { alerts } = before.record(T0, [check('api', down())], POLICY);
    before.confirmAlerts(
      alerts.map(({ monitorId, incident, kind, reopenedAt, run }) => ({
        monitorId,
        incident,
        kind,
        reopenedAt,
        run,
        delivered: true,
      })),
    );
    rewindTo(db, RELEASE_STEP['3.2.0']);
    const { hub } = createHub(db);
    const api: CheckRecord = {
      monitor: { ...monitor('api'), reminderEveryChecks: 30 },
      check: { location: 'HEL', result: down() },
    };

    const kinds = Array.from({ length: 30 }, (_, i) =>
      hub.record(T0 + (i + 1) * 60, [api], POLICY).alerts.map(({ kind }) => kind),
    );

    expect(kinds.flat()).toEqual(['reminder']);
    expect(kinds[29]).toEqual(['reminder']);
  });
});

function rewindTo(db: DatabaseSync, target: number): void {
  const [row] = db.prepare('SELECT MAX(id) AS applied FROM _migrations').all();
  for (const statement of rewindStatements(Number(row?.applied), target)) db.exec(statement);
}

function addIncident(
  db: DatabaseSync,
  monitorId: string,
  starts: number[],
  errors: string[],
  end?: number,
) {
  db.prepare('INSERT INTO incidents (monitor_id, starts, errors, end_at) VALUES (?, ?, ?, ?)').run(
    monitorId,
    JSON.stringify(starts),
    JSON.stringify(errors),
    end ?? null,
  );
}

describe('MonitorHub after an upgrade from 2.x', () => {
  it('drops the 1.x import bookkeeping and keeps the rest', () => {
    const db = new DatabaseSync(':memory:');
    const { hub } = createHub(db);
    hub.record(T0, [check('api', up())]);
    // Rewind to the schema 2.x left behind, with its import rows.
    rewindTo(db, RELEASE_STEP['3.1.0']);
    db.exec(`
      DELETE FROM _migrations WHERE id >= 4;
      DROP INDEX incidents_end_at;
      DROP INDEX incidents_monitor_end;
      ALTER TABLE incidents DROP COLUMN reopened_at;
      ALTER TABLE incidents DROP COLUMN error_alerts;
      INSERT INTO meta (key, value) VALUES ('v1_import', '1'), ('v1_import_marked', '1');
    `);

    const upgraded = createHub(db).hub;

    expect(upgraded.view()).toMatchObject({
      lastUpdate: T0,
      monitors: { api: { status: 'up', startedAt: T0, incidents: [] } },
    });
    upgraded.record(T0 + 60, [check('api', down())]);
    expect(upgraded.view().monitors.api?.incidents).toEqual([
      { start: [T0 + 60], error: ['Unavailable'] },
    ]);
  });
});

describe('MonitorHub after an upgrade from 3.1', () => {
  it('keeps a monitor’s newest 1,000 closed incidents and cuts long errors', () => {
    const db = new DatabaseSync(':memory:');
    createHub(db).hub.record(T0, [check('api', up())]);
    rewindTo(db, RELEASE_STEP['3.1.0']);
    for (let i = 1; i <= 1005; i++)
      addIncident(db, 'api', [T0 + i * 100], ['Timeout'], T0 + i * 100 + 50);
    addIncident(db, 'api', [T0 + 200_000], ['x'.repeat(600)]);

    const incidents = createHub(db).hub.view().monitors.api?.incidents ?? [];

    expect(incidents).toHaveLength(1001);
    expect(incidents[0]?.start).toEqual([T0 + 600]);
    expect(incidents[999]?.end).toBe(T0 + 100_550);
    expect(incidents[1000]).toEqual({ start: [T0 + 200_000], error: ['x'.repeat(500)] });
  });

  it('keeps about a megabyte of a monitor’s history, dropping the oldest', () => {
    const db = new DatabaseSync(':memory:');
    createHub(db).hub.record(T0, [check('api', up())]);
    rewindTo(db, RELEASE_STEP['3.1.0']);
    // 25 outages whose 500-character error changed 100 times each.
    for (let i = 0; i < 25; i++) {
      const starts = Array.from({ length: 100 }, (_, j) => T0 + i * 7200 + j * 60);
      const errors = Array.from({ length: 100 }, (_, j) => `${i}-${j} `.padEnd(500, 'x'));
      addIncident(db, 'api', starts, errors, T0 + i * 7200 + 6000);
    }

    const incidents = createHub(db).hub.view().monitors.api?.incidents ?? [];

    expect(JSON.stringify(incidents).length).toBeLessThanOrEqual(1_000_000);
    expect(incidents.length).toBeGreaterThan(10);
    expect(incidents[incidents.length - 1]?.end).toBe(T0 + 24 * 7200 + 6000);
  });
});

describe('a deferred error change', () => {
  function hubRuns() {
    const { hub } = createHub();
    const run = (now: number, error?: string) =>
      hub.record(
        now,
        [
          {
            monitor: monitor('api'),
            check: {
              location: 'HEL',
              result: error === undefined ? { ok: true, latency: 1 } : { ok: false, error },
            },
          },
        ],
        POLICY,
      ).alerts;
    const confirm = (alerts: ReturnType<typeof run>, outcome: { deferred?: boolean }) =>
      hub.confirmAlerts(
        alerts.map((alert) => ({ ...alert, delivered: !outcome.deferred, ...outcome })),
      );
    const kinds = (alerts: ReturnType<typeof run>) =>
      alerts.map(({ kind, error }) => [kind, error]);
    return { run, confirm, kinds };
  }

  it('goes out on a later run, even when the error stays the same', () => {
    const { run, confirm, kinds } = hubRuns();
    confirm(run(1000, 'Timeout'), {});
    const changed = run(1060, 'HTTP 500');
    expect(kinds(changed)).toEqual([['error', 'HTTP 500']]);
    confirm(changed, { deferred: true });

    const retried = run(1120, 'HTTP 500');
    expect(kinds(retried)).toEqual([['error', 'HTTP 500']]);
    confirm(retried, {});
    expect(run(1180, 'HTTP 500')).toEqual([]);
  });

  it('stays quiet while a reopened outage waits out its recovery', () => {
    const { run, confirm, kinds } = hubRuns();
    confirm(run(1000, 'Timeout'), {});
    confirm(run(1060), {});
    const reopened = run(1120, 'Timeout');
    expect(kinds(reopened)).toEqual([['down', 'Timeout']]);
    confirm(reopened, {});
    const changed = run(1180, 'HTTP 500');
    expect(kinds(changed)).toEqual([['error', 'HTTP 500']]);
    confirm(changed, { deferred: true });

    expect(run(1240)).toEqual([]);
  });

  it('goes out when its outage relapsed in the recovery hold before the deferral came back', () => {
    const { run, confirm, kinds } = hubRuns();
    confirm(run(1000, 'Timeout'), {});
    confirm(run(1060), {});
    confirm(run(1120, 'Timeout'), {});
    const changed = run(1180, 'HTTP 500');
    expect(kinds(changed)).toEqual([['error', 'HTTP 500']]);
    confirm(run(1240), {});
    expect(run(1300, 'HTTP 500')).toEqual([]);
    confirm(changed, { deferred: true });

    expect(kinds(run(1360, 'HTTP 500'))).toEqual([['error', 'HTTP 500']]);
  });

  it('is not owed again when an overlapping run sent a newer one', () => {
    const { run, confirm, kinds } = hubRuns();
    confirm(run(1000, 'Timeout'), {});
    const older = run(1060, 'HTTP 500');
    const newer = run(1120, 'HTTP 503');
    expect(kinds(newer)).toEqual([['error', 'HTTP 503']]);
    confirm(newer, {});
    confirm(older, { deferred: true });

    expect(run(1180, 'HTTP 503')).toEqual([]);
  });
});
