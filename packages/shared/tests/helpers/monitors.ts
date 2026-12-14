import type { HeartbeatMonitor, MonitorTarget } from '../../src/types';

type PeriodHeartbeatMonitor = Extract<HeartbeatMonitor, { periodSeconds: number }>;
type CronHeartbeatMonitor = Extract<HeartbeatMonitor, { cron: string }>;

export function createMonitor(overrides: Partial<MonitorTarget> = {}): MonitorTarget {
  return {
    id: 'test-monitor',
    name: 'Test Monitor',
    method: 'GET',
    target: 'https://example.com',
    ...overrides,
  };
}

export function createHeartbeat(
  overrides: Partial<PeriodHeartbeatMonitor> = {},
): PeriodHeartbeatMonitor {
  return {
    id: 'backup',
    name: 'Nightly backup',
    method: 'HEARTBEAT',
    periodSeconds: 3600,
    graceSeconds: 60,
    ...overrides,
  };
}

export function createCronHeartbeat(
  overrides: Partial<CronHeartbeatMonitor> = {},
): CronHeartbeatMonitor {
  return {
    id: 'backup',
    name: 'Weekly backup',
    method: 'HEARTBEAT',
    cron: '0 10 * * 3',
    graceSeconds: 3600,
    ...overrides,
  };
}
