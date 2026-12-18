import { ALERT_CLAIM_SECONDS } from './down-alert-lifecycle';

export const EXPIRY_RETRY_RUNS = 60;

export enum ExpiryReceiptState {
  Absent,
  Claimed,
  Legacy,
  Recorded,
  RetryWaiting,
}

export type ExpiryReceipt =
  | { state: ExpiryReceiptState.Absent }
  | { state: ExpiryReceiptState.Claimed; run: number; until: number }
  | { state: ExpiryReceiptState.Legacy | ExpiryReceiptState.Recorded; run: number }
  | { state: ExpiryReceiptState.RetryWaiting; run: number; retryRun: number };

export type ExpiryReceiptEvent =
  | { type: 'delivered' | 'refused' | 'deferred'; run: number }
  | { type: 'eligible'; run: number; now: number };

export type ExpiryRow = { run: number; retry_run: number | null; lease_until: number };
export function readExpiry(row?: ExpiryRow): ExpiryReceipt {
  if (!row) return { state: ExpiryReceiptState.Absent };
  if (row.lease_until > 0)
    return { state: ExpiryReceiptState.Claimed, run: row.run, until: row.lease_until };
  if (row.retry_run !== null)
    return { state: ExpiryReceiptState.RetryWaiting, run: row.run, retryRun: row.retry_run };
  // Zero is the migration default for pre-lease sends. Only a new acceptance writes -1.
  return {
    state: row.lease_until === 0 ? ExpiryReceiptState.Legacy : ExpiryReceiptState.Recorded,
    run: row.run,
  };
}

export function stepExpiryReceipt(current: ExpiryReceipt, event: ExpiryReceiptEvent) {
  const keep = { next: current, effect: 'none' as const };
  if (event.type === 'eligible') {
    if (
      current.state === ExpiryReceiptState.Legacy ||
      current.state === ExpiryReceiptState.Recorded ||
      (current.state === ExpiryReceiptState.Claimed && current.until > event.now) ||
      (current.state === ExpiryReceiptState.RetryWaiting && current.retryRun > event.run)
    )
      return keep;
    return {
      next: {
        state: ExpiryReceiptState.Claimed,
        run: event.run,
        until: event.now + ALERT_CLAIM_SECONDS,
      } as const,
      effect: 'claim' as const,
    };
  }
  if (
    (current.state !== ExpiryReceiptState.Claimed && current.state !== ExpiryReceiptState.Legacy) ||
    current.run !== event.run
  )
    return keep;
  switch (event.type) {
    case 'deferred':
      return { next: { state: ExpiryReceiptState.Absent } as const, effect: 'delete' as const };
    case 'refused':
      return {
        next: {
          state: ExpiryReceiptState.RetryWaiting,
          run: event.run,
          retryRun: event.run + EXPIRY_RETRY_RUNS,
        } as const,
        effect: 'wait' as const,
      };
    case 'delivered':
      return {
        next: { state: ExpiryReceiptState.Recorded, run: event.run } as const,
        effect: 'accept' as const,
      };
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}
