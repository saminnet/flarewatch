import {
  isPublicMonitor,
  type EmailAlert,
  type PageConfig,
  type CheckContext,
  createLogger,
  type CheckResultWithLocation,
  type MonitorTarget,
  parseSecretAlertEmails,
  parseSecretWebhooks,
  type Webhook,
  type WorkerConfig,
} from '@flarewatch/shared';
import { pageConfig } from '@flarewatch/config';
import { workerConfig } from '@flarewatch/config/worker';

import { CHECK_NOW_PREFIX, handleCheckNow } from './check-now';
import { getHub, type Env } from './env';
import { handleHubRequest } from './hub/routes';
import { handleSubscriberRequest } from './subscriber-routes';
import { handlePing, handlePingUrl } from './ping';
import { getEdgeLocation } from './utils/location';
import {
  affordableChecks,
  checkInterval,
  checkMonitor,
  plannedAlertChannels,
  runBudget,
} from './checkers';
import { DEFAULT_EMAIL_MARGIN_MS, sendAlertEmail } from './notifications/email';
import {
  createNotifier,
  formatNotificationMessage,
  type NotificationContext,
  routes,
  DEFAULT_WEBHOOK_TIMEOUT_MS,
} from './notifications/webhook';
import type { Alert, AlertOutcome, AlertPolicy } from './hub/alerts';
import type { CheckRecord } from './hub/monitor-hub';

function checkDue(monitor: MonitorTarget, minute: number): boolean {
  let hash = 0;
  for (const char of monitor.id) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  const interval = checkInterval(monitor);
  return minute % interval === hash % interval;
}

// Durable Object classes must be exports of the Worker's main module.
export { MonitorHub } from './hub/monitor-hub';

const log = createLogger('Worker');
/**
 * Cloudflare ends waitUntil work 30 seconds after the response, so the first run ends its
 * checks early and starts only the alerts that finish in time. Later runs send the rest.
 */
const TRIGGER_WINDOW_MS = 20_000;
const TRIGGER_DELIVERY_MS = 27_000;

// Leave headroom under https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections.
const OPERATOR_CONCURRENCY = 4;

function webhookDestination(webhook: Webhook): string {
  const url = URL.parse(webhook.url);
  if (!url) return webhook.url;
  // Query parameters and Zulip credentials can change without changing the receiver.
  const path = webhook.template === 'matrix' ? url.pathname.replace(/\/$/, '') : url.pathname;
  return `${url.origin}${path}`;
}

async function safeCallback<T extends unknown[]>(
  callback: ((...args: T) => Promise<void>) | undefined,
  label: string,
  ...args: T
): Promise<void> {
  if (!callback) return;
  try {
    await callback(...args);
  } catch (error) {
    log.error(`${label} error`, { error: String(error) });
  }
}

function configuredList<T>(value: T | T[] | undefined): T[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

/** The config's webhooks plus FLAREWATCH_WEBHOOKS, which keeps webhook URLs out of a public fork. */
function alertWebhooks(config: WorkerConfig, secret: string | undefined): Webhook[] {
  const listed = configuredList(config.notification?.webhook);
  if (!secret) return listed;
  const { webhooks, issues } = parseSecretWebhooks(
    secret,
    config.monitors.map(({ id }) => id),
  );
  for (const issue of issues) log.error('Skipping part of FLAREWATCH_WEBHOOKS', { issue });
  return [...listed, ...webhooks];
}

/** The config's email channels plus FLAREWATCH_ALERT_EMAILS, keeping addresses out of a public fork. */
function alertEmails(config: WorkerConfig, secret: string | undefined): EmailAlert[] {
  const listed = configuredList(config.notification?.email);
  if (!secret) return listed;
  const { emails, issues } = parseSecretAlertEmails(
    secret,
    config.monitors.map(({ id }) => id),
  );
  for (const issue of issues) log.error('Skipping part of FLAREWATCH_ALERT_EMAILS', { issue });
  return [...listed, ...emails];
}

export interface WorkerDeps {
  readonly checkMonitor: (
    target: MonitorTarget,
    ctx: CheckContext,
  ) => Promise<CheckResultWithLocation>;
  readonly createNotifier: typeof createNotifier;
  readonly getEdgeLocation: () => Promise<string>;
  readonly staticConfig: WorkerConfig;
  readonly pageConfig?: PageConfig;
}

const defaultWorkerDeps: WorkerDeps = {
  checkMonitor,
  createNotifier,
  getEdgeLocation,
  staticConfig: workerConfig,
  pageConfig,
};

export async function runChecks(
  env: Env,
  deps: WorkerDeps = defaultWorkerDeps,
  scheduledAt?: number,
  spentSubrequests = 0,
  triggered = false,
): Promise<void> {
  const startedAt = Date.now();
  const runStart = performance.now();
  const location = await deps.getEdgeLocation();
  log.info('Starting checks', { location });

  const config = deps.staticConfig;
  const hub = getHub(env);

  const currentTime = Math.floor(startedAt / 1000);
  const webhooks = alertWebhooks(config, env.FLAREWATCH_WEBHOOKS);
  const emails = alertEmails(config, env.FLAREWATCH_ALERT_EMAILS);
  const channels = webhooks.length + emails.length;
  const notifier = deps.createNotifier(webhooks);
  const hasOperatorChannel = Boolean(notifier) || emails.length > 0;
  const minute = Math.floor((scheduledAt ?? startedAt) / 60000);
  const due = config.monitors.filter(
    (monitor) => monitor.method !== 'HEARTBEAT' && checkDue(monitor, minute),
  );
  const reservedChannels = plannedAlertChannels(due, channels, spentSubrequests);
  const checks = affordableChecks(due, reservedChannels, spentSubrequests, minute);
  const dueIds = new Set(checks.map((monitor) => monitor.id));
  if (checks.length < due.length) {
    log.warn('Skipping checks the run has no subrequests for', {
      monitors: due.filter(({ id }) => !dueIds.has(id)).map(({ id }) => id),
    });
  }
  const budget = runBudget(
    checks,
    reservedChannels,
    startedAt,
    triggered ? TRIGGER_WINDOW_MS : undefined,
  );
  budget.subrequests = Math.max(0, budget.subrequests - spentSubrequests);
  const deliverBy = triggered ? startedAt + TRIGGER_DELIVERY_MS : Infinity;

  const ctx: CheckContext = { env, budget };
  const checksStart = performance.now();
  let firstDone = Infinity;
  let firstFailure = Infinity;
  const records = await Promise.all(
    config.monitors.map(async (monitor): Promise<CheckRecord> => {
      if (monitor.method === 'HEARTBEAT') return { monitor };
      if (!dueIds.has(monitor.id)) return { monitor };
      log.info('Checking monitor', { name: monitor.name });
      const check = await deps.checkMonitor(monitor, ctx);
      const finished = performance.now();
      firstDone = Math.min(firstDone, finished);
      if (!check.result.ok) firstFailure = Math.min(firstFailure, finished);
      return { monitor, check };
    }),
  );
  const checksEnd = performance.now();

  const subscribers = Boolean(
    deps.pageConfig?.subscribers && deps.pageConfig.visibility !== 'private',
  );
  const operatorIds = new Set(
    config.monitors
      .filter(
        ({ id }) =>
          webhooks.some((webhook) => routes(webhook, id)) ||
          emails.some((email) => routes(email, id)),
      )
      .map(({ id }) => id),
  );
  const policy: AlertPolicy | undefined =
    hasOperatorChannel || subscribers
      ? {
          gracePeriodSeconds: (config.notification?.gracePeriod ?? 0) * 60,
          webhookIds: [...operatorIds],
          // Claim a monitor only when an operator channel or the published subscriber list takes its alerts.
          skipIds: [
            ...(config.notification?.skipNotificationIds ?? []),
            ...config.monitors
              .filter(
                (monitor) =>
                  !(subscribers && isPublicMonitor(monitor)) && !operatorIds.has(monitor.id),
              )
              .map(({ id }) => id),
          ],
          skipErrorChanges: Boolean(config.notification?.skipErrorChangeNotification),
        }
      : undefined;
  const recordStart = performance.now();
  const { updates, alerts } = await hub.record(
    currentTime,
    records,
    policy,
    subscribers,
    deps.pageConfig ?? {},
  );
  const recordEnd = performance.now();
  const monitors = new Map(config.monitors.map((monitor) => [monitor.id, monitor]));

  // Each channel spends its reserve last so overflow alerts go out together as one summary.
  let reserved = reservedChannels;
  const spend = (fromReserve: boolean): boolean => {
    if (fromReserve && reserved > 0) {
      reserved--;
      return true;
    }
    if (budget.subrequests < 1) return false;
    budget.subrequests--;
    return true;
  };
  const context = (alert: Alert): NotificationContext | undefined => {
    const monitor = monitors.get(alert.monitorId);
    if (!monitor) return undefined;
    const at = alert.at ?? currentTime;
    return {
      monitor,
      kind: alert.kind,
      incidentStartTime: alert.incidentStartTime,
      currentTime: at,
      downtimeSeconds: at - alert.incidentStartTime,
      reason: alert.error,
      timeZone: config.notification?.timeZone ?? 'UTC',
      alsoDown: alert.alsoDown,
      ...(alert.ackedBy !== undefined && { ackedBy: alert.ackedBy }),
      ...(alert.reminder !== undefined && { reminder: alert.reminder }),
    };
  };
  let deliveryAttempts = 0;
  let deliverySuccesses = 0;
  let firstDelivery: number | undefined;
  let lastDelivery: number | undefined;
  const deliver = async (batch: Alert[]) => {
    const summaryAfter = config.notification?.summaryAfter ?? Infinity;
    type DeliveryStatus = 'waiting' | 'attempted' | 'delivered' | 'subscriber-only';
    const entries = batch.flatMap(
      (alert): { alert: Alert; ctx: NotificationContext | undefined; status: DeliveryStatus }[] => {
        const ctx = context(alert);
        const monitor = monitors.get(alert.monitorId);
        const status: DeliveryStatus =
          subscribers &&
          monitor &&
          isPublicMonitor(monitor) &&
          !operatorIds.has(alert.monitorId) &&
          (alert.kind === 'down' || alert.kind === 'recovered')
            ? 'subscriber-only'
            : !hasOperatorChannel || !ctx
              ? 'attempted'
              : 'waiting';
        return !ctx && summaryAfter !== Infinity && hasOperatorChannel
          ? []
          : [{ alert, ctx, status }];
      },
    );
    type Entry = (typeof entries)[number];
    const channels: {
      destination: string;
      maxSingles: number;
      send: (allow: typeof spend) => Promise<void>;
    }[] = [];
    const addChannel = (
      destination: string,
      channel: { monitors?: string[] },
      marginMs: number,
      sendGroup: (group: Entry[]) => Promise<boolean>,
    ) => {
      const routed = entries.filter(({ alert, ctx }) => ctx && routes(channel, alert.monitorId));
      const inTime = () => Date.now() + marginMs <= deliverBy;
      if (routed.length === 0 || !inTime()) return;

      const maxSingles = routed.length < summaryAfter ? routed.length - 1 : 0;
      const attempt = async (group: Entry[]) => {
        for (const entry of group) if (entry.status === 'waiting') entry.status = 'attempted';
        deliveryAttempts++;
        firstDelivery ??= performance.now();
        try {
          if (await sendGroup(group)) {
            deliverySuccesses++;
            for (const entry of group) entry.status = 'delivered';
          }
        } catch (error) {
          log.error('Alert failed', { error: String(error) });
        } finally {
          lastDelivery = performance.now();
        }
      };
      channels.push({
        destination,
        maxSingles,
        async send(allow) {
          let next = 0;
          for (; next < maxSingles && inTime() && allow(false); next++) {
            await attempt([routed[next]!]);
          }
          if (inTime() && allow(true)) await attempt(routed.slice(next));
        },
      });
    };
    if (notifier) {
      for (const webhook of webhooks) {
        addChannel(
          `webhook:${webhookDestination(webhook)}`,
          webhook,
          webhook.timeout ?? DEFAULT_WEBHOOK_TIMEOUT_MS,
          async (group) => {
            const results =
              group.length > 1
                ? [
                    await notifier.sendSummary(
                      webhook,
                      group.map(({ ctx }) => ctx!),
                    ),
                  ]
                : await notifier.send(
                    group[0]!.ctx!,
                    formatNotificationMessage(group[0]!.ctx!),
                    webhook,
                  );
            return results.some((result) => result.success);
          },
        );
      }
    }
    for (const email of emails) {
      addChannel(`email:${email.to.toLowerCase()}`, email, DEFAULT_EMAIL_MARGIN_MS, (group) =>
        sendAlertEmail(
          env.ALERT_EMAIL,
          email,
          group.map(({ ctx }) => ctx!),
          Math.min(DEFAULT_EMAIL_MARGIN_MS, Math.max(1_000, deliverBy - Date.now())),
        ),
      );
    }
    const maxSingles = channels.reduce((sum, channel) => sum + channel.maxSingles, 0);
    if (
      triggered &&
      (maxSingles > budget.subrequests ||
        maxSingles + channels.length > budget.subrequests + reserved)
    ) {
      // A missed deadline must leave scarce requests available to later channels.
      for (const { send } of channels) await send(spend);
    } else {
      const destinations = new Map<string, (() => Promise<void>)[]>();
      for (const { destination, maxSingles, send } of channels) {
        // Allocate before dispatch so a faster response cannot take another channel's budget.
        let singles = 0;
        while (singles < maxSingles && spend(false)) singles++;
        const tail = spend(true);
        if (singles === 0 && !tail) continue;
        const tasks = destinations.get(destination) ?? [];
        tasks.push(() => send((last) => (last ? tail : singles-- > 0)));
        destinations.set(destination, tasks);
      }
      const queue = destinations.values();
      await Promise.all(
        Array.from({ length: Math.min(destinations.size, OPERATOR_CONCURRENCY) }, async () => {
          for (const tasks of queue) {
            for (const task of tasks) await task();
          }
        }),
      );
    }
    return entries.map(({ alert, status }): AlertOutcome => ({
      ...alert,
      delivered: status === 'delivered' || status === 'subscriber-only',
      ...(status === 'waiting' && { deferred: true }),
    }));
  };
  let alertConfirmationMs: number | undefined;
  if (alerts.length > 0) {
    const outcomes = await deliver(alerts);
    const confirmationStart = performance.now();
    await hub.confirmAlerts(outcomes);
    alertConfirmationMs = performance.now() - confirmationStart;
  }

  for (const update of updates) {
    const monitor = monitors.get(update.monitorId);
    if (!monitor) continue;

    if (update.changeType === 'up' || update.changeType === 'down') {
      await safeCallback(
        config.callbacks?.onStatusChange,
        'Callback',
        env,
        monitor,
        update.isUp,
        update.incidentStartTime,
        currentTime,
        update.error,
      );
    }

    if (!update.isUp) {
      await safeCallback(
        config.callbacks?.onIncident,
        'Incident callback',
        env,
        monitor,
        update.incidentStartTime,
        currentTime,
        update.error,
      );
    }
  }

  log.info('Complete', {
    monitors: records.length,
    probes: checks.length,
    notProbed: records.length - checks.length,
    budgetSkipped: due.length - checks.length,
    runMs: performance.now() - runStart,
    ...(checks.length > 0 && {
      probeBatchMs: checksEnd - checksStart,
      firstProbeToRecordMs: recordStart - firstDone,
    }),
    ...(Number.isFinite(firstFailure) && {
      firstFailedProbeToRecordMs: recordStart - firstFailure,
    }),
    runStartToRecordReplyMs: recordEnd - runStart,
    hubRecordRpcMs: recordEnd - recordStart,
    deliveryAttempts,
    deliverySuccesses,
    ...(firstDelivery !== undefined &&
      lastDelivery !== undefined && {
        recordReplyToFirstOperatorAttemptMs: firstDelivery - recordEnd,
        deliveryWindowMs: lastDelivery - firstDelivery,
      }),
    ...(alertConfirmationMs !== undefined && { alertConfirmationMs }),
  });
}

const Worker = {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
    deps: WorkerDeps = defaultWorkerDeps,
  ): Promise<Response> {
    const url = new URL(request.url);

    // Every route trusts its caller: only the status page's MONITOR_WORKER binding
    // reaches this worker (workers_dev and preview_urls off, no routes; a test
    // holds wrangler.toml to that). Routing it publicly needs an auth check first.
    if (url.pathname === '/trigger' && request.method === 'POST') {
      const admitted = await getHub(env).claimInitialCheck(Date.now());
      if (admitted) ctx.waitUntil(runChecks(env, deps, undefined, 1, true));
      return Response.json(
        {
          success: true,
          message: admitted ? 'Check triggered' : 'Already initialized or initializing',
        },
        { status: 202 },
      );
    }
    if (url.pathname.startsWith(CHECK_NOW_PREFIX) && request.method === 'POST') {
      return handleCheckNow(request, env, deps);
    }

    if (url.pathname === '/subscribers' || url.pathname.startsWith('/subscribers/'))
      return handleSubscriberRequest(request, env, deps.pageConfig);

    const hubResponse = await handleHubRequest(request, env);
    if (hubResponse) return hubResponse;

    if (url.pathname.startsWith('/ping/')) {
      return handlePing(request, env, deps.staticConfig);
    }
    if (url.pathname.startsWith('/ping-url/')) {
      return handlePingUrl(request, env, deps.staticConfig);
    }

    return new Response('Not Found', { status: 404 });
  },

  async scheduled(event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    await runChecks(env, defaultWorkerDeps, event.scheduledTime);
  },
};

export default Worker;
