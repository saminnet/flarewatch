import type { Alert } from './alerts';
import type { IncidentUpdate } from './incidents';
import { setMeta, type Sql } from './sql';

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
  | { state: ReservationState.Reserved; now: number; run: number; batches: EarlyBatch[] }
  | { state: ReservationState.Consumed; now: number };

type Event =
  | { type: 'recordEarly'; now: number; run: number; batch: EarlyBatch }
  | { type: 'record'; now: number };

function step(reservation: Reservation, event: Event): Reservation {
  switch (event.type) {
    case 'recordEarly':
      if (reservation.state === ReservationState.Consumed) return reservation;
      if (reservation.state === ReservationState.Reserved)
        return { ...reservation, batches: [...reservation.batches, event.batch] };
      return {
        state: ReservationState.Reserved,
        now: event.now,
        run: event.run,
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

export class RunReservations {
  constructor(private readonly sql: Sql) {}

  read() {
    const rows = this.sql.exec<{ key: string; value: string; runs: number; latest: string }>(
      "SELECT key, value, runs, latest FROM meta WHERE key BETWEEN 'early:' AND 'last_update'",
    );
    const reservations = new Map(
      rows
        .filter(({ key }) => key.startsWith(PREFIX))
        .map(({ key, value }) => {
          // SAFETY: this module is the only writer of values under PREFIX.
          return [key.slice(PREFIX.length), JSON.parse(value) as Reservation] as const;
        }),
    );
    return {
      last: rows.find(({ key }) => key === 'last_update'),
      reservations,
    };
  }

  newerMonitors(
    reservations: ReadonlyMap<string, Reservation>,
    now: number,
    token?: string,
  ): Set<string> {
    const newer = new Set<string>();
    for (const [otherToken, row] of reservations) {
      if (otherToken !== token && row.state === ReservationState.Reserved && row.now > now) {
        for (const batch of row.batches) for (const id of batch.applied) newer.add(id);
      }
    }
    return newer;
  }

  write(token: string, reservation: Reservation, event: Event): void {
    const next = step(reservation, event);
    if (next !== reservation) setMeta(this.sql, PREFIX + token, JSON.stringify(next));
  }

  sweep(
    reservations: ReadonlyMap<string, Reservation>,
    now: number,
    last?: { value: string },
  ): void {
    const lastCompleted = Number(last?.value ?? 0);
    const expired: string[] = [];
    for (const [token, row] of reservations) {
      // Same-second RPCs still need the token marker: the timestamp guard won't reject them.
      if (
        row.state !== ReservationState.Absent &&
        (row.now <= now - TTL_SECONDS ||
          (row.state === ReservationState.Consumed && row.now < lastCompleted))
      ) {
        expired.push(PREFIX + token);
        if (expired.length === 100) break;
      }
    }
    if (expired.length > 0)
      this.sql.exec(
        'DELETE FROM meta WHERE key IN (SELECT value FROM json_each(?))',
        JSON.stringify(expired),
      );
  }
}
