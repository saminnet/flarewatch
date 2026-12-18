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
  probeHeadroom,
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
import { operatorReason, type Alert, type AlertOutcome, type AlertPolicy } from './hub/alerts';
import type { CheckRecord } from './hub/monitor-hub';
import { MAX_EARLY_RECORDS } from './hub/run-reservation';
import { DeliveryQueue } from './notifications/delivery-queue';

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
    (monitor): monitor is MonitorTarget =>
      monitor.method !== 'HEARTBEAT' && checkDue(monitor, minute),
  );
  const callbacks = Boolean(config.callbacks?.onIncident || config.callbacks?.onStatusChange);
  const reservedRequests = spentSubrequests + Number(callbacks);
  const reservedChannels = plannedAlertChannels(due, channels, reservedRequests);
  const checks = affordableChecks(due, reservedChannels, reservedRequests, minute);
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
  budget.subrequests = Math.max(0, budget.subrequests - reservedRequests);
  const deliverBy = triggered ? startedAt + TRIGGER_DELIVERY_MS : Infinity;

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
  const earlyEnabled =
    !triggered && policy !== undefined && config.notification?.summaryAfter === undefined;
  const related = new Set(
    earlyEnabled
      ? config.monitors.flatMap(({ id, dependsOn }) =>
          dependsOn?.length ? [id, ...dependsOn] : [],
        )
      : [],
  );
  const running = new Map(
    earlyEnabled ? checks.map((monitor) => [monitor.id, probeHeadroom(monitor)]) : [],
  );
  const channelSpecs = [...(notifier ? webhooks : []), ...emails];
  const finalSlots = earlyEnabled
    ? channelSpecs
        .map(
          (channel) =>
            // The hub can pair an incident alert with a cached expiry warning, even on a skipped check.
            2 *
            config.monitors.filter(({ id }) => !policy.skipIds.includes(id) && routes(channel, id))
              .length,
        )
        .filter((slots) => slots > 0)
    : [];
  const finalRoom =
    finalSlots.reduce((sum, slots) => sum + slots - 1, 0) +
    Math.max(0, finalSlots.length - reservedChannels);
  const canSpendEarly = (requests: number) =>
    Date.now() < budget.deadline &&
    budget.subrequests >=
      requests + finalRoom + [...running.values()].reduce((sum, probe) => sum + probe.requests, 0);

  const earlyCapacity = () =>
    Math.min(
      OPERATOR_CONCURRENCY,
      6 -
        Number(running.size > 0) -
        [...running.values()].reduce((sum, probe) => sum + probe.connections, 0),
    );
  const queue = new DeliveryQueue(earlyCapacity);
  const usedEarlyChannels = new Set<number>();
  const earlyDeliveries: Promise<AlertOutcome[]>[] = [];
  const released: number[] = [];
  let token: string | undefined;
  let earlyRecords = 0;
  let earlyRecordRpcMs = 0;
  let firstEarlyDelivery: number | undefined;
  let holdUntilFinal = false;
  let monitors = new Map(config.monitors.map((monitor) => [monitor.id, monitor]));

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
      deliveryId: JSON.stringify([
        alert.monitorId,
        alert.kind,
        ...(alert.kind === 'expiry'
          ? [alert.expiryDate]
          : [
              alert.incident,
              alert.incidentStartTime,
              alert.reopenedAt,
              alert.reminder,
              alert.kind === 'error' ? alert.run : null,
            ]),
      ]),
      ...(alert.downAt !== undefined && { downAt: alert.downAt }),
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
  const prepareDelivery = (batch: Alert[], early = false) => {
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
      index: number;
      destination: string;
      routed: Entry[];
      maxSingles: number;
      inTime: () => boolean;
      attempt: (group: Entry[], allowRetry?: boolean) => Promise<void>;
    }[] = [];
    let channelIndex = 0;
    const addChannel = (
      destination: string,
      channel: { monitors?: string[]; includeFailureMessage?: boolean },
      marginMs: number,
      sendGroup: (contexts: NotificationContext[], reserveRetry: () => boolean) => Promise<boolean>,
    ) => {
      const index = channelIndex++;
      const routed = entries.filter(({ alert, ctx }) => ctx && routes(channel, alert.monitorId));
      const inTime = () => Date.now() + marginMs <= deliverBy;
      if (routed.length === 0 || !inTime()) return;

      const maxSingles = routed.length < summaryAfter ? routed.length - 1 : 0;
      const attempt = async (group: Entry[], allowRetry = true) => {
        for (const entry of group) if (entry.status === 'waiting') entry.status = 'attempted';
        deliveryAttempts++;
        if (early) firstEarlyDelivery ??= performance.now();
        else firstDelivery ??= performance.now();
        try {
          const contexts = group.map(({ alert, ctx }) => ({
            ...ctx!,
            reason: operatorReason(alert, Boolean(channel.includeFailureMessage)),
          }));
          const reserveRetry = () =>
            allowRetry && inTime() && (!early || canSpendEarly(1)) && spend(false);
          if (await sendGroup(contexts, reserveRetry)) {
            deliverySuccesses++;
            for (const entry of group) entry.status = 'delivered';
          }
        } catch (error) {
          log.error('Alert failed', { error: String(error) });
        } finally {
          if (!early) lastDelivery = performance.now();
        }
      };
      channels.push({ index, destination, routed, maxSingles, inTime, attempt });
    };
    if (notifier) {
      for (const webhook of webhooks) {
        addChannel(
          `webhook:${webhookDestination(webhook)}`,
          webhook,
          webhook.timeout ?? DEFAULT_WEBHOOK_TIMEOUT_MS,
          async (contexts, reserveRetry) => {
            const results =
              contexts.length > 1
                ? [await notifier.sendSummary(webhook, contexts)]
                : await notifier.send(
                    contexts[0]!,
                    formatNotificationMessage(contexts[0]!),
                    webhook,
                    reserveRetry,
                  );
            return results.some((result) => result.success);
          },
        );
      }
    }
    for (const email of emails) {
      addChannel(`email:${email.to.toLowerCase()}`, email, DEFAULT_EMAIL_MARGIN_MS, (contexts) =>
        sendAlertEmail(
          env.ALERT_EMAIL,
          email,
          contexts,
          Math.min(DEFAULT_EMAIL_MARGIN_MS, Math.max(1_000, deliverBy - Date.now())),
        ),
      );
    }
    return {
      entries,
      channels,
      outcomes: () =>
        entries.map(({ alert, status }): AlertOutcome => ({
          ...alert,
          delivered: status === 'delivered' || status === 'subscriber-only',
          ...(status === 'waiting' && { deferred: true }),
        })),
    };
  };

  const deliver = async (batch: Alert[]) => {
    const { entries, channels, outcomes } = prepareDelivery(batch);
    if (usedEarlyChannels.size > 0) {
      const finalChannels = new Set(channels.map(({ index }) => index));
      const earlyOnly = [...usedEarlyChannels].filter((index) => !finalChannels.has(index)).length;
      const refund = Math.min(earlyOnly, Math.max(0, reserved - channels.length));
      reserved -= refund;
      budget.subrequests += refund;
    }
    const maxSingles = channels.reduce((sum, channel) => sum + channel.maxSingles, 0);
    if (
      triggered &&
      (maxSingles > budget.subrequests ||
        maxSingles + channels.length > budget.subrequests + reserved)
    ) {
      // Later channels still need these slots. Neither a missed deadline nor a retry can spend them.
      for (const { routed, inTime, attempt, maxSingles } of channels) {
        let next = 0;
        for (; next < maxSingles && inTime() && spend(false); next++)
          await attempt([routed[next]!], false);
        if (inTime() && spend(true)) await attempt(routed.slice(next), false);
      }
    } else {
      const tasks = channels.flatMap(({ destination, routed, maxSingles, attempt, inTime }) => {
        // Allocate before dispatch so a faster response cannot take another channel's budget.
        let singles = 0;
        while (singles < maxSingles && spend(false)) singles++;
        const groups = routed.slice(0, singles).map((entry) => [entry]);
        if (spend(true)) groups.push(routed.slice(singles));
        return groups.map((group) => ({
          destination,
          rank: token ? entries.indexOf(group[0]!) : 0,
          send: async () => {
            if (inTime()) await attempt(group);
          },
        }));
      });
      const deliveries = tasks
        .sort((a, b) => a.rank - b.rank)
        .map(({ destination, send }) => queue.add(destination, send));
      queue.pump();
      await Promise.all(deliveries);
    }
    return outcomes();
  };

  const pendingEarly = new Map<string, CheckRecord>();
  let earlyWork: Promise<void> | undefined;
  const startEarly = () => {
    if (
      !policy ||
      earlyWork ||
      holdUntilFinal ||
      pendingEarly.size === 0 ||
      earlyCapacity() < 1 ||
      !canSpendEarly(1) ||
      running.size === 0 ||
      earlyRecords >= MAX_EARLY_RECORDS
    )
      return;
    earlyWork = Promise.resolve()
      .then(async () => {
        const batch = config.monitors.flatMap(({ id }) => {
          const record = pendingEarly.get(id);
          return record ? [record] : [];
        });
        if (!canSpendEarly(1) || running.size === 0) return;
        pendingEarly.clear();
        token ??= crypto.randomUUID();
        const id = earlyRecords++;
        budget.subrequests--;
        const rpcStart = performance.now();
        let reply;
        try {
          reply = await hub.recordEarly(
            token,
            id,
            currentTime,
            batch,
            policy,
            subscribers,
            deps.pageConfig ?? {},
            config.monitors,
            startedAt,
            callbacks,
          );
        } catch (error) {
          holdUntilFinal = true;
          log.warn('Early record failed', { error: String(error) });
          return;
        } finally {
          earlyRecordRpcMs += performance.now() - rpcStart;
        }
        if (!reply) return;
        const { entries, channels, outcomes } = prepareDelivery(reply.alerts, true);
        const requests = channels.reduce((sum, channel) => sum + channel.routed.length, 0);
        if (requests > 0 && (!canSpendEarly(requests) || earlyCapacity() < 1)) {
          holdUntilFinal = true;
          return;
        }
        budget.subrequests -= requests;
        released.push(id);
        for (const { index } of channels) usedEarlyChannels.add(index);
        const deliveries = entries.flatMap((entry) =>
          channels.flatMap(({ destination, routed, attempt }) =>
            routed.includes(entry) ? [queue.add(destination, () => attempt([entry]))] : [],
          ),
        );
        queue.pump();
        earlyDeliveries.push(Promise.all(deliveries).then(outcomes));
      })
      .finally(() => {
        earlyWork = undefined;
        startEarly();
      });
  };

  const ctx: CheckContext = { env, budget };
  const checksStart = performance.now();
  let firstDone = Infinity;
  let firstFailure = Infinity;
  let records: CheckRecord[];
  let checksEnd: number;
  let recordStart: number;
  let recordEnd: number;
  let reply: Awaited<ReturnType<typeof hub.record>>;
  let finalOutcomes: AlertOutcome[] = [];
  let alertConfirmationMs: number | undefined;
  try {
    records = await Promise.all(
      config.monitors.map(async (monitor): Promise<CheckRecord> => {
        if (monitor.method === 'HEARTBEAT') return { monitor };
        if (!dueIds.has(monitor.id)) return { monitor };
        log.info('Checking monitor', { name: monitor.name });
        const check = await deps.checkMonitor(monitor, ctx);
        const finished = performance.now();
        firstDone = Math.min(firstDone, finished);
        const record = { monitor, check };
        running.delete(monitor.id);
        queue.pump();
        if (!check.result.ok) {
          firstFailure = Math.min(firstFailure, finished);
          if (earlyEnabled && !related.has(monitor.id) && !policy.skipIds.includes(monitor.id))
            pendingEarly.set(monitor.id, record);
        }
        startEarly();
        return record;
      }),
    );
    checksEnd = performance.now();
    monitors = new Map(config.monitors.map((monitor) => [monitor.id, monitor]));
    await earlyWork;
    recordStart = performance.now();
    reply = await hub.record(
      currentTime,
      records,
      policy,
      subscribers,
      deps.pageConfig ?? {},
      token ? { token, released } : undefined,
      startedAt,
      callbacks,
    );
    recordEnd = performance.now();
    if (reply.alerts.length > 0) finalOutcomes = await deliver(reply.alerts);
  } finally {
    pendingEarly.clear();
    await earlyWork;
    running.clear();
    queue.pump();
    const outcomes = [...(await Promise.all(earlyDeliveries)).flat(), ...finalOutcomes];
    if (outcomes.length > 0) {
      const confirmationStart = performance.now();
      await hub.confirmAlerts(outcomes);
      alertConfirmationMs = performance.now() - confirmationStart;
    }
  }

  for (const update of reply.updates) {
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
        update.checkedAt ?? currentTime,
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
        update.checkedAt ?? currentTime,
        update.error,
      );
    }
  }
  if (reply.callbackClaim !== undefined) await hub.confirmAlerts([], reply.callbackClaim);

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
    earlyRecords,
    earlyRecordRpcMs,
    ...(firstEarlyDelivery !== undefined && {
      firstFailedProbeToEarlyAttemptMs: firstEarlyDelivery - firstFailure,
    }),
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
