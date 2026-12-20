import * as z from 'zod/mini';
import { parseJson } from './sql';

const batchSchema = z.object({
  sent: z.number(),
  refusals: z.optional(z.number()),
  body: z.string(),
  lastId: z.number(),
  size: z.number(),
  // Null means the provider cannot have accepted this body. A timestamp starts the retry window.
  preparedAt: z.nullable(z.number()),
  key: z.optional(z.string()),
  day: z.number(),
});
type Batch = z.infer<typeof batchSchema>;

export enum OutboxStatus {
  Waiting = 'waiting',
  Prepared = 'prepared',
  Sending = 'sending',
  Finished = 'finished',
}

type Cursor = { sentTo: number; batchIndex: number; attempts: number };
export type OutboxState = Cursor &
  (
    | { status: OutboxStatus.Waiting; batch: null }
    | { status: OutboxStatus.Prepared | OutboxStatus.Sending; batch: Batch }
    | { status: OutboxStatus.Finished; batch: null }
  );
export type OutboxEvent =
  | { type: 'batch built'; batch: Batch }
  | { type: 'advance recipient' }
  | { type: 'recipient refused' }
  | { type: 'recipients changed'; body: string; size: number; key: string }
  | { type: 'reserve'; day: number; now: number }
  | { type: 'batch sent' }
  | { type: 'batch deferred'; previous: number | null }
  | { type: 'batch failed' }
  | { type: 'row finished' };

function batchStatus(batch: Batch) {
  return batch.preparedAt === null ? OutboxStatus.Prepared : OutboxStatus.Sending;
}

export function stepOutbox(state: OutboxState, event: OutboxEvent): OutboxState {
  if (state.status === OutboxStatus.Finished) return state;
  switch (event.type) {
    case 'row finished':
      return { ...state, status: OutboxStatus.Finished, batch: null };
    case 'batch built':
      return state.status === OutboxStatus.Waiting
        ? { ...state, status: batchStatus(event.batch), batch: event.batch }
        : state;
    case 'advance recipient': {
      if (!state.batch) return state;
      const { refusals: _refusals, ...batch } = state.batch;
      return { ...state, attempts: 0, batch: { ...batch, sent: batch.sent + 1 } };
    }
    case 'recipient refused':
      return state.batch
        ? {
            ...state,
            attempts: state.attempts + 1,
            batch: { ...state.batch, refusals: (state.batch.refusals ?? 0) + 1 },
          }
        : state;
    case 'recipients changed':
      return state.batch
        ? {
            ...state,
            status: OutboxStatus.Prepared,
            attempts: 0,
            batch: {
              ...state.batch,
              body: event.body,
              key: event.key,
              size: event.size,
              sent: 0,
              preparedAt: null,
            },
          }
        : state;
    case 'reserve':
      return state.batch
        ? {
            ...state,
            status: OutboxStatus.Sending,
            batch: {
              ...state.batch,
              day: event.day,
              preparedAt: state.batch.preparedAt ?? event.now,
            },
          }
        : state;
    case 'batch deferred':
      return state.status === OutboxStatus.Sending
        ? {
            ...state,
            status: event.previous === null ? OutboxStatus.Prepared : OutboxStatus.Sending,
            batch: { ...state.batch, preparedAt: event.previous },
            attempts: state.attempts + 1,
          }
        : state;
    case 'batch failed':
      return state.status === OutboxStatus.Sending
        ? { ...state, attempts: state.attempts + 1 }
        : state;
    case 'batch sent':
      return state.batch
        ? {
            status: OutboxStatus.Waiting,
            sentTo: state.batch.lastId,
            batchIndex: state.batchIndex + 1,
            batch: null,
            attempts: 0,
          }
        : state;
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
}

export type OutboxColumns = {
  sent_to: number;
  batch_index: number;
  batch: string | null;
  attempts: number;
};

export function readOutbox(row: OutboxColumns): OutboxState {
  const cursor = { sentTo: row.sent_to, batchIndex: row.batch_index, attempts: row.attempts };
  if (row.batch === null) return { ...cursor, status: OutboxStatus.Waiting, batch: null };
  const batch = batchSchema.parse(parseJson(row.batch));
  return { ...cursor, status: batchStatus(batch), batch };
}

export function outboxColumns(state: OutboxState): OutboxColumns {
  return {
    sent_to: state.sentTo,
    batch_index: state.batchIndex,
    batch: state.batch === null ? null : JSON.stringify(state.batch),
    attempts: state.attempts,
  };
}
