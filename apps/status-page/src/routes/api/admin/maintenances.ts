import { createFileRoute } from '@tanstack/react-router';
import {
  isJsonObject,
  type JsonObject,
  type Maintenance,
  type MaintenanceConfig,
  isNonEmptyString,
  normalizeMaintenance,
} from '@flarewatch/shared';
import {
  deleteMaintenance,
  fetchMaintenances,
  MaintenanceRefused,
  saveMaintenance,
} from '@/lib/monitor-worker';
import { forgetCachedView } from '@/lib/hub-cache';
import { jsonError, readBody } from '@/lib/admin-http';

function generateMaintenanceId(): string {
  return `maint_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
}

const FIELDS = ['title', 'body', 'start', 'end', 'monitors', 'color', 'repeat'] as const;

type Field = (typeof FIELDS)[number];

/** The fields the input sets, over `base`. Null clears a field. */
function withInput(base: Partial<MaintenanceConfig>, input: JsonObject) {
  const set = FIELDS.filter((field) => input[field] !== undefined);
  return { ...base, ...Object.fromEntries(set.map((field) => [field, input[field] ?? undefined])) };
}

function copyField<K extends Field>(
  to: Partial<MaintenanceConfig>,
  from: MaintenanceConfig,
  field: K,
): void {
  to[field] = from[field];
}

/** The fields to change, checked as the whole window they make with `current`. */
export function normalizeMaintenanceUpdates(
  input: unknown,
  current: Maintenance,
): Partial<MaintenanceConfig> | null {
  if (!isJsonObject(input)) return null;
  const result = normalizeMaintenance(withInput(current, input));
  if ('error' in result) return null;

  const updates: Partial<MaintenanceConfig> = {};
  for (const field of FIELDS) {
    if (input[field] !== undefined) copyField(updates, result.value, field);
  }
  return updates;
}

function parseMaintenancePayload(
  body: unknown,
): { id: string; expected: number | undefined; updates: unknown } | { error: string } {
  if (!isJsonObject(body) || !isNonEmptyString(body.id)) return { error: 'id is required' };
  const { id, updates, expected } = body;
  if (expected !== undefined && (typeof expected !== 'number' || !Number.isFinite(expected))) {
    return { error: 'Invalid maintenance version' };
  }
  return { id, updates, expected };
}

async function findMaintenance(id: string): Promise<Maintenance | undefined> {
  return (await fetchMaintenances()).find((window) => window.id === id);
}

export const Route = createFileRoute('/api/admin/maintenances')({
  server: {
    handlers: {
      GET: async () => {
        try {
          const maintenances = await fetchMaintenances();
          return Response.json(maintenances);
        } catch (error) {
          console.error('Error listing maintenances:', error);
          return jsonError('Internal server error', 500);
        }
      },

      POST: async ({ request }: { request: Request }) => {
        try {
          const body = await readBody(request);
          const result = normalizeMaintenance(isJsonObject(body) ? withInput({}, body) : body);

          if ('error' in result) {
            return jsonError(`Invalid maintenance payload: ${result.error}`, 400);
          }

          const now = Date.now();
          const maintenance: Maintenance = {
            ...result.value,
            id: generateMaintenanceId(),
            createdAt: now,
            updatedAt: now,
          };

          await saveMaintenance(maintenance);
          await forgetCachedView();

          return Response.json(maintenance, { status: 201 });
        } catch (error) {
          if (error instanceof MaintenanceRefused) return jsonError(error.message, error.status);
          console.error('Error creating maintenance:', error);
          return jsonError('Internal server error', 500);
        }
      },

      PUT: async ({ request }: { request: Request }) => {
        try {
          const payload = parseMaintenancePayload(await readBody(request));

          if ('error' in payload) return jsonError(payload.error, 400);

          const current = await findMaintenance(payload.id);
          if (!current) return jsonError('Maintenance not found', 404);
          const expected = payload.expected ?? current.updatedAt;
          if (current.updatedAt !== expected) {
            return jsonError(
              'Maintenance window changed. Close and reopen the dialog to try again.',
              409,
            );
          }

          const updates = normalizeMaintenanceUpdates(payload.updates, current);
          if (!updates) {
            return jsonError('Invalid maintenance updates', 400);
          }

          const updated: Maintenance = {
            ...current,
            ...updates,
            id: current.id,
            createdAt: current.createdAt,
            updatedAt: Math.max(Date.now(), expected + 1),
          };

          await saveMaintenance(updated, expected);
          await forgetCachedView();

          return Response.json(updated);
        } catch (error) {
          if (error instanceof MaintenanceRefused) return jsonError(error.message, error.status);
          console.error('Error updating maintenance:', error);
          return jsonError('Internal server error', 500);
        }
      },

      DELETE: async ({ request }: { request: Request }) => {
        try {
          const payload = parseMaintenancePayload(await readBody(request));

          if ('error' in payload) return jsonError(payload.error, 400);

          const expected = payload.expected ?? (await findMaintenance(payload.id))?.updatedAt;
          if (expected === undefined) return jsonError('Maintenance not found', 404);
          await deleteMaintenance(payload.id, expected);
          await forgetCachedView();
          return new Response(null, { status: 204 });
        } catch (error) {
          if (error instanceof MaintenanceRefused) return jsonError(error.message, error.status);
          console.error('Error deleting maintenance:', error);
          return jsonError('Internal server error', 500);
        }
      },
    },
  },
});
