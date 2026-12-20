import {
  isCheckResultWithLocation,
  isHubView,
  isJsonObject,
  isLatencySamples,
  isValidAnnouncement,
  isValidMaintenance,
  type Announcement,
  type CheckResultWithLocation,
  type HubView,
  type LatencySample,
  type Maintenance,
} from '@flarewatch/shared';
import { resolveRuntimeEnv } from './runtime-env';

// The status page's only client for the monitor Worker: every MONITOR_WORKER call goes through here.

const PING_RESPONSE_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
} satisfies Record<string, string>;

type MonitorWorker = NonNullable<Cloudflare.Env['MONITOR_WORKER']>;

/** Null when this deployment has no binding; each caller picks its own fallback. */
async function monitorWorker(): Promise<MonitorWorker | null> {
  const { MONITOR_WORKER: worker } = await resolveRuntimeEnv();
  return worker && typeof worker.fetch === 'function' ? worker : null;
}

async function callMonitorWorker(path: string, init?: RequestInit): Promise<Response> {
  const worker = await monitorWorker();
  if (!worker) throw new Error('MONITOR_WORKER binding not found');
  return worker.fetch(`https://internal${path}`, init);
}

async function fromMonitorWorker(path: string): Promise<unknown> {
  const response = await callMonitorWorker(path);
  if (!response.ok) throw new Error(`Monitor worker ${path} answered ${response.status}`);
  return response.json();
}

export async function fetchHubView(): Promise<HubView> {
  const result = await conditionalHubView(null);
  if (!result) throw new Error('Monitor worker sent no view');
  return result.view;
}

export async function conditionalHubView(
  revision: string | null | undefined,
): Promise<{ view: HubView; revision: string | null } | null> {
  const response = await callMonitorWorker(
    '/view',
    revision ? { headers: { 'X-FlareWatch-Revision': revision } } : undefined,
  );
  if (response.status === 204 && revision) return null;
  if (!response.ok) throw new Error(`Monitor worker /view answered ${response.status}`);
  const view: unknown = await response.json();
  if (!isHubView(view)) throw new Error('Monitor worker sent an invalid view');
  return { view, revision: response.headers.get('X-FlareWatch-Revision') };
}

/** Oldest start first. */
export async function fetchMaintenances(): Promise<Maintenance[]> {
  const maintenances = await fromMonitorWorker('/maintenances');
  if (!Array.isArray(maintenances) || !maintenances.every(isValidMaintenance)) {
    throw new Error('Monitor worker sent invalid maintenances');
  }
  return maintenances;
}

export async function ackIncident(id: string, by: string): Promise<boolean> {
  const response = await callMonitorWorker(`/incidents/${encodeURIComponent(id)}`, {
    method: 'POST',
    body: JSON.stringify({ by }),
  });
  if (response.status === 409) return false;
  if (!response.ok) throw new Error(`Acknowledgement answered ${response.status}`);
  return true;
}

export async function fetchAnnouncements(): Promise<Announcement[]> {
  const announcements = await fromMonitorWorker('/announcements');
  if (!Array.isArray(announcements) || !announcements.every(isValidAnnouncement)) {
    throw new Error('Monitor worker sent invalid announcements');
  }
  return announcements;
}

export class AnnouncementRefused extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(message);
  }
}

export async function editAnnouncement(
  id: string,
  update: { status: string; body: string; by: string } | undefined,
  edit?: { expected: number; fields: Announcement },
): Promise<Announcement> {
  const response = await callMonitorWorker(
    `/announcements/${encodeURIComponent(id)}${edit ? '' : '/updates'}`,
    {
      method: edit ? 'PATCH' : 'POST',
      body: JSON.stringify(
        edit
          ? { expected: edit.expected, fields: { ...edit.fields, updates: undefined }, update }
          : update,
      ),
    },
  );
  const body: unknown = await response.json().catch(() => null);
  if (response.status === 400 || response.status === 404 || response.status === 409) {
    if (isJsonObject(body) && typeof body.error === 'string')
      throw new AnnouncementRefused(body.error, response.status);
  }
  if (!response.ok) throw new Error(`Editing announcement answered ${response.status}`);
  if (!isValidAnnouncement(body)) throw new Error('Monitor worker sent an invalid announcement');
  return body;
}

export async function saveAnnouncement(announcement: Announcement): Promise<void> {
  const response = await callMonitorWorker(
    `/announcements/${encodeURIComponent(announcement.id)}`,
    {
      method: 'PUT',
      body: JSON.stringify({ ...announcement, updates: undefined }),
    },
  );
  if (response.status === 400) {
    const message = await refusalMessage(response);
    if (message !== null) throw new AnnouncementRefused(message);
  }
  if (!response.ok) throw new Error(`Saving announcement answered ${response.status}`);
}

export class MaintenanceRefused extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
  }
}

export async function saveMaintenance(maintenance: Maintenance, expected?: number): Promise<void> {
  await writeMaintenance(maintenance.id, 'PUT', expected, JSON.stringify(maintenance));
}

async function refusalMessage(response: Response): Promise<string | null> {
  const body: unknown = await response.json().catch(() => null);
  return isJsonObject(body) && typeof body.error === 'string' ? body.error : null;
}

export async function deleteMaintenance(id: string, expected: number): Promise<void> {
  await writeMaintenance(id, 'DELETE', expected);
}

async function writeMaintenance(
  id: string,
  method: 'PUT' | 'DELETE',
  expected?: number,
  body?: string,
): Promise<void> {
  const response = await callMonitorWorker(`/maintenances/${encodeURIComponent(id)}`, {
    method,
    headers:
      expected === undefined ? undefined : { 'X-FlareWatch-Maintenance-Version': String(expected) },
    body,
  });
  const { status } = response;
  if (status === 404) throw new MaintenanceRefused('Maintenance not found', status);
  if (status === 400 || status === 409) {
    const message = await refusalMessage(response);
    if (message !== null) throw new MaintenanceRefused(message, status);
  }
  if (!response.ok) throw new Error(`Maintenance ${method} answered ${status}`);
}

export async function deleteAnnouncement(id: string): Promise<boolean> {
  const response = await callMonitorWorker(`/announcements/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`Deleting announcement answered ${response.status}`);
  return true;
}

/** The last 12 hours, oldest first. */
export async function fetchLatency(monitorId: string): Promise<LatencySample[]> {
  const samples = await fromMonitorWorker(`/latency/${encodeURIComponent(monitorId)}`);
  if (!isLatencySamples(samples)) throw new Error('Monitor worker sent invalid latency');
  return samples;
}

/** Starts a full check run. False instead of an error, so a page render never fails on it. */
export async function triggerCheckRun(): Promise<boolean> {
  const worker = await monitorWorker();
  if (!worker) return false;

  try {
    const response = await worker.fetch('https://internal/trigger', { method: 'POST' });
    if (!response.ok) {
      console.warn('Failed to trigger initial check', { status: response.status });
      return false;
    }
    return true;
  } catch (error) {
    console.warn('Failed to trigger initial check', { error: String(error) });
    return false;
  }
}

export type CheckNowAnswer = { check: CheckResultWithLocation } | { status: number; error: string };

/**
 * One check of a configured check monitor, recorded nowhere. A refusal (an
 * unknown or heartbeat id) keeps the worker's status and message.
 */
export async function checkMonitorNow(id: string, via?: number): Promise<CheckNowAnswer> {
  const query = via === undefined ? '' : `?via=${via}`;
  const response = await callMonitorWorker(`/check/${encodeURIComponent(id)}${query}`, {
    method: 'POST',
  });
  const body: unknown = await response.json().catch(() => null);
  if (response.ok) {
    if (!isCheckResultWithLocation(body)) throw new Error('Monitor worker sent an invalid check');
    return { check: body };
  }
  const refused = response.status === 400 || response.status === 404;
  if (refused && isJsonObject(body) && typeof body.error === 'string') {
    return { status: response.status, error: body.error };
  }
  throw new Error(`Check now answered ${response.status}`);
}

/**
 * A heartbeat's ping URL; null when unbound or the id is unknown. Without
 * PUBLIC_ORIGIN the worker builds the URL from the origin this sends.
 */
export async function fetchPingUrl(origin: string, id: string): Promise<string | null> {
  const worker = await monitorWorker();
  if (!worker) return null;

  const response = await worker.fetch(`${origin}/ping-url/${encodeURIComponent(id)}`);
  if (!response.ok) return null;

  const body: unknown = await response.json();
  return isJsonObject(body) && typeof body.url === 'string' ? body.url : null;
}

/** Forwards a ping; headers are dropped so cookies and auth never reach the worker. */
export async function forwardPing(request: Request): Promise<Response> {
  const worker = await monitorWorker();
  if (!worker) {
    return new Response('Not Found', { status: 404, headers: PING_RESPONSE_HEADERS });
  }

  try {
    // Streamed, not buffered: the monitoring worker caps the body after it checks the token.
    const forwarded = new Request(request, { headers: {} });
    return await worker.fetch(forwarded);
  } catch (error) {
    console.warn('Failed to forward ping', { error: String(error) });
    return new Response('Not Found', { status: 404, headers: PING_RESPONSE_HEADERS });
  }
}

export async function submitSubscriber(email: string): Promise<Response> {
  return callMonitorWorker('/subscribers', { method: 'POST', body: JSON.stringify({ email }) });
}

export async function actOnSubscriber(
  action: 'confirm' | 'unsubscribe',
  token: string,
): Promise<Response> {
  return callMonitorWorker(`/subscribers/${action}?token=${encodeURIComponent(token)}`, {
    method: 'POST',
  });
}

export async function fetchSubscriberCount(): Promise<number> {
  const result = await fromMonitorWorker('/subscribers/count');
  if (
    !isJsonObject(result) ||
    typeof result.count !== 'number' ||
    !Number.isSafeInteger(result.count) ||
    result.count < 0
  )
    throw new Error('Monitor worker sent an invalid subscriber count');
  return result.count;
}
