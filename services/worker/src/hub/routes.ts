import {
  isJsonObject,
  normalizeAnnouncement,
  readJsonUpTo,
  toStoredAnnouncement,
  toStoredMaintenance,
} from '@flarewatch/shared';
import { getHub, type Env } from '../env';

const MAINTENANCE_PREFIX = '/maintenances/';
const ANNOUNCEMENT_PREFIX = '/announcements/';

/**
 * The hub as the status page reads and edits it over its MONITOR_WORKER
 * binding. Null for any other path. The worker has no public route.
 */
export async function handleHubRequest(request: Request, env: Env): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const { method } = request;

  if (pathname.startsWith('/incidents/') && method === 'POST') {
    const id = decodeId(pathname.slice('/incidents/'.length));
    const body = await readJsonUpTo(request, 4096).catch(() => null);
    if (
      !id ||
      !body ||
      typeof body !== 'object' ||
      !('by' in body) ||
      typeof body.by !== 'string' ||
      !body.by.trim() ||
      body.by.length > 200
    )
      return Response.json({ error: 'Invalid acknowledgement' }, { status: 400 });
    return new Response(null, {
      status: (await getHub(env).ackIncident(id, body.by.trim())) ? 204 : 409,
    });
  }
  if (pathname === '/view' && method === 'GET') {
    const result = await getHub(env).conditionalView(request.headers.get('X-FlareWatch-Revision'));
    if (!result) return new Response(null, { status: 204 });
    const { view, revision } = result;
    // Older status pages strip only message from the visitor view.
    for (const monitor of Object.values(view.monitors)) delete monitor.heartbeat?.exitCode;
    return Response.json(view, { headers: { 'X-FlareWatch-Revision': revision } });
  }
  if (pathname === '/maintenances' && method === 'GET') {
    return Response.json(await getHub(env).maintenances());
  }
  if (pathname === '/announcements' && method === 'GET') {
    return Response.json(await getHub(env).announcements());
  }
  if (pathname.startsWith('/latency/') && method === 'GET') {
    const id = decodeId(pathname.slice('/latency/'.length));
    if (id === null) return Response.json({ error: 'Invalid id' }, { status: 400 });
    return Response.json(await getHub(env).latency(id, Math.floor(Date.now() / 1000)));
  }
  if (!pathname.startsWith(MAINTENANCE_PREFIX)) {
    return handleAnnouncement(request, env, pathname, method);
  }

  const id = decodeId(pathname.slice(MAINTENANCE_PREFIX.length));
  if (id === null) return Response.json({ error: 'Invalid id' }, { status: 400 });
  if (method !== 'PUT' && method !== 'DELETE') return null;

  const version = request.headers.get('X-FlareWatch-Maintenance-Version');
  const expected = version === null ? undefined : version.trim() ? Number(version) : NaN;
  if (expected !== undefined && !Number.isFinite(expected)) {
    return Response.json({ error: 'Invalid maintenance version' }, { status: 400 });
  }
  if (method === 'DELETE') {
    return maintenanceWriteResponse(await getHub(env).deleteMaintenance(id, expected));
  }
  const maintenance = toStoredMaintenance(await readJsonUpTo(request, 64 * 1024).catch(() => null));
  if (!maintenance || maintenance.id !== id) {
    return Response.json({ error: 'Invalid maintenance' }, { status: 400 });
  }
  if (expected !== undefined) {
    return maintenanceWriteResponse(await getHub(env).editMaintenance(maintenance, expected));
  }
  return maintenanceWriteResponse(await getHub(env).putMaintenance(maintenance));
}

function maintenanceWriteResponse(status: 204 | 400 | 404 | 409): Response {
  if (status === 204) return new Response(null, { status });
  const error = {
    400: 'Too many maintenance windows',
    404: 'Maintenance not found',
    409: 'Maintenance window changed. Close and reopen the dialog to try again.',
  }[status];
  return Response.json({ error }, { status });
}

async function handleAnnouncement(
  request: Request,
  env: Env,
  pathname: string,
  method: string,
): Promise<Response | null> {
  if (!pathname.startsWith(ANNOUNCEMENT_PREFIX)) return null;

  if (pathname.endsWith('/updates') && method === 'POST') {
    const id = decodeId(pathname.slice(ANNOUNCEMENT_PREFIX.length, -'/updates'.length));
    if (!id) return Response.json({ error: 'Invalid id' }, { status: 400 });
    const input = await readJsonUpTo(request, 16 * 1024).catch(() => null);
    const result = await getHub(env).appendAnnouncementUpdate(id, input);
    if ('error' in result) return Response.json({ error: result.error }, { status: result.status });
    return Response.json(result.announcement);
  }

  const id = decodeId(pathname.slice(ANNOUNCEMENT_PREFIX.length));
  if (id === null) return Response.json({ error: 'Invalid id' }, { status: 400 });
  if (method === 'PATCH') {
    const body = await readJsonUpTo(request, 96 * 1024).catch(() => null);
    const fields = isJsonObject(body) && toStoredAnnouncement(body.fields);
    if (!isJsonObject(body) || typeof body.expected !== 'number' || !fields || fields.id !== id)
      return Response.json({ error: 'Invalid edit' }, { status: 400 });
    const result = await getHub(env).appendAnnouncementUpdate(id, body.update, {
      expected: body.expected,
      fields,
    });
    return 'error' in result
      ? Response.json({ error: result.error }, { status: result.status })
      : Response.json(result.announcement);
  }
  if (method === 'PUT') {
    const input = await readJsonUpTo(request, 64 * 1024).catch(() => null);
    const announcement = toStoredAnnouncement(input);
    if (!announcement || announcement.id !== id) {
      const result = normalizeAnnouncement(input);
      return Response.json(
        { error: 'error' in result ? result.error : 'Invalid announcement id or timestamps' },
        { status: 400 },
      );
    }
    if (!(await getHub(env).putAnnouncement(announcement))) {
      return Response.json({ error: 'Too many announcements' }, { status: 400 });
    }
    return new Response(null, { status: 204 });
  }
  if (method === 'DELETE') {
    const deleted = await getHub(env).deleteAnnouncement(id);
    return new Response(null, { status: deleted ? 204 : 404 });
  }
  return null;
}

/** A percent-encoded path segment, or null when its encoding is malformed. */
function decodeId(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}
