import type { HeartbeatMonitor, MonitorTarget, WorkerConfig } from '@flarewatch/shared';
import { workerConfig as demoConfig } from '@flarewatch/config/demo/worker';

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const privateMonitor: MonitorTarget = {
  id: 'demo_private_internal',
  name: 'Internal Billing API',
  method: 'GET',
  // The fake OIDC server answers 404.
  target: 'http://127.0.0.1:3102/health',
  link: false,
  private: true,
};

const heartbeat = (
  id: string,
  name: string,
  periodSeconds: number,
  graceSeconds: number,
  options: { private?: boolean } = {},
): HeartbeatMonitor => ({ id, name, method: 'HEARTBEAT', periodSeconds, graceSeconds, ...options });

const heartbeatMonitors: HeartbeatMonitor[] = [
  heartbeat('demo_nightly_backup', 'Nightly Backup', DAY, 30 * MINUTE),
  heartbeat('demo_hourly_report', 'Hourly Report', HOUR, 5 * MINUTE),
  {
    id: 'demo_weekly_prune',
    name: 'Weekly Prune',
    method: 'HEARTBEAT',
    cron: '0 3 * * 0',
    timezone: 'America/New_York',
    graceSeconds: HOUR,
  },
  heartbeat('demo_index_rebuild', 'Index Rebuild', HOUR, 10 * MINUTE),
  heartbeat('demo_log_shipper', 'Log Shipper', HOUR, 5 * MINUTE),
  heartbeat('demo_nightly_compactor', 'Nightly Compactor', DAY, 30 * MINUTE),
  heartbeat('demo_private_backup', 'Internal Vault Backup', DAY, 30 * MINUTE, { private: true }),
];

export const workerConfig: WorkerConfig = {
  ...demoConfig,
  monitors: [...demoConfig.monitors, privateMonitor, ...heartbeatMonitors],
};
