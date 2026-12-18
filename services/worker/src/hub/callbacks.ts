import { ALERT_CLAIM_SECONDS } from './down-alert-lifecycle';
import type { IncidentUpdate } from './incidents';
import { setMeta, type Sql } from './sql';

enum State {
  Ready,
  Claimed,
}
type Lease =
  | { state: State.Ready }
  | { state: State.Claimed; through: number; owner: number; at: number };
type Event =
  | { type: 'claim'; owner: number; through: number; at: number }
  | { type: 'confirm'; owner: number };

function step(current: Lease, event: Event): Lease {
  switch (event.type) {
    case 'claim':
      if (current.state === State.Claimed && event.at - current.at < ALERT_CLAIM_SECONDS)
        return current;
      return { state: State.Claimed, owner: event.owner, at: event.at, through: event.through };
    case 'confirm':
      return current.state === State.Claimed && current.owner === event.owner
        ? { state: State.Ready }
        : current;
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

function read(sql: Sql): Lease {
  const [row] = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key='callback_claim'");
  // SAFETY: only claimCallbacks writes the lease.
  return row ? (JSON.parse(row.value) as Lease) : { state: State.Ready };
}

export function enqueueCallbacks(sql: Sql, updates: IncidentUpdate[], now: number) {
  for (const update of updates) {
    if (update.changeType === 'none') continue;
    sql.exec(
      'INSERT INTO callbacks (data) VALUES (?)',
      JSON.stringify({ checkedAt: now, ...update }),
    );
  }
}

export function claimCallbacks(sql: Sql, owner: number, at: number, changes: IncidentUpdate[]) {
  enqueueCallbacks(sql, changes, at);
  const samples = changes.filter((update) => !update.isUp && update.changeType === 'none');
  const rows = sql.exec<{ id: number; data: string }>(
    'SELECT id,data FROM callbacks ORDER BY id LIMIT 100',
  );
  const last = rows[rows.length - 1];
  if (!last) return { updates: samples };
  const current = read(sql);
  const next = step(current, { type: 'claim', owner, at, through: last.id });
  if (next === current) return { updates: samples };
  setMeta(sql, 'callback_claim', JSON.stringify(next));
  // SAFETY: enqueueCallbacks stores one IncidentUpdate per row.
  return {
    updates: [...rows.map((row) => JSON.parse(row.data) as IncidentUpdate), ...samples],
    callbackClaim: owner,
  };
}

export function confirmCallbacks(sql: Sql, owner: number) {
  const current = read(sql);
  if (
    current.state !== State.Claimed ||
    step(current, { type: 'confirm', owner }).state !== State.Ready
  )
    return;
  sql.exec('DELETE FROM callbacks WHERE id<=?', current.through);
  sql.exec("DELETE FROM meta WHERE key='callback_claim'");
}
