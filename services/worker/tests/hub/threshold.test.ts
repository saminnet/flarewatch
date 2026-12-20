import { expect, it } from 'vite-plus/test';
import type { CheckResult } from '@flarewatch/shared';
import { createHub } from '../helpers/hub';
import { check, down } from '../helpers/check-records';
import { createHeartbeat } from '@flarewatch/shared/testing/monitors';

it.each(['removal', 'heartbeat'] as const)('starts a new failure streak after %s', (change) => {
  const { hub, db } = createHub();
  const failure = check('api', down());
  failure.monitor.downAfterChecks = 2;
  hub.record(1000, [failure]);
  if (change === 'removal') {
    hub.record(1060, [failure]);
    hub.record(1120, []);
  } else {
    const monitor = createHeartbeat({ id: 'api' });
    hub.ping(monitor, 'success', 1100);
    hub.record(1120, [{ monitor }]);
  }
  const restored = createHub(db).hub;
  expect(restored.record(2200, [failure]).updates).toEqual([]);
  expect(restored.record(2260, [failure]).updates).toMatchObject([
    { changeType: 'down', incidentStartTime: 2200 },
  ]);
  const history = restored.view().monitors.api!.incidents;
  expect(history[history.length - 1]?.start).toEqual([2200]);
  if (change === 'removal') expect(history[0]?.end).toBe(1120);
});

it('counts actual failures, resets on success and starts the incident at the first failure', () => {
  const { hub } = createHub();
  const monitor = {
    id: 'api',
    name: 'API',
    method: 'GET' as const,
    target: 'https://example.com',
    downAfterChecks: 3,
  };
  const record = (now: number, result?: CheckResult) =>
    hub.record(now, [{ monitor, ...(result && { check: { location: 'HEL', result } }) }]);
  const down: CheckResult = { ok: false, error: 'down' };
  record(1000, down);
  expect(hub.view().monitors.api?.status).toBe('up');
  record(1060);
  record(1120, down);
  expect(hub.view().monitors.api?.incidents).toEqual([]);
  record(1180, { ok: true, latency: 1 });
  record(1240, down);
  record(1300, down);
  const { updates } = record(1360, down);
  expect(updates[0]).toMatchObject({ isUp: false, incidentStartTime: 1240 });
  expect(hub.view().monitors.api?.incidents).toEqual([{ start: [1240], error: ['down'] }]);
  record(1420, { ok: true, latency: 1 });
  expect(hub.view().monitors.api?.incidents[0]?.end).toBe(1420);
});
