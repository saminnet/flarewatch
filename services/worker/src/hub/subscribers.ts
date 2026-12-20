import * as z from 'zod/mini';
import type { PageConfig } from '@flarewatch/shared';
import type { Env } from '../env';
import {
  cloudflareSender,
  resendSender,
  PermanentSubscriberError,
  SubscriberSendError,
  subscriberMessageSchema,
} from '../notifications/subscriber-sender';
import { subscriberMail } from '../notifications/subscriber-mail';
import { parseJson, setMeta } from './sql';
import type { Sql } from './sql';
import type { Alert } from './alerts';
import { isPublicMonitor, type Monitor } from '@flarewatch/shared';
import {
  readNotice,
  stepNotice,
  noticeColumns,
  NoticeState,
  type NoticeColumns,
} from './subscriber-notices';
import {
  readOutbox,
  stepOutbox,
  outboxColumns,
  OutboxStatus,
  type OutboxState,
  type OutboxColumns,
} from './subscriber-outbox';

import {
  MembershipState,
  stepMembership,
  PENDING_SECONDS,
  type Membership,
} from './subscriber-membership';
export const DEFAULT_DAILY_SEND_CAP = 90;
const MAX_CLOUDFLARE_REFUSALS = 3;

/** Half the cap, so one outage and its recovery reach the whole list within a day. */
export function defaultMaxSubscribers(dailySendCap = DEFAULT_DAILY_SEND_CAP): number {
  return Math.max(1, Math.floor(dailySendCap / 2));
}

export class Subscribers {
  constructor(private readonly sql: Sql) {}

  purge(now: number): void {
    this.sql.exec(
      "DELETE FROM subscribers WHERE state = 'pending' AND created_at <= ?",
      now - PENDING_SECONDS,
    );
    this.sql.exec(
      "DELETE FROM subscriber_outbox WHERE kind = 'confirm' AND created_at <= ?",
      now - PENDING_SECONDS,
    );
  }

  subscribe(email: string, now: number, max: number): boolean {
    return this.sql.transaction(() => {
      this.purge(now);
      const [existing] = this.sql.exec<MembershipRow>(
        `SELECT CASE WHEN state = 'pending' AND dropped.subscriber_id IS NOT NULL
                     THEN 'retryable' ELSE state END AS state, created_at, confirmed_at
         FROM subscribers LEFT JOIN dropped_confirmations AS dropped ON dropped.subscriber_id = subscribers.id
         WHERE email = ?`,
        email,
      );
      const current = readMembership(existing);
      const next = stepMembership(current, { type: 'signup', now });
      if (next === current || next.state !== MembershipState.Pending) return false;
      if (current.state === MembershipState.Retryable) {
        this.sql.exec('DELETE FROM subscribers WHERE email = ?', email);
      } else {
        const [count] = this.sql.exec<{ total: number }>(
          'SELECT COUNT(*) AS total FROM subscribers',
        );
        if ((count?.total ?? 0) >= max) return false;
      }
      const [row] = this.sql.exec<{ id: number }>(
        'INSERT INTO subscribers (email, state, created_at) VALUES (?, ?, ?) RETURNING id',
        email,
        next.state,
        next.createdAt,
      );
      this.sql.exec(
        "INSERT INTO subscriber_outbox (kind, payload, created_at) VALUES ('confirm', ?, ?)",
        JSON.stringify({ email, generation: String(row!.id) }),
        now,
      );
      return true;
    });
  }

  confirm(email: string, generation: string, now: number): boolean {
    return this.sql.transaction(() => {
      this.purge(now);
      const [row] = this.sql.exec<MembershipRow>(
        'SELECT state, created_at, confirmed_at FROM subscribers WHERE email = ? AND id = ?',
        email,
        generation,
      );
      const current = readMembership(row);
      const next = stepMembership(current, { type: 'confirm', now });
      if (next.state !== MembershipState.Confirmed) return false;
      if (next !== current) {
        this.sql.exec(
          'UPDATE subscribers SET state = ?, confirmed_at = ? WHERE email = ? AND id = ?',
          next.state,
          next.confirmedAt,
          email,
          generation,
        );
        this.sql.exec('DELETE FROM dropped_confirmations WHERE subscriber_id = ?', generation);
      }
      return true;
    });
  }

  unsubscribe(email: string): void {
    this.sql.exec('DELETE FROM subscribers WHERE email = ?', email);
  }

  hasQueuedMail(): boolean {
    return this.sql.exec('SELECT 1 FROM subscriber_outbox LIMIT 1').length > 0;
  }

  count(): number {
    return (
      this.sql.exec<{ total: number }>(
        "SELECT COUNT(*) AS total FROM subscribers WHERE state = 'confirmed'",
      )[0]?.total ?? 0
    );
  }

  list(after: number, at: number, limit: number): { id: number; email: string }[] {
    return this.sql.exec<{ id: number; email: string }>(
      "SELECT id, email FROM subscribers WHERE state = 'confirmed' AND id > ? AND confirmed_at <= ? ORDER BY id LIMIT ?",
      after,
      at,
      limit,
    );
  }

  enqueue(alert: Alert, monitors: Monitor[], now: number): boolean {
    if (alert.kind !== 'down' && alert.kind !== 'recovered') return false;
    const monitor = monitors.find(({ id }) => id === alert.monitorId);
    if (!monitor || !isPublicMonitor(monitor)) return false;
    const row = this.notice(alert.incident);
    if (!row) return false;
    const state = readNotice(row);
    const next = stepNotice(
      state,
      alert.kind === 'down' ? 'down notice sent' : 'recovery notice sent',
    );
    if (next === state) return false;
    const [queued] = this.sql.exec<{ id: number }>(
      'INSERT INTO subscriber_outbox (kind, monitor_id, incident_id, payload, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
      alert.kind,
      monitor.id,
      alert.incident,
      JSON.stringify({
        name: monitor.name,
        start: alert.incidentStartTime,
        at: alert.at ?? now,
      }),
      now,
    );
    this.writeNotice(
      alert.incident,
      next,
      alert.kind === 'down' ? queued!.id : row.subscriber_down_id,
    );
    return true;
  }

  retireDown(incident: number): void {
    const row = this.notice(incident);
    if (!row) return;
    const state = readNotice(row);
    const next = stepNotice(state, 'recovery suppressed');
    if (next === state) return;
    // Older incidents have no queue ID. Retire the last down before a reopen resets the notice.
    const downId =
      row.subscriber_down_id ||
      this.sql.exec<{ id: number }>(
        "SELECT id FROM subscriber_outbox WHERE (kind = 'confirm') = 0 AND incident_id = ? AND kind = 'down' ORDER BY id DESC LIMIT 1",
        incident,
      )[0]?.id;
    if (downId) this.sql.exec('DELETE FROM subscriber_outbox WHERE id = ?', downId);
    this.writeNotice(incident, next, 0);
  }

  private notice(incident: number) {
    return this.sql.exec<NoticeColumns & { subscriber_down_id: number }>(
      'SELECT subscriber_notified, subscriber_recovered, subscriber_down_id FROM incidents WHERE id = ?',
      incident,
    )[0];
  }

  private writeNotice(incident: number, next: NoticeState, downId: number) {
    const columns = noticeColumns(next);
    this.sql.exec(
      'UPDATE incidents SET subscriber_notified = ?, subscriber_recovered = ?, subscriber_down_id = ? WHERE id = ?',
      columns.subscriber_notified,
      columns.subscriber_recovered,
      downId,
      incident,
    );
  }
}

export type SubscriberSettings = NonNullable<PageConfig['subscribers']>;

export const subscriberAlarmSchema = z.object({
  subscribers: z.optional(
    z.object({
      from: z.string(),
      provider: z.exactOptional(z.enum(['resend', 'cloudflare'])),
      dailySendCap: z.exactOptional(z.number()),
      maxSubscribers: z.exactOptional(z.number()),
    }),
  ),
  visibility: z.optional(z.enum(['public', 'private'])),
  monitors: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      private: z.exactOptional(z.boolean()),
      dependsOn: z.exactOptional(z.array(z.string())),
    }),
  ),
});

type OutboxRow = OutboxColumns & {
  id: number;
  kind: string;
  monitor_id: string | null;
  incident_id: number | null;
  payload: string;
  created_at: number;
};

const payloadSchema = z.object({
  email: z.optional(z.string()),
  generation: z.optional(z.string()),
  name: z.optional(z.string()),
  start: z.optional(z.number()),
  at: z.optional(z.number()),
});

export async function drainSubscribers(
  subscribers: Subscribers,
  sql: Sql,
  storage: Pick<DurableObjectStorage, 'setAlarm' | 'deleteAlarm'>,
  settings: SubscriberSettings,
  monitors: Pick<Monitor, 'id' | 'private'>[],
  env: Env,
  clock: () => number,
  fetcher: typeof fetch = fetch,
  current = () => true,
): Promise<void> {
  const cloudflare = settings.provider === 'cloudflare';
  const sender = cloudflare
    ? env.SUBSCRIBER_EMAIL && cloudflareSender(env.SUBSCRIBER_EMAIL)
    : env.RESEND_API_KEY && resendSender(env.RESEND_API_KEY, fetcher);
  const startedAt = clock();
  await storage.setAlarm((startedAt + 3600) * 1000);
  if (!current()) return;
  subscribers.purge(startedAt);
  drain: for (let request = 0; current() && request < 10; request++) {
    const now = clock();
    const day = Math.floor(now / PENDING_SECONDS);
    const tomorrow = (day + 1) * PENDING_SECONDS;
    const [row] = sql.exec<OutboxRow>(
      "SELECT * FROM subscriber_outbox ORDER BY kind = 'confirm', id LIMIT 1",
    );
    if (!row) {
      const [pending] = sql.exec<{ at: number | null }>(
        "SELECT MIN(created_at) AS at FROM subscribers WHERE state = 'pending'",
      );
      if (pending?.at !== null && pending?.at !== undefined)
        await storage.setAlarm((pending.at + PENDING_SECONDS) * 1000);
      else await storage.deleteAlarm();
      return;
    }
    const payload = payloadSchema.parse(parseJson(row.payload));
    if (row.kind === 'down' && row.sent_to === 0 && row.batch_index === 0 && row.batch === null) {
      const removed = sql.transaction(() => {
        // A recovery row always follows its down row, so the delivery index serves this range
        // and the outbox needs no second index, which would cost a row written per notice.
        const [partner] = sql.exec<{ id: number }>(
          "SELECT id FROM subscriber_outbox WHERE (kind = 'confirm') = 0 AND id > ? AND incident_id = ? AND kind = 'recovered' AND sent_to = 0 AND batch_index = 0 AND batch IS NULL LIMIT 1",
          row.id,
          row.incident_id,
        );
        if (!partner) return false;
        sql.exec('DELETE FROM subscriber_outbox WHERE id IN (?, ?)', row.id, partner.id);
        return true;
      });
      if (removed) {
        request--;
        continue;
      }
    }
    if (!sender || !env.SUBSCRIBER_SECRET || !env.PUBLIC_ORIGIN) {
      await storage.setAlarm((now + 3600) * 1000);
      return;
    }
    let state = readOutbox(row);
    if (
      row.kind !== 'confirm' &&
      !monitors.some((monitor) => monitor.id === row.monitor_id && isPublicMonitor(monitor))
    ) {
      writeOutbox(sql, row.id, stepOutbox(state, { type: 'row finished' }));
      continue;
    }
    const [meta] = sql.exec<{ value: string }>(
      "SELECT value FROM meta WHERE key = 'subscriber_sends'",
    );
    const quota = quotaSchema.safeParse(parseJson(meta?.value ?? null)).data;
    const used = quota?.day === day ? quota.count : 0;
    const exhausted = quota?.day === day && quota.exhausted === true;
    const cap = settings.dailySendCap ?? DEFAULT_DAILY_SEND_CAP;
    // Signups can come from anyone, so they never use the half of the day's mail kept for incidents.
    const limit = row.kind === 'confirm' ? Math.ceil(cap / 2) : cap;
    const available = Math.max(0, limit - used);
    let batch = state.batch;
    if (exhausted) {
      await storage.setAlarm(tomorrow * 1000);
      return;
    }
    if (!batch) {
      if (available === 0) {
        await storage.setAlarm(tomorrow * 1000);
        return;
      }
      let recipients: { id: number; email: string }[];
      if (row.kind === 'confirm') {
        recipients = sql.exec<{ id: number; email: string }>(
          "SELECT id, email FROM subscribers WHERE email = ? AND id = ? AND state = 'pending'",
          payload.email ?? '',
          payload.generation ?? '',
        );
      } else {
        recipients = subscribers.list(
          state.sentTo,
          row.created_at,
          Math.min(sender.maxPerBatch, available),
        );
      }
      if (recipients.length === 0) {
        writeOutbox(sql, row.id, stepOutbox(state, { type: 'row finished' }));
        continue;
      }
      const messages = await Promise.all(
        recipients.map(({ email }) =>
          subscriberMail(settings.from, env.PUBLIC_ORIGIN!, env.SUBSCRIBER_SECRET!, email, {
            ...payload,
            kind: row.kind,
          }),
        ),
      );
      if (!current()) return;
      batch = {
        sent: 0,
        body: JSON.stringify(messages),
        lastId: recipients[recipients.length - 1]!.id,
        size: messages.length,
        preparedAt: cloudflare ? now : null,
        day,
      };
      state = stepOutbox(state, { type: 'batch built', batch });
      if (cloudflare) writeOutbox(sql, row.id, state);
    }
    // Confirmations can yield to incident mail, so the two queues have separate heads.
    const cursorKey =
      row.kind === 'confirm' ? 'subscriber_confirm_cursor' : 'subscriber_alert_cursor';
    if (cloudflare) {
      const [progress] = sql.exec<{ sent: number }>(
        "SELECT json_extract(value,'$.sent') AS sent FROM meta WHERE key=? AND json_extract(value,'$.id')=? AND json_extract(value,'$.batch')=?",
        cursorKey,
        row.id,
        state.batchIndex,
      );
      while (batch.sent < (progress?.sent ?? 0)) {
        state = stepOutbox(state, { type: 'advance recipient' });
        batch = state.batch!;
      }
    }
    // Arm the next attempt before network I/O, including a process death or exhausted platform retries.
    const checkpointAttempts = state.attempts;
    await storage.setAlarm(
      (now + Math.min(3600, 30 * 2 ** Math.min(checkpointAttempts, 7))) * 1000,
    );
    if (!current()) return;
    let spent = used;
    const previous = batch.preparedAt;
    try {
      const messages = z.array(subscriberMessageSchema).parse(parseJson(batch.body));
      const key = `subscribers/${subscriberInstallId(sql)}/${row.id}/${state.batchIndex}`;
      // Subscriber ids never repeat. A new signup cannot fall inside a frozen batch.
      const consent = (to: string[], lastId: number) => {
        if (to.length !== 1) return false;
        const email = to[0]!;
        return row.kind === 'confirm'
          ? sql.exec(
              "SELECT 1 FROM subscribers WHERE email=? AND id=? AND state='pending' AND created_at>?",
              email,
              lastId,
              clock() - PENDING_SECONDS,
            ).length > 0
          : sql.exec(
              "SELECT 1 FROM subscribers WHERE email=? AND id>? AND id<=? AND state='confirmed' AND confirmed_at<=?",
              email,
              row.sent_to,
              lastId,
              row.created_at,
            ).length > 0;
      };
      if (cloudflare) {
        while (batch.sent < messages.length) {
          const sendNow = clock();
          if (Math.floor(sendNow / PENDING_SECONDS) !== day) {
            await storage.setAlarm((sendNow + 30) * 1000);
            return;
          }
          if (spent >= limit) {
            await storage.setAlarm(tomorrow * 1000);
            return;
          }
          const message = messages[batch.sent]!;
          const submit = consent(message.to, batch.lastId);
          if (submit) {
            // Reserve quota, not progress. A missing reply can still mean the provider sent mail.
            setMeta(sql, 'subscriber_sends', JSON.stringify({ day, count: spent + 1 }));
            try {
              await sender.send([message], key);
              spent++;
            } catch (error) {
              if (error instanceof SubscriberSendError || error instanceof PermanentSubscriberError)
                throw error;
              spent++;
              state = stepOutbox(state, { type: 'recipient refused' });
              if ((state.batch?.refusals ?? 0) < MAX_CLOUDFLARE_REFUSALS) {
                writeOutbox(sql, row.id, state);
                if (state.attempts - 1 < checkpointAttempts)
                  await storage.setAlarm((sendNow + 30) * 1000);
                console.error('Subscriber send failed', { event: row.id, cause: String(error) });
                return;
              }
              console.error('Subscriber recipient skipped after repeated refusals', {
                event: row.id,
                batch: state.batchIndex,
                recipient: batch.sent,
              });
              if (row.kind === 'confirm') {
                dropRow(sql, row, state, batch.lastId);
                continue drain;
              }
            }
          }
          const advanced = stepOutbox(state, { type: 'advance recipient' });
          const receipt = { id: row.id, batch: state.batchIndex, sent: advanced.batch!.sent };
          setMeta(sql, cursorKey, JSON.stringify(receipt));
          state = advanced;
          batch = state.batch!;
          if (!current()) return;
        }
      } else {
        const lastId = batch.lastId;
        const active = messages.filter((message) => consent(message.to, lastId));
        if (!active.length) {
          finishBatch(sql, row, state);
          continue;
        }
        if (active.length !== messages.length) {
          const body = JSON.stringify(active);
          const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
          if (!current()) return;
          const suffix = Array.from(new Uint8Array(digest), (byte) =>
            byte.toString(16).padStart(2, '0'),
          ).join('');
          state = stepOutbox(state, {
            type: 'recipients changed',
            body,
            size: active.length,
            key: key + '/' + suffix,
          });
          writeOutbox(sql, row.id, state);
          continue;
        }
        const sendNow = clock();
        if (Math.floor(sendNow / PENDING_SECONDS) !== day) return;
        if (previous !== null && sendNow - previous >= 23 * 3600) {
          dropBatch(sql, row, state, lastId);
          console.error('Expired ambiguous subscriber batch', {
            event: row.id,
            batch: state.batchIndex,
          });
          continue;
        }
        if (state.status === OutboxStatus.Prepared || batch.day !== day) {
          if (batch.size > limit) {
            dropBatch(sql, row, state, lastId);
            console.error('Subscriber batch larger than the daily cap skipped', {
              event: row.id,
              batch: state.batchIndex,
              size: batch.size,
              cap: limit,
            });
            continue;
          }
          if (available < batch.size) {
            writeOutbox(sql, row.id, state);
            await storage.setAlarm(tomorrow * 1000);
            return;
          }
          const reserved = stepOutbox(state, { type: 'reserve', day, now: sendNow });
          saveBatch(sql, row.id, reserved, day, used + batch.size);
          state = reserved;
        }
        await sender.send(active, batch.key ?? key);
      }
      finishBatch(sql, row, state);
    } catch (error) {
      if (error instanceof SubscriberSendError && error.action === 'skip batch') {
        dropBatch(sql, row, state, batch.lastId);
        console.error('Subscriber batch skipped', { event: row.id, cause: String(error) });
        continue;
      }
      if (error instanceof SubscriberSendError && error.action === 'next day') {
        sql.transaction(() => {
          setMeta(sql, 'subscriber_sends', JSON.stringify({ day, count: spent, exhausted: true }));
          writeOutbox(
            sql,
            row.id,
            stepOutbox(
              state,
              cloudflare ? { type: 'batch failed' } : { type: 'batch deferred', previous },
            ),
          );
        });
        await storage.setAlarm(tomorrow * 1000);
        console.error('Subscriber send failed', { event: row.id, cause: String(error) });
        return;
      }
      if (
        cloudflare &&
        (error instanceof SubscriberSendError || error instanceof PermanentSubscriberError)
      )
        setMeta(sql, 'subscriber_sends', JSON.stringify({ day, count: spent }));
      if (error instanceof PermanentSubscriberError) {
        dropRow(sql, row, state, batch.lastId);
        console.error('Permanent subscriber send failure', { event: row.id, cause: String(error) });
        continue;
      }
      writeOutbox(sql, row.id, stepOutbox(state, { type: 'batch failed' }));
      if (cloudflare && state.attempts < checkpointAttempts)
        await storage.setAlarm((clock() + 30) * 1000);
      console.error('Subscriber send failed', { event: row.id, cause: String(error) });
      return;
    }
  }
  await storage.setAlarm((clock() + 30) * 1000);
}

function dropBatch(sql: Sql, row: OutboxRow, state: OutboxState, lastId: number): void {
  if (row.kind === 'confirm') dropRow(sql, row, state, lastId);
  else finishBatch(sql, row, state);
}

function dropRow(sql: Sql, row: OutboxRow, state: OutboxState, subscriberId: number): void {
  sql.transaction(() => {
    if (row.kind === 'confirm') {
      sql.exec(
        `INSERT INTO dropped_confirmations (subscriber_id)
         SELECT id FROM subscribers WHERE id = ? AND state = 'pending'`,
        subscriberId,
      );
    }
    writeOutbox(sql, row.id, stepOutbox(state, { type: 'row finished' }));
  });
}

const quotaSchema = z.object({
  day: z.number(),
  count: z.number(),
  exhausted: z.optional(z.boolean()),
});

/** Saves the batch with the day's send count, which already includes this batch's share. */
function saveBatch(sql: Sql, id: number, state: OutboxState, day: number, count: number): void {
  if (state.status !== OutboxStatus.Sending) return;
  sql.transaction(() => {
    setMeta(sql, 'subscriber_sends', JSON.stringify({ day, count }));
    writeOutbox(sql, id, state);
  });
}

function writeOutbox(sql: Sql, id: number, state: OutboxState): void {
  if (state.status === OutboxStatus.Finished) {
    sql.exec('DELETE FROM subscriber_outbox WHERE id = ?', id);
    return;
  }
  const columns = outboxColumns(state);
  sql.exec(
    'UPDATE subscriber_outbox SET sent_to = ?, batch_index = ?, batch = ?, attempts = ? WHERE id = ?',
    columns.sent_to,
    columns.batch_index,
    columns.batch,
    columns.attempts,
    id,
  );
}

function subscriberInstallId(sql: Sql): string {
  const [install] = sql.exec<{ value: string }>(
    "SELECT value FROM meta WHERE key = 'subscriber_install_id'",
  );
  if (install) return install.value;
  const installId = crypto.randomUUID();
  setMeta(sql, 'subscriber_install_id', installId);
  return installId;
}

function finishBatch(sql: Sql, row: OutboxRow, state: OutboxState): void {
  writeOutbox(
    sql,
    row.id,
    stepOutbox(state, { type: row.kind === 'confirm' ? 'row finished' : 'batch sent' }),
  );
}

type MembershipRow = {
  state: MembershipState.Pending | MembershipState.Retryable | MembershipState.Confirmed;
  created_at: number;
  confirmed_at: number | null;
};

function readMembership(row: MembershipRow | undefined): Membership {
  if (!row) return { state: MembershipState.Absent };
  return row.state !== MembershipState.Confirmed
    ? { state: row.state, createdAt: row.created_at }
    : { state: row.state, confirmedAt: row.confirmed_at! };
}
