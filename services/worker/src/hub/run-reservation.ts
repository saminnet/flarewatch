import { isJsonObject } from '@flarewatch/shared';
import type { Alert } from './alerts';
import type { IncidentUpdate } from './incidents';
import { ROW_BYTES, utf8Bytes, setMeta, type Sql } from './sql';

export const MAX_EARLY_RECORDS = 2;

export enum ReservationState {
  Absent = 'absent',
  Reserved = 'reserved',
  Consumed = 'consumed',
}

export interface EarlyBatch {
  id: number;
  applied: string[];
  alerts: Alert[];
  updates: IncidentUpdate[];
}

type Reservation =
  | { state: ReservationState.Absent }
  | {
      state: ReservationState.Reserved;
      now: number;
      startedMs?: number;
      run: number;
      batches: EarlyBatch[];
    }
  | { state: ReservationState.Consumed; now: number };

type Event =
  | { type: 'takeCallbacks' }
  | { type: 'recordEarly'; now: number; startedMs?: number; run: number; batch: EarlyBatch }
  | { type: 'record'; now: number };

const isChange = (update: IncidentUpdate) => update.changeType !== 'none';

function step(reservation: Reservation, event: Event): Reservation {
  switch (event.type) {
    case 'takeCallbacks':
      if (reservation.state !== ReservationState.Reserved) return reservation;
      return {
        ...reservation,
        batches: reservation.batches.map((batch) => ({
          ...batch,
          updates: batch.updates.filter((update) => !isChange(update)),
        })),
      };
    case 'recordEarly':
      if (reservation.state === ReservationState.Consumed) return reservation;
      if (reservation.state === ReservationState.Reserved)
        return { ...reservation, batches: [...reservation.batches, event.batch] };
      return {
        state: ReservationState.Reserved,
        now: event.now,
        run: event.run,
        ...(event.startedMs !== undefined && { startedMs: event.startedMs }),
        batches: [event.batch],
      };
    case 'record':
      return reservation.state === ReservationState.Consumed
        ? reservation
        : { state: ReservationState.Consumed, now: event.now };
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

const PREFIX = 'early:';
const TTL_SECONDS = 3600;

const INLINE_BYTES = 8192;
type Meta = {
  key: string;
  value: string;
  runs: number;
  latest: string;
  markers: string;
  started_ms: number | null;
};

function orderedJson(row: Reservation): string {
  return JSON.stringify(row, (_, value: unknown) =>
    isJsonObject(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
}

function requireSameReservation(a: Reservation, b: Reservation): void {
  if (orderedJson(a) !== orderedJson(b))
    throw new Error('Conflicting early reservation: pause checks and follow docs/deploy.md');
}

// One snapshot per synchronous hub transaction. Never reuse it across RPCs.
export class RunReservations {
  readonly last: Meta | undefined;
  readonly reservations = new Map<string, Reservation>();
  private readonly inline = new Map<string, Reservation>();

  constructor(private readonly sql: Sql) {
    const rows = sql.exec<Meta>(
      "SELECT key, value, runs, latest, markers, started_ms FROM meta WHERE key BETWEEN 'early:' AND 'last_update'",
    );
    this.last = rows.find(({ key }) => key === 'last_update');
    // SAFETY: this module owns both formats and writes the same step result to each.
    const entries = JSON.parse(this.last?.markers ?? '[]') as [string, Reservation][];
    for (const [token, row] of entries) {
      const copy = this.inline.get(token);
      if (copy) requireSameReservation(copy, row);
      this.inline.set(token, row);
      this.reservations.set(token, row);
    }
    for (const { key, value } of rows) {
      if (!key.startsWith(PREFIX)) continue;
      const token = key.slice(PREFIX.length);
      // SAFETY: only this module writes the early: keys, including before migration 20.
      const row = JSON.parse(value) as Reservation;
      const copy = this.inline.get(token);
      if (copy) {
        requireSameReservation(copy, row);
        sql.exec('DELETE FROM meta WHERE key = ?', key);
      } else {
        this.reservations.set(token, row);
      }
    }
  }

  // Only for the paused downgrade build in docs/deploy.md, never on a check run.
  static prepareDowngrade(sql: Sql): void {
    sql.transaction(() => {
      const snapshot = new RunReservations(sql);
      if (
        [...snapshot.reservations.values()].some((row) => row.state !== ReservationState.Consumed)
      )
        throw new Error('Unfinished early check');
      if (sql.exec('SELECT 1 FROM callbacks LIMIT 1').length) throw new Error('Pending callbacks');
      if (sql.exec('SELECT 1 FROM subscriber_outbox LIMIT 1').length)
        throw new Error('Pending subscriber mail');
      if (sql.exec('SELECT 1 FROM expiry_alerts WHERE lease_until > 0 LIMIT 1').length)
        throw new Error('Unconfirmed expiry delivery');
      if (sql.exec("SELECT 1 FROM pending_recoveries WHERE kind='down' LIMIT 1").length)
        throw new Error('Unconfirmed alert delivery');
      // An incident can close before its down alert is confirmed.
      let after = 0;
      for (;;) {
        const page = sql.exec<{ id: number; alert: string }>(
          'SELECT id, alert FROM incidents WHERE id > ? ORDER BY id LIMIT 256',
          after,
        );
        if (page.some((row) => row.alert === 'sending'))
          throw new Error('Unconfirmed alert delivery');
        const last = page[page.length - 1];
        if (!last) break;
        after = last.id;
      }
      for (const [token, row] of snapshot.inline) setMeta(sql, PREFIX + token, JSON.stringify(row));
      if (!snapshot.inline.size) return;
      sql.exec("UPDATE meta SET markers = '[]' WHERE key = 'last_update'");
      const restored = new RunReservations(sql);
      if (restored.inline.size || restored.reservations.size !== snapshot.reservations.size)
        throw new Error('Incomplete reservation export');
    });
  }

  takeCallbacks(now: number, own?: string) {
    const pending: (IncidentUpdate & { checkedAt: number })[] = [];
    for (const [token, row] of this.reservations) {
      if (
        token === own ||
        row.state !== ReservationState.Reserved ||
        row.now > now ||
        row.now <= now - TTL_SECONDS
      )
        continue;
      const updates = row.batches.flatMap((batch) => batch.updates.filter(isChange));
      if (!updates.length) continue;
      for (const update of updates) pending.push({ ...update, checkedAt: row.now });
      this.write(token, row, { type: 'takeCallbacks' });
    }
    return pending.sort((a, b) => a.checkedAt - b.checkedAt);
  }

  stale(now: number, startedMs?: number) {
    if (!this.last) return false;
    const time = Number(this.last.value);
    return (
      now < time ||
      (now === time && (startedMs ?? now * 1000) <= (this.last.started_ms ?? time * 1000))
    );
  }

  newerMonitors(now: number, token?: string, startedMs?: number): Set<string> {
    const newer = new Set<string>();
    for (const [otherToken, row] of this.reservations) {
      if (
        otherToken !== token &&
        row.state === ReservationState.Reserved &&
        (row.now > now ||
          (row.now === now && (row.startedMs ?? now * 1000) >= (startedMs ?? now * 1000)))
      ) {
        for (const batch of row.batches) for (const id of batch.applied) newer.add(id);
      }
    }
    return newer;
  }

  write(token: string, reservation: Reservation, event: Event): void {
    const next = step(reservation, event);
    if (reservation.state === ReservationState.Absent || this.inline.has(token)) {
      this.inline.set(token, next);
    } else {
      setMeta(this.sql, PREFIX + token, JSON.stringify(next));
    }
  }

  save(
    runs = this.last?.runs ?? 0,
    value = this.last?.value ?? '0',
    latest = this.last?.latest ?? '{}',
    startedMs = this.last?.started_ms ?? null,
  ): void {
    // Reserve room for the key, timestamp, integer and SQLite record header.
    const limit = this.inline.size
      ? Math.min(INLINE_BYTES, ROW_BYTES - utf8Bytes(latest) - 128)
      : 0;
    const entries: string[] = [];
    let used = 2;
    for (const [token, row] of this.inline) {
      const entry = JSON.stringify([token, row]);
      const size = utf8Bytes(entry) + (entries.length ? 1 : 0);
      if (used + size <= limit) {
        entries.push(entry);
        used += size;
      } else {
        setMeta(this.sql, PREFIX + token, JSON.stringify(row));
      }
    }
    const markers = '[' + entries.join(',') + ']';
    if (
      this.last &&
      runs === this.last.runs &&
      value === this.last.value &&
      latest === this.last.latest &&
      startedMs === this.last.started_ms &&
      markers === this.last.markers
    )
      return;
    this.sql.exec(
      `INSERT INTO meta (key, value, runs, latest, markers,started_ms) VALUES ('last_update', ?, ?, ?, ?,?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, runs = excluded.runs,
         latest = excluded.latest, markers = excluded.markers,started_ms=excluded.started_ms`,
      value,
      runs,
      latest,
      markers,
      startedMs,
    );
  }

  sweep(now: number): void {
    const lastCompleted = Number(this.last?.value ?? 0);
    let count = 0;
    const expired: string[] = [];
    for (const [token, row] of this.reservations) {
      // Same-second RPCs still need the token marker: the timestamp guard won't reject them.
      if (
        row.state !== ReservationState.Absent &&
        (row.now <= now - TTL_SECONDS ||
          (row.state === ReservationState.Consumed && row.now < lastCompleted))
      ) {
        if (!this.inline.delete(token)) expired.push(PREFIX + token);
        if (++count === 100) break;
      }
    }
    if (expired.length > 0)
      this.sql.exec(
        'DELETE FROM meta WHERE key IN (SELECT value FROM json_each(?))',
        JSON.stringify(expired),
      );
  }
}
