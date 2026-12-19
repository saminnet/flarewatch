import * as z from 'zod/mini';
import type { CheckResultWithLocation } from './types';
import type { HeartbeatSchedule, ScheduleFields } from './schedule';

export function asTypeGuard<T>(
  schema: z.ZodMiniType<SchemaOutput<T>>,
): (value: unknown) => value is T {
  return (value): value is T => schema.safeParse(value).success;
}

type Prev = [never, 0, 1, 2, 3];

/**
 * zod types every optional key as `T | undefined`, which the exact-optional types in types.ts do
 * not. Loosening a target type this way keeps `z.ZodMiniType<SchemaOutput<T>>` a real constraint:
 * a schema that drops a field or changes its type stops compiling. The depth stops the recursion
 * short of the self-referential JsonValue, which TS cannot expand. A schedule is either/or in the
 * type but optional in the schema (which refines the either/or), so that guarantee does not hold
 * for the schedule keys.
 */
export type SchemaOutput<T, Depth extends number = 4> = Depth extends 0
  ? unknown
  : T extends HeartbeatSchedule
    ? SchemaOutput<Omit<T, keyof ScheduleFields>, Depth> & ScheduleFields
    : { [K in keyof T]: SchemaOutput<T[K], Prev[Depth]> | undefined };

const checkResultWithLocationSchema: z.ZodMiniType<SchemaOutput<CheckResultWithLocation>> =
  z.object({
    location: z.string(),
    result: z.discriminatedUnion('ok', [
      z.object({
        ok: z.literal(true),
        latency: z.number(),
        warning: z.exactOptional(z.object({ text: z.string(), expiryDate: z.number() })),
        ssl: z.exactOptional(
          z.object({
            expiryDate: z.number(),
            daysUntilExpiry: z.number(),
            issuer: z.exactOptional(z.string()),
            subject: z.exactOptional(z.string()),
          }),
        ),
      }),
      z.object({ ok: z.literal(false), error: z.string(), latency: z.exactOptional(z.number()) }),
    ]),
  });
export const isCheckResultWithLocation = asTypeGuard<CheckResultWithLocation>(
  checkResultWithLocationSchema,
);
