import { claimCallbacks, confirmCallbacks, enqueueCallbacks } from './callbacks';
import { readExpiry, stepExpiryReceipt, type ExpiryRow } from './expiry-lifecycle';
import { stepReminder } from './follow-up-lifecycle';
import { FailureStreakState, stepFailureStreak, type FailureStreakEvent } from './failure-streak';
import { DurableObject } from 'cloudflare:workers';
import { initialRunStatus } from '@flarewatch/shared/initial-run';
import * as z from 'zod/mini';
import {
  isMaintenanceActive,
  isPublicMonitor,
  coversMonitor,
  DEFAULT_SSL_EXPIRY_THRESHOLD_DAYS,
  maintenanceExpiresAt,
  parseAnnouncements,
  isJsonObject,
  MAX_ANNOUNCEMENT_UPDATES,
  normalizeAnnouncement,
  toStoredAnnouncement,
  parseHeartbeatSignal,
  success,
  parseMaintenances,
  type Announcement,
  type Maintenance,
  parseHeartbeatState,
  type CheckResult,
  type CheckResultWithLocation,
  type HeartbeatMonitor,
  type HeartbeatState,
  type LatencySample,
  type MonitorTarget,
  type Monitor,
  type MonitorView,
  type HubView,
  type PageConfig,
} from '@flarewatch/shared';
import type { Env } from '../env';
import {
  Subscribers,
  defaultMaxSubscribers,
  drainSubscribers,
  subscriberAlarmSchema,
  type SubscriberSettings,
} from './subscribers';
import {
  Alerts,
  recoveryAlert,
  reminderLifecycle,
  routesToWebhook,
  type Alert,
  type AlertOutcome,
  type AlertPolicy,
  type FailureReport,
} from './alerts';
import { applyPing, evaluateHeartbeat, withMisses, type PingKind } from './heartbeat';
import { Incidents, type IncidentUpdate } from './incidents';
import { migrate, parseHour, parseLatest } from './schema';
import { MAX_EARLY_RECORDS, ReservationState, RunReservations } from './run-reservation';
import { durableObjectSql, parseJson, ROW_BYTES, setMeta, type Sql, utf8Bytes } from './sql';

/** How long History keeps closed incidents and ended maintenance windows. */
const HISTORY_RETENTION_SECONDS = 90 * 24 * 60 * 60;
const LATENCY_RETENTION_SECONDS = 12 * 60 * 60;
const HOUR = 60 * 60;
const MAX_MAINTENANCES = 100;
const MAX_ANNOUNCEMENTS = 50;
const MAX_EXPIRY_CLAIMS = 32;

/** A check monitor's result, or a heartbeat monitor, which the hub evaluates from its pings. */
export type CheckRecord =
  | { monitor: MonitorTarget; check?: CheckResultWithLocation }
  | { monitor: HeartbeatMonitor };

type MonitorRow = {
  id: string;
  started_at: number | null;
  heartbeat: string | null;
  failure_count: number;
  first_failure_at: number | null;
  warning: string | null;
};

/** One check run's samples: monitor id to [latency, location]. */
type Samples = Record<string, [number, string]>;
type RecordPage = Pick<PageConfig, 'subscribers' | 'visibility'>;
type RecordReply = { callbackClaim?: number; updates: IncidentUpdate[]; alerts: Alert[] };
type EarlyHandback = { token: string; released: number[] };

function subscriberSettings(page: RecordPage, monitors: Monitor[]): string {
  const value = JSON.stringify(
    subscriberAlarmSchema.parse({
      subscribers: page.subscribers,
      visibility: page.visibility,
      monitors: monitors,
    }),
  );
  if (utf8Bytes(value) > ROW_BYTES)
    throw new Error('Subscriber alarm settings exceed the hub row limit');
  return value;
}

function readHeartbeat(row: MonitorRow | undefined): HeartbeatState | null {
  return row?.heartbeat ? parseHeartbeatState(parseJson(row.heartbeat)) : null;
}

/**
 * The only owner of monitor state: incidents, latency samples and heartbeat
 * state. Check runs record into it and the status page reads from it.
 */
export class MonitorHub extends DurableObject<Env> {
  private readonly sql: Sql;
  private readonly incidents: Incidents;
  private readonly alerts: Alerts;
  private readonly subscribers: Subscribers;
  private subscriberSettingsVersion = 0;
  private subscriberWakeVersion = 0;
  private subscriberDrain: Promise<void> | undefined;
  private revision = crypto.randomUUID();

  conditionalView(revision: string | null) {
    return revision === this.revision ? null : { revision: this.revision, view: this.view() };
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = durableObjectSql(ctx.storage);
    migrate(this.sql);
    this.incidents = new Incidents(this.sql);
    this.alerts = new Alerts(this.sql);
    this.subscribers = new Subscribers(this.sql);
  }

  claimInitialCheck(nowMs: number): boolean {
    return this.sql.transaction(() => {
      const rows = this.sql.exec<{ key: string; value: string }>(
        "SELECT key, value FROM meta WHERE key IN ('last_update', 'initial_trigger')",
      );
      const meta = Object.fromEntries(rows.map(({ key, value }) => [key, value]));
      if (initialRunStatus(meta.last_update, meta.initial_trigger, nowMs).status !== 'no-run')
        return false;
      setMeta(this.sql, 'initial_trigger', String(nowMs));
      return true;
    });
  }

  /**
   * Stores one check run. With an alert policy it also
   * decides the run's alerts; confirmAlerts records how each one's delivery went.
   */
  record(
    now: number,
    records: CheckRecord[],
    policy?: AlertPolicy,
    subscribers = false,
    page?: RecordPage,
    early?: EarlyHandback,
    startedMs?: number,
    callbacks = false,
  ): RecordReply {
    return this.sql.transaction(() => {
      const snapshot = new RunReservations(this.sql);
      const { last } = snapshot;
      const reservation = (early && snapshot.reservations.get(early.token)) ?? {
        state: ReservationState.Absent,
      };
      snapshot.sweep(now);
      if (reservation.state === ReservationState.Consumed) {
        snapshot.save();
        return { updates: [], alerts: [] };
      }
      const own = reservation.state === ReservationState.Reserved ? reservation : undefined;
      if (early) snapshot.write(early.token, reservation, { type: 'record', now });
      const handback =
        own?.batches.flatMap((batch) => (early?.released.includes(batch.id) ? [] : batch.alerts)) ??
        [];
      const currentHandback = (
        open = this.incidents.open(handback.map((alert) => alert.monitorId)),
      ) =>
        handback.filter((alert) => {
          const incident = open.get(alert.monitorId);
          const current =
            incident &&
            incident.id === alert.incident &&
            incident.reopenedAt === alert.reopenedAt &&
            incident.upSince === null &&
            (alert.kind !== 'down' || incident.alert.state === 'sending') &&
            (alert.kind === 'error'
              ? incident.alert.errorRun === alert.run
              : incident.alert.run === alert.run);
          if (!current) this.alerts.record([{ ...alert, delivered: false, deferred: true }]);
          return current;
        });
      // A run that outlasted a later one would put older results over newer ones.
      if (snapshot.stale(now, startedMs)) {
        snapshot.save();
        return {
          updates: [],
          alerts: handback.length ? currentHandback() : [],
        };
      }
      const pendingCallbacks = snapshot.takeCallbacks(now, early?.token);
      const newer = snapshot.newerMonitors(now, early?.token, startedMs);
      const applied = new Set(own?.batches.flatMap((batch) => batch.applied));
      const skip = (id: string) => applied.has(id) || newer.has(id);
      const monitors = records.map(({ monitor }) => monitor);
      if (page) this.storeSubscriberSettings(subscriberSettings(page, monitors), page, now);
      const run = own?.run ?? (last?.runs ?? 0) + 1;
      const rows = new Map(
        this.sql
          .exec<MonitorRow>(
            'SELECT id, started_at, heartbeat, failure_count, first_failure_at, warning FROM monitors',
          )
          .map((row) => [row.id, row]),
      );
      const open = this.incidents.open();
      const updates: IncidentUpdate[] = [];
      const samples: Samples = {};
      const latest = new Map(Object.entries(parseLatest(last?.latest ?? null)));
      const warningAlerts: Alert[] = [];
      /** Each job's failure report (exit code or /fail message), kept until its next success. */
      const reports = new Map<string, FailureReport>();
      const warnings = new Map([...rows].map(([id, row]) => [id, parseWarning(row.warning)]));
      const maintenances = this.maintenances();
      const activeMaintenances = maintenances.filter((maintenance) =>
        isMaintenanceActive(maintenance, now * 1000),
      );

      for (const record of records) {
        const { monitor } = record;
        const row = rows.get(monitor.id);
        let result: CheckResult | undefined;
        let checkedAt = now;

        if (record.monitor.method !== 'HEARTBEAT') {
          const check = 'check' in record ? record.check : undefined;
          if (!check || newer.has(monitor.id)) continue;
          result = check.result;
          // A proxy names its own location; a long one would bloat the hour's row.
          samples[monitor.id] = [result.latency ?? 0, check.location.slice(0, 64)];
          latest.set(monitor.id, {
            ping: result.latency ?? 0,
            loc: check.location.slice(0, 64),
            time: now,
          });
          if (skip(monitor.id)) continue;
        } else {
          if (skip(monitor.id)) continue;
          const stored = readHeartbeat(row);
          if (row?.failure_count) this.updateStreak(monitor.id, row, { type: 'reset', now });
          const signal = parseHeartbeatSignal(stored ?? {}) ?? {};
          // A ping can arrive while the other probes are in flight.
          checkedAt = Math.max(now, signal.lastFail ?? signal.lastSuccess ?? now);
          const evaluation = evaluateHeartbeat(record.monitor, signal, checkedAt);
          result = evaluation.result;
          const outage = open.get(monitor.id);
          // A new start can mask a success between checks, but cannot resolve an outage by itself.
          if (
            evaluation.heartbeat.status === 'running' &&
            outage &&
            signal.lastSuccess !== undefined &&
            signal.lastSuccess >=
              (outage.relapsedAt ?? outage.reopenedAt ?? outage.incident.start[0] ?? now)
          ) {
            result = success(0);
          }
          if (evaluation.heartbeat.lastFail !== undefined) {
            if (evaluation.heartbeat.exitCode !== undefined) {
              reports.set(monitor.id, { kind: 'exitCode', code: evaluation.heartbeat.exitCode });
            } else if (evaluation.heartbeat.message) {
              reports.set(monitor.id, { kind: 'message', text: evaluation.heartbeat.message });
            }
          }
          const heartbeat = JSON.stringify(
            withMisses(record.monitor, evaluation.heartbeat, stored?.misses, checkedAt),
          );
          if (heartbeat !== row?.heartbeat || row.warning)
            this.writeHeartbeat(monitor.id, heartbeat);
          warnings.delete(monitor.id);
        }

        const update = this.applyResult(monitor, result, row, open, checkedAt, warnings);
        if (update) updates.push(checkedAt === now ? update : { ...update, checkedAt });
      }

      if (Object.keys(samples).length > 0) {
        const json = JSON.stringify(samples);
        this.sql.exec(
          `INSERT INTO latency (hour, data) VALUES (?, json_object(?, json(?)))
           ON CONFLICT (hour) DO UPDATE SET data = json_set(data, ?, json(?))`,
          Math.floor(now / HOUR),
          String(now),
          json,
          `$."${now}"`,
          json,
        );
      }
      if (policy) {
        for (const { monitor } of records) {
          const warning = warnings.get(monitor.id);
          if (
            skip(monitor.id) ||
            !warning ||
            !routesToWebhook(policy, monitor.id) ||
            policy.skipIds.includes(monitor.id) ||
            activeMaintenances.some((maintenance) => coversMonitor(maintenance, monitor.id))
          )
            continue;
          this.sql.exec(
            'DELETE FROM expiry_alerts WHERE monitor_id = ? AND expiry_date < ?',
            monitor.id,
            now - HISTORY_RETENTION_SECONDS,
          );
          const [receipt] = this.sql.exec<ExpiryRow>(
            'SELECT run,retry_run,lease_until FROM expiry_alerts WHERE monitor_id=? AND expiry_date=?',
            monitor.id,
            warning.expiryDate,
          );
          const claim = stepExpiryReceipt(readExpiry(receipt), { type: 'eligible', run, now });
          if (claim.effect === 'claim') {
            this.sql.exec(
              'INSERT OR REPLACE INTO expiry_alerts (monitor_id, expiry_date, run, lease_until, retry_run) VALUES (?, ?, ?, ?, NULL)',
              monitor.id,
              warning.expiryDate,
              claim.next.run,
              claim.next.until,
            );
            this.sql.exec(
              `DELETE FROM expiry_alerts WHERE monitor_id = ? AND expiry_date IN (
                 SELECT expiry_date FROM expiry_alerts WHERE monitor_id = ?
                 ORDER BY run DESC, expiry_date DESC LIMIT -1 OFFSET ?
               )`,
              monitor.id,
              monitor.id,
              MAX_EXPIRY_CLAIMS,
            );
            warningAlerts.push({
              monitorId: monitor.id,
              incident: 0,
              kind: 'expiry',
              incidentStartTime: now,
              error: warning.text,
              alsoDown: [],
              reopenedAt: null,
              run,
              expiryDate: warning.expiryDate,
            });
          }
        }
      }
      this.sql.exec(
        'DELETE FROM latency WHERE hour < ?',
        Math.floor((now - LATENCY_RETENTION_SECONDS) / HOUR),
      );

      // A run lists every configured monitor. One that left the config ends its
      // outage now, and its row goes once retention below has removed its incidents.
      const configured = new Set([...monitors.map(({ id }) => id), ...newer]);
      for (const [monitorId, incident] of open) {
        if (configured.has(monitorId)) continue;
        if (incident.alert.subscriberNotified) this.subscribers.retireDown(incident.id);
        this.incidents.close(incident, now);
      }
      this.incidents.expire(now - HISTORY_RETENTION_SECONDS);
      for (const [id, row] of rows) {
        if (configured.has(id)) continue;
        if (!this.incidents.has(id)) {
          this.sql.exec('DELETE FROM monitors WHERE id = ?', id);
        } else if (row.failure_count) {
          this.updateStreak(id, row, { type: 'reset', now });
        }
      }
      for (const maintenance of maintenances) {
        const expiresAt = maintenanceExpiresAt(maintenance);
        if (expiresAt !== undefined && expiresAt < (now - HISTORY_RETENTION_SECONDS) * 1000) {
          this.revision = crypto.randomUUID();
          this.sql.exec('DELETE FROM maintenances WHERE id = ?', maintenance.id);
        }
      }
      snapshot.save(
        Math.max(last?.runs ?? 0, run),
        String(now),
        JSON.stringify(
          Object.fromEntries(
            records.flatMap(({ monitor }) => {
              const sample = latest.get(monitor.id);
              return monitor.method !== 'HEARTBEAT' && sample ? [[monitor.id, sample]] : [];
            }),
          ),
        ),
        startedMs ?? now * 1000,
      );
      const alerts = policy
        ? this.alerts.decide(
            {
              now,
              runNumber: run,
              monitors,
              skipDecisions: new Set([...applied, ...newer]),
              skipRecoveries: newer,
              updates,
              openBefore: open,
              openNow: this.incidents.open(),
              activeMaintenances,
            },
            policy,
          )
        : [];
      for (const update of updates) {
        if (update.changeType !== 'up') continue;
        const closed = open.get(update.monitorId);
        if (
          closed?.alert.subscriberNotified &&
          (!subscribers ||
            !monitors.some(
              (monitor) => monitor.id === update.monitorId && isPublicMonitor(monitor),
            ))
        )
          this.subscribers.retireDown(closed.id);
      }
      if (subscribers) this.enqueueAlerts(alerts, updates, open, monitors, now, run, policy);
      if (!policy) this.sql.exec('DELETE FROM pending_recoveries');
      // Only operator channels get a job's report, so it is added after the subscriber queue above.
      const operatorAlerts = alerts.map((alert) => {
        const reported = reports.get(alert.monitorId);
        return reported ? { ...alert, reported } : alert;
      });
      const changes = [
        ...pendingCallbacks,
        ...(own?.batches.flatMap((batch) => batch.updates) ?? []),
        ...updates,
      ];
      return {
        ...(callbacks ? claimCallbacks(this.sql, run, now, changes) : { updates: changes }),
        alerts: [...currentHandback(open), ...operatorAlerts, ...warningAlerts],
      };
    });
  }

  recordEarly(
    token: string,
    id: number,
    now: number,
    records: CheckRecord[],
    policy: AlertPolicy,
    subscribers: boolean,
    page: RecordPage,
    monitors: Monitor[],
    startedMs?: number,
    callbacks = false,
  ): (RecordReply & { run: number }) | null {
    return this.sql.transaction(() => {
      const snapshot = new RunReservations(this.sql);
      const { last } = snapshot;
      const reservation = snapshot.reservations.get(token) ?? { state: ReservationState.Absent };
      if (reservation.state === ReservationState.Consumed || snapshot.stale(now, startedMs))
        return null;
      const own = reservation.state === ReservationState.Reserved ? reservation : undefined;
      if (
        own &&
        (own.now !== now ||
          own.startedMs !== startedMs ||
          own.batches.length >= MAX_EARLY_RECORDS ||
          own.batches.some((batch) => batch.id === id))
      )
        return null;
      const settings = subscriberSettings(page, monitors);
      const related = new Set(
        monitors.flatMap(({ id, dependsOn }) => (dependsOn?.length ? [id, ...dependsOn] : [])),
      );
      const eligible = new Set(
        monitors
          .filter(
            (monitor) =>
              monitor.method !== 'HEARTBEAT' &&
              !related.has(monitor.id) &&
              !policy.skipIds.includes(monitor.id) &&
              (routesToWebhook(policy, monitor.id) || (subscribers && isPublicMonitor(monitor))),
          )
          .map(({ id }) => id),
      );
      const excluded = snapshot.newerMonitors(now, token, startedMs);
      for (const batch of own?.batches ?? [])
        for (const monitorId of batch.applied) excluded.add(monitorId);
      const selected = new Map<string, { monitor: MonitorTarget; result: CheckResult }>();
      for (const record of records) {
        const { monitor } = record;
        if (
          monitor.method !== 'HEARTBEAT' &&
          'check' in record &&
          record.check?.result.ok === false &&
          eligible.has(monitor.id) &&
          !excluded.has(monitor.id)
        ) {
          selected.set(monitor.id, { monitor, result: record.check.result });
        }
      }
      const applied = monitors.filter(({ id }) => selected.has(id)).map(({ id }) => id);
      const run = own?.run ?? (last?.runs ?? 0) + 1;
      const open = this.incidents.open(applied);
      const canWaitForFinal = (id: string) => {
        const incident = open.get(id);
        const { monitor, result } = selected.get(id)!;
        if (
          !incident ||
          incident.upSince !== null ||
          incident.alert.state !== 'sent' ||
          incident.alert.errorDue ||
          result.ok ||
          incident.incident.error[incident.incident.error.length - 1] !== result.error
        )
          return false;
        return !stepReminder(reminderLifecycle(incident.alert, incident.reopenedAt), {
          type: 'eligible',
          run,
          interval: monitor.reminderEveryChecks,
          eligible: true,
        }).claim;
      };
      if (applied.length > 0 && applied.every(canWaitForFinal)) return null;
      snapshot.sweep(now);
      const rows = new Map(
        this.sql
          .exec<MonitorRow>(
            'SELECT id, started_at, heartbeat, failure_count, first_failure_at, warning FROM monitors WHERE id IN (SELECT value FROM json_each(?))',
            JSON.stringify(applied),
          )
          .map((row) => [row.id, row]),
      );
      const updates: IncidentUpdate[] = [];
      const warnings = new Map<string, ReturnType<typeof parseWarning>>();
      for (const monitorId of applied) {
        const { monitor, result } = selected.get(monitorId)!;
        const update = this.applyResult(monitor, result, rows.get(monitorId), open, now, warnings);
        if (update) updates.push(update);
      }
      const alerts = this.alerts.decide(
        {
          now,
          runNumber: run,
          monitors: applied.map((monitorId) => selected.get(monitorId)!.monitor),
          updates,
          openBefore: open,
          openNow: this.incidents.open(applied),
          activeMaintenances: this.maintenances().filter((maintenance) =>
            isMaintenanceActive(maintenance, now * 1000),
          ),
          early: true,
        },
        policy,
      );
      if (subscribers && alerts.some((alert) => alert.kind === 'down')) {
        this.storeSubscriberSettings(settings, page, now);
        this.enqueueAlerts(alerts, updates, open, monitors, now, run, policy);
      }
      if (callbacks) enqueueCallbacks(this.sql, updates, now);
      snapshot.write(token, reservation, {
        type: 'recordEarly',
        now,
        ...(startedMs !== undefined && { startedMs }),
        run,
        batch: {
          id,
          applied,
          alerts,
          updates: callbacks ? updates.filter((update) => update.changeType === 'none') : updates,
        },
      });
      snapshot.save(Math.max(last?.runs ?? 0, run));
      return { run, updates, alerts };
    });
  }

  private applyResult(
    monitor: Monitor,
    result: CheckResult | undefined,
    row: MonitorRow | undefined,
    open: ReturnType<Incidents['open']>,
    now: number,
    warnings: Map<string, ReturnType<typeof parseWarning>>,
  ): IncidentUpdate | undefined {
    if (!result) return undefined;
    // Left from when this id was a heartbeat monitor; the view would show the job's status.
    if (monitor.method !== 'HEARTBEAT' && row?.heartbeat) {
      this.sql.exec('UPDATE monitors SET heartbeat = NULL WHERE id = ?', monitor.id);
    }
    if (!row?.started_at) {
      this.sql.exec(
        `INSERT INTO monitors (id, started_at) VALUES (?, ?)
         ON CONFLICT (id) DO UPDATE SET started_at = excluded.started_at`,
        monitor.id,
        now,
      );
    }
    let warning = result.ok ? result.warning : undefined;
    if (result.ok && monitor.method !== 'HEARTBEAT' && monitor.sslCheckEnabled && result.ssl) {
      const ssl = result.ssl;
      if (ssl.expiryDate <= now)
        result = { ok: false, error: 'Certificate has expired', latency: result.latency };
      else if (
        ssl.daysUntilExpiry <=
        (monitor.sslCheckDaysBeforeExpiry ?? DEFAULT_SSL_EXPIRY_THRESHOLD_DAYS)
      ) {
        warning = {
          text: `Certificate expires on ${new Date(ssl.expiryDate * 1000).toISOString().slice(0, 10)} (${ssl.daysUntilExpiry} days remaining)`,
          expiryDate: ssl.expiryDate,
        };
      }
    }
    const warningJson = warning ? JSON.stringify(warning) : null;
    if (monitor.method !== 'HEARTBEAT' && warningJson !== (row?.warning ?? null))
      this.sql.exec('UPDATE monitors SET warning = ? WHERE id = ?', warningJson, monitor.id);
    warnings.set(monitor.id, warning);
    const streak = this.updateStreak(monitor.id, row, {
      type: result.ok ? 'passed' : 'failed',
      now,
      heartbeat: monitor.method === 'HEARTBEAT',
      hasOpenIncident: open.has(monitor.id),
      threshold: monitor.method === 'HEARTBEAT' ? 1 : (monitor.downAfterChecks ?? 1),
    });
    return streak.apply
      ? this.incidents.apply(monitor.id, result, open.get(monitor.id), now, streak.first)
      : undefined;
  }

  private updateStreak(id: string, row: MonitorRow | undefined, event: FailureStreakEvent) {
    const streak = stepFailureStreak(
      row && row.failure_count > 0
        ? {
            state: FailureStreakState.Counting,
            count: row.failure_count,
            first: row.first_failure_at ?? event.now,
          }
        : { state: FailureStreakState.Clear },
      event,
    );
    if (streak.write) {
      this.sql.exec(
        'UPDATE monitors SET failure_count = ?, first_failure_at = ? WHERE id = ?',
        streak.next.state === FailureStreakState.Counting ? streak.next.count : 0,
        streak.next.state === FailureStreakState.Counting ? streak.next.first : null,
        id,
      );
    }
    return streak;
  }

  private storeSubscriberSettings(value: string, page: RecordPage, now: number): void {
    const [stored] = this.sql.exec<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'subscriber_settings'",
    );
    const unchanged = stored?.value === value;
    if (!unchanged) {
      setMeta(this.sql, 'subscriber_settings', value);
      this.subscriberSettingsVersion++;
    }
    if (page.subscribers && page.visibility !== 'private')
      this.ctx.waitUntil(this.scheduleSubscriberAlarm(now, unchanged));
  }

  private enqueueAlerts(
    alerts: Alert[],
    updates: IncidentUpdate[],
    open: ReturnType<Incidents['open']>,
    monitors: Monitor[],
    now: number,
    run: number,
    policy?: AlertPolicy,
  ): void {
    const enqueue = (event: Alert) => {
      if (this.subscribers.enqueue(event, monitors, now)) {
        this.ctx.waitUntil(this.scheduleSubscriberAlarm(now));
      }
    };
    for (const event of alerts) enqueue(event);
    for (const update of updates) {
      if (update.changeType !== 'up' || policy?.skipIds.includes(update.monitorId)) continue;
      const closed = open.get(update.monitorId);
      if (closed?.alert.subscriberNotified && closed.alert.state !== 'sent') {
        enqueue(
          recoveryAlert(
            update.monitorId,
            closed.id,
            closed.reopenedAt,
            run,
            update.incidentStartTime,
            closed.upSince ?? update.checkedAt ?? now,
          ),
        );
      }
    }
  }

  subscribe(email: string, now: number, maxSubscribers = defaultMaxSubscribers()): boolean {
    const added = this.subscribers.subscribe(email, now, maxSubscribers);
    if (added) this.ctx.waitUntil(this.scheduleSubscriberAlarm(now));
    return added;
  }

  confirmSubscriber(email: string, generation: string, now: number): boolean {
    return this.subscribers.confirm(email, generation, now);
  }

  unsubscribe(email: string): void {
    this.subscribers.unsubscribe(email);
  }

  subscriberCount(): number {
    return this.subscribers.count();
  }

  private async scheduleSubscriberAlarm(now: number, repair = false): Promise<void> {
    const version = repair ? this.subscriberWakeVersion : ++this.subscriberWakeVersion;
    const settings = this.subscriberSettingsVersion;
    const alarm = await this.ctx.storage.getAlarm();
    if (version !== this.subscriberWakeVersion || settings !== this.subscriberSettingsVersion)
      return;
    if (repair) {
      if (alarm !== null || this.subscriberDrain || !this.subscribers.hasQueuedMail()) return;
      this.subscriberWakeVersion++;
    }
    if (alarm === null || alarm > now * 1000) await this.ctx.storage.setAlarm(now * 1000);
  }

  private async runSubscriberDrain(drain: () => Promise<void>): Promise<void> {
    // Only the owner reports its failure. Waiters still need to run their own drain.
    while (this.subscriberDrain) await Promise.allSettled([this.subscriberDrain]);
    const active = drain();
    this.subscriberDrain = active;
    try {
      await active;
    } finally {
      this.subscriberDrain = undefined;
    }
  }

  async drainSubscriberOutbox(
    settings: SubscriberSettings,
    monitors: Monitor[],
    now: number,
  ): Promise<void> {
    await this.runSubscriberDrain(() =>
      drainSubscribers(
        this.subscribers,
        this.sql,
        this.ctx.storage,
        settings,
        monitors,
        this.env,
        () => now,
      ),
    );
  }

  override async alarm(): Promise<void> {
    await this.runSubscriberDrain(async () => {
      const [stored] = this.sql.exec<{ value: string }>(
        "SELECT value FROM meta WHERE key = 'subscriber_settings'",
      );
      if (!stored) return;
      const settings = subscriberAlarmSchema.parse(parseJson(stored.value));
      if (!settings.subscribers || settings.visibility === 'private') return;
      const version = this.subscriberSettingsVersion;
      const wake = this.subscriberWakeVersion;
      const current = () => version === this.subscriberSettingsVersion;
      const ownsAlarm = () => current() && wake === this.subscriberWakeVersion;
      await drainSubscribers(
        this.subscribers,
        this.sql,
        {
          setAlarm: async (at) => {
            if (ownsAlarm()) await this.ctx.storage.setAlarm(at);
          },
          deleteAlarm: async () => {
            if (ownsAlarm()) await this.ctx.storage.deleteAlarm();
          },
        },
        settings.subscribers,
        settings.monitors,
        this.env,
        () => Math.floor(Date.now() / 1000),
        fetch,
        current,
      );
    });
  }

  confirmAlerts(outcomes: AlertOutcome[], callbackClaim?: number): void {
    this.sql.transaction(() => {
      this.alerts.record(outcomes);
      if (callbackClaim !== undefined) confirmCallbacks(this.sql, callbackClaim);
    });
  }

  /** Pings update the live phase. Only check runs change incidents and misses. */
  ping(
    monitor: HeartbeatMonitor,
    kind: PingKind,
    now: number,
    message?: string,
    exitCode?: number,
  ): void {
    this.sql.transaction(() => {
      const [row] = this.sql.exec<MonitorRow>(
        'SELECT id, started_at, heartbeat FROM monitors WHERE id = ?',
        monitor.id,
      );
      const stored = readHeartbeat(row);
      const signal = applyPing(
        monitor,
        parseHeartbeatSignal(stored ?? {}) ?? {},
        kind,
        now,
        message,
        exitCode,
      );
      const heartbeat: HeartbeatState = {
        ...evaluateHeartbeat(monitor, signal, now).heartbeat,
        ...(stored?.misses && { misses: stored.misses }),
      };
      this.writeHeartbeat(monitor.id, JSON.stringify(heartbeat));
    });
  }

  private writeHeartbeat(monitorId: string, heartbeat: string): void {
    this.sql.exec(
      `INSERT INTO monitors (id, heartbeat) VALUES (?, ?)
       ON CONFLICT (id) DO UPDATE SET heartbeat = excluded.heartbeat, warning = NULL`,
      monitorId,
      heartbeat,
    );
  }

  ackIncident(monitorId: string, by: string): boolean {
    this.revision = crypto.randomUUID();
    return this.incidents.ack(monitorId, by, Math.floor(Date.now() / 1000));
  }

  view(): HubView {
    const [meta] = this.sql.exec<{ value: string; latest: string }>(
      "SELECT value, latest FROM meta WHERE key = 'last_update'",
    );
    const incidents = this.incidents.byMonitor();
    const latest = parseLatest(meta?.latest ?? null);

    const monitors: Record<string, MonitorView> = {};
    for (const row of this.sql.exec<MonitorRow>(
      'SELECT id, started_at, heartbeat, warning FROM monitors',
    )) {
      const list = incidents.get(row.id) ?? [];
      const heartbeat = readHeartbeat(row);
      const sample = Object.prototype.hasOwnProperty.call(latest, row.id)
        ? latest[row.id]
        : undefined;
      const down = list[list.length - 1]?.end === undefined && list.length > 0;
      const warning = parseWarning(row.warning);
      monitors[row.id] = {
        status: down ? 'down' : (heartbeat?.status ?? (warning ? 'degraded' : 'up')),
        ...(warning && { warning: warning.text }),
        incidents: list,
        ...(row.started_at !== null && { startedAt: row.started_at }),
        ...(sample && { latest: sample }),
        ...(heartbeat && { heartbeat }),
      };
    }

    return {
      lastUpdate: meta ? Number(meta.value) : 0,
      monitors,
      maintenances: this.maintenances(),
      announcements: this.announcements(),
    };
  }

  /** Oldest start first. */
  maintenances(): Maintenance[] {
    return parseMaintenances(
      this.sql
        .exec<{ data: string }>('SELECT data FROM maintenances')
        .map(({ data }) => parseJson(data)),
    ).sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());
  }

  putMaintenance(maintenance: Maintenance): 204 | 400 | 409 {
    if (this.hasMaintenance(maintenance.id)) return 409;
    const [row] = this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM maintenances');
    if ((row?.count ?? 0) >= MAX_MAINTENANCES) return 400;
    this.sql.exec(
      'INSERT INTO maintenances (id, data) VALUES (?, ?)',
      maintenance.id,
      JSON.stringify(maintenance),
    );
    this.revision = crypto.randomUUID();
    return 204;
  }

  editMaintenance(maintenance: Maintenance, expected: number): 204 | 404 | 409 {
    const [row] = this.sql.exec(
      `UPDATE maintenances
       SET data = json_set(?, '$.createdAt', json_extract(data, '$.createdAt'))
       WHERE id = ? AND json_extract(data, '$.updatedAt') = ? RETURNING id`,
      JSON.stringify({ ...maintenance, updatedAt: Math.max(maintenance.updatedAt, expected + 1) }),
      maintenance.id,
      expected,
    );
    if (!row) return this.hasMaintenance(maintenance.id) ? 409 : 404;
    this.revision = crypto.randomUUID();
    return 204;
  }

  deleteMaintenance(id: string, expected?: number): 204 | 404 | 409 {
    const [row] = this.sql.exec(
      `DELETE FROM maintenances WHERE id = ?
       AND (? IS NULL OR json_extract(data, '$.updatedAt') = ?) RETURNING id`,
      id,
      expected ?? null,
      expected ?? null,
    );
    if (!row) return this.hasMaintenance(id) ? 409 : 404;
    this.revision = crypto.randomUUID();
    return 204;
  }

  private hasMaintenance(id: string): boolean {
    return this.sql.exec('SELECT 1 FROM maintenances WHERE id = ?', id).length !== 0;
  }

  announcements(): Announcement[] {
    return parseAnnouncements(
      this.sql
        .exec<{ data: string }>('SELECT data FROM announcements')
        .map(({ data }) => parseJson(data)),
    ).sort((a, b) => b.createdAt - a.createdAt);
  }

  putAnnouncement(announcement: Announcement): boolean {
    this.revision = crypto.randomUUID();
    const [existing] = this.sql.exec<{ data: string }>(
      'SELECT data FROM announcements WHERE id = ?',
      announcement.id,
    );
    if (!existing) {
      const [row] = this.sql.exec<{ count: number }>('SELECT COUNT(*) AS count FROM announcements');
      if ((row?.count ?? 0) >= MAX_ANNOUNCEMENTS) return false;
    }
    const current = existing && toStoredAnnouncement(parseJson(existing.data), { capped: false });
    if (current?.kind === 'incident') {
      announcement = {
        ...announcement,
        kind: 'incident',
        updates: current.updates ?? [],
        status:
          current.updates?.[current.updates.length - 1]?.status ??
          announcement.status ??
          'investigating',
      };
    }
    this.sql.exec(
      `INSERT INTO announcements (id, data) VALUES (?, ?)
       ON CONFLICT (id) DO UPDATE SET data = excluded.data`,
      announcement.id,
      JSON.stringify(announcement),
    );
    return true;
  }

  appendAnnouncementUpdate(
    id: string,
    input: unknown,
    edit?: { expected: number; fields: Announcement },
  ): { announcement: Announcement } | { status: 400 | 404 | 409; error: string } {
    const [row] = this.sql.exec<{ data: string }>(
      'SELECT data FROM announcements WHERE id = ?',
      id,
    );
    const current = row && toStoredAnnouncement(parseJson(row.data), { capped: false });
    if (!current) return { status: 404, error: 'Announcement not found' };
    if (edit && current.updatedAt !== edit.expected)
      return { status: 409, error: 'Announcement changed. Reload before saving.' };
    const fields = edit?.fields ?? current;
    if (current.kind === 'incident' && fields.kind !== 'incident')
      return { status: 400, error: 'Cannot remove incident history' };
    const updates = [...(current.updates ?? [])];
    const now = Math.max(Date.now(), current.updatedAt + 1);
    if (!edit || input !== undefined) {
      if (updates.length >= MAX_ANNOUNCEMENT_UPDATES)
        return {
          status: 409,
          error: `Updates must contain at most ${MAX_ANNOUNCEMENT_UPDATES} entries`,
        };
      if (!isJsonObject(input)) return { status: 400, error: 'Invalid update' };
    }
    const result = normalizeAnnouncement({
      ...fields,
      updates: isJsonObject(input)
        ? [
            ...updates,
            {
              status: input.status,
              body: input.body,
              by: input.by,
              at: new Date(now).toISOString(),
            },
          ]
        : current.updates,
    });
    if ('error' in result) return { status: 400, error: result.error };
    const announcement = { ...result.value, id, createdAt: current.createdAt, updatedAt: now };
    const data = JSON.stringify(announcement);
    if (utf8Bytes(id) + utf8Bytes(data) > ROW_BYTES)
      return { status: 400, error: 'Announcement exceeds the row size limit' };
    this.revision = crypto.randomUUID();
    this.sql.exec('UPDATE announcements SET data = ? WHERE id = ?', data, id);
    return { announcement };
  }

  deleteAnnouncement(id: string): boolean {
    this.revision = crypto.randomUUID();
    const [row] = this.sql.exec<{ id: string }>(
      'DELETE FROM announcements WHERE id = ? RETURNING id',
      id,
    );
    return row !== undefined;
  }

  /** The last 12 hours before `now`, oldest first. */
  latency(monitorId: string, now: number): LatencySample[] {
    const cutoff = now - LATENCY_RETENTION_SECONDS;
    const samples: LatencySample[] = [];
    for (const { data } of this.sql.exec<{ data: string }>(
      'SELECT data FROM latency WHERE hour >= ?',
      Math.floor(cutoff / HOUR),
    )) {
      for (const [at, run] of Object.entries(parseHour(data))) {
        const sample = Object.prototype.hasOwnProperty.call(run, monitorId)
          ? run[monitorId]
          : undefined;
        const time = Number(at);
        if (sample && time >= cutoff) samples.push({ ping: sample[0], loc: sample[1], time });
      }
    }
    return samples.sort((a, b) => a.time - b.time);
  }
}

const warningSchema = z.object({ text: z.string(), expiryDate: z.number() });

function parseWarning(data: string | null) {
  return warningSchema.safeParse(parseJson(data)).data;
}
