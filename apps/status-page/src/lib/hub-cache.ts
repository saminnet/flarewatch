import {
  createLogger,
  isLatencySamples,
  isVisitorView,
  type HubView,
  type LatencySample,
} from '@flarewatch/shared';
import { initialRunStatus } from '@flarewatch/shared/initial-run';
import { getConfig } from '@/lib/config';
import { REFRESH_THRESHOLD_SECONDS } from '@/lib/constants';
import {
  conditionalHubView,
  fetchHubView,
  fetchLatency,
  triggerCheckRun,
} from '@/lib/monitor-worker';
import { visitorSnapshot, type Snapshot } from '@/lib/public-view';

declare global {
  interface CacheStorage {
    readonly default: Cache;
  }
}

let initialRun: { claimedAt: number; promise: Promise<boolean> } | null = null;

async function triggerInitialCheck(lastUpdate: number): Promise<void> {
  const now = Date.now();
  const { status } = initialRunStatus(lastUpdate, initialRun?.claimedAt, now);
  if (status === 'run-recorded') return;
  if (status === 'no-run') initialRun = { claimedAt: now, promise: triggerCheckRun() };
  await initialRun?.promise;
}

const log = createLogger('StatusPage');
const VISITOR_SAMPLE_RATE = 0.01;
const VIEW_CACHE_MS = 20_000;
const LATENCY_CACHE_MS = 30_000;
const VIEW_CACHE_KEY = 'https://flarewatch-cache.invalid/visitor-view';
const AT_HEADER = 'X-FlareWatch-At';
/** A value and when the hub served it, so a copy from another cache keeps the first deadline. */
type Timed<T> = { atMs: number; value: T; revision?: string | null };
type IsolateEntry<T> = { expiresAtMs: number; value: Promise<T> };
const cachedLatency = new Map<string, IsolateEntry<LatencySample[]>>();
const viewWrites = new Set<Promise<void>>();
let viewGeneration = 0;
type VisitorRead = { view: HubView; source: 'isolate' | 'location' | 'hub' };
let cachedView: Timed<HubView> | null = null;
let pendingView: IsolateEntry<VisitorRead> | null = null;

function visitorExpiresAt(atMs: number, lastUpdate: number): number {
  const refreshAtMs = (lastUpdate + REFRESH_THRESHOLD_SECONDS) * 1000;
  const expiresAtMs = atMs + VIEW_CACHE_MS;
  // Refreshes can start after this boundary. A view fetched after it still gets a TTL.
  return lastUpdate > 0 && atMs < refreshAtMs ? Math.min(refreshAtMs, expiresAtMs) : expiresAtMs;
}

async function locationRead<T>(
  key: string,
  valid: (value: unknown) => value is T,
): Promise<Timed<T> | undefined> {
  if (typeof caches === 'undefined') return undefined;
  try {
    const response = await caches.default.match(key);
    const atMs = Number(response?.headers.get(AT_HEADER));
    if (response && Number.isFinite(atMs)) {
      const value: unknown = await response.json();
      if (valid(value))
        return { atMs, value, revision: response.headers.get('X-FlareWatch-Revision') };
    }
  } catch (error) {
    console.warn('Location cache read failed:', error);
  }
  return undefined;
}

async function locationWrite(
  key: string,
  { atMs, value, revision }: Timed<unknown>,
  ttlMs: number,
) {
  if (typeof caches === 'undefined') return;
  try {
    await caches.default.put(
      key,
      Response.json(value, {
        headers: {
          'Cache-Control': `max-age=${ttlMs / 1000}`,
          [AT_HEADER]: String(atMs),
          ...(revision && { 'X-FlareWatch-Revision': revision }),
        },
      }),
    );
  } catch (error) {
    console.warn('Location cache write failed:', error);
  }
}

function isolateEntry<T>(
  expiresAtMs: number,
  read: Promise<Timed<T>>,
  expiresAt: (read: Timed<T>) => number,
): IsolateEntry<T> {
  const entry = {
    expiresAtMs,
    value: read.then((result) => {
      entry.expiresAtMs = expiresAt(result);
      return result.value;
    }),
  };
  return entry;
}

function readVisitorView(nowMs: number): Promise<VisitorRead> {
  if (pendingView && nowMs < pendingView.expiresAtMs) return pendingView.value;
  const generation = ++viewGeneration;
  const value = Promise.resolve()
    .then(() => loadVisitorView(nowMs, generation))
    .finally(() => {
      if (generation === viewGeneration) pendingView = null;
    });
  pendingView = { expiresAtMs: nowMs + VIEW_CACHE_MS, value };
  return value;
}

async function loadVisitorView(nowMs: number, generation: number): Promise<VisitorRead> {
  const local =
    cachedView && nowMs < visitorExpiresAt(cachedView.atMs, cachedView.value.lastUpdate)
      ? cachedView
      : null;
  const candidate = local ?? (await locationRead(VIEW_CACHE_KEY, isVisitorView));
  const atMs = nowMs;
  const cached =
    candidate && Date.now() < visitorExpiresAt(candidate.atMs, candidate.value.lastUpdate)
      ? candidate
      : null;
  const deadline = cached
    ? visitorExpiresAt(cached.atMs, cached.value.lastUpdate)
    : nowMs + VIEW_CACHE_MS;
  if (pendingView && generation === viewGeneration) pendingView.expiresAtMs = deadline;
  const result =
    cached && !cached.revision
      ? null
      : await conditionalHubView(cached?.revision).catch((error: unknown) => {
          if (!cached || generation !== viewGeneration || Date.now() >= deadline) throw error;
          log.warn('Visitor view validation failed', { error: String(error) });
          return null;
        });
  if (!result) {
    if (!cached) throw new Error('Missing visitor view');
    if (generation === viewGeneration) cachedView = cached;
    return { view: cached.value, source: local ? 'isolate' : 'location' };
  }
  const { view, revision } = result;
  const snapshot = visitorSnapshot(getConfig(), view, view.maintenances, view.announcements);
  const filtered = {
    atMs,
    revision,
    value: {
      lastUpdate: view.lastUpdate,
      monitors: snapshot.state?.monitors ?? {},
      maintenances: snapshot.maintenances,
      announcements: snapshot.announcements,
    },
  };
  if (generation === viewGeneration) {
    cachedView = filtered;
    const write = locationWrite(VIEW_CACHE_KEY, filtered, VIEW_CACHE_MS);
    viewWrites.add(write);
    await write.finally(() => viewWrites.delete(write));
  }
  return { view: filtered.value, source: 'hub' };
}

export async function readLatency(id: string, published: boolean): Promise<LatencySample[]> {
  const now = Date.now();
  for (const [key, entry] of cachedLatency) {
    if (now >= entry.expiresAtMs) cachedLatency.delete(key);
  }
  const existing = cachedLatency.get(id);
  if (existing) return existing.value;
  const entry = isolateEntry(
    now + LATENCY_CACHE_MS,
    (async () => {
      const key = `https://flarewatch-cache.invalid/latency/${encodeURIComponent(id)}`;
      if (published) {
        const cached = await locationRead(key, isLatencySamples);
        if (cached) return cached;
      }
      const fetched = { atMs: Date.now(), value: await fetchLatency(id) };
      if (published) await locationWrite(key, fetched, LATENCY_CACHE_MS);
      return fetched;
    })(),
    ({ atMs }) => atMs + LATENCY_CACHE_MS,
  );
  cachedLatency.set(id, entry);
  void entry.value.catch(() => {
    if (cachedLatency.get(id) === entry) cachedLatency.delete(id);
  });
  return entry.value;
}

/** After an operator edit, so visitors see it without waiting out the caches. */
export async function forgetCachedView(): Promise<void> {
  cachedView = null;
  pendingView = null;
  viewGeneration++;
  await Promise.all(viewWrites);
  if (typeof caches === 'undefined') return;
  try {
    await caches.default.delete(VIEW_CACHE_KEY);
  } catch (error) {
    console.warn('Location cache delete failed:', error);
  }
  // A read during the delete can have restored the old view from the location cache.
  cachedView = null;
  pendingView = null;
  viewGeneration++;
}

async function readHubViewWithSource(fresh: boolean): Promise<VisitorRead> {
  const read: VisitorRead = fresh
    ? { view: await fetchHubView(), source: 'hub' }
    : await readVisitorView(Date.now());
  // A fresh deployment has no check run yet so start one instead of waiting for the cron.
  await triggerInitialCheck(read.view.lastUpdate);
  return read;
}

/** Visitors reuse the filtered view for up to 20s per isolate and Cloudflare location. */
export async function readHubView(fresh: boolean): Promise<HubView> {
  return (await readHubViewWithSource(fresh)).view;
}

export function logAndFallback<T>(promise: Promise<T>, message: string, fallback: T): Promise<T> {
  return promise.catch((error: unknown) => {
    console.error(message, error);
    return fallback;
  });
}

/** A hub failure degrades to empty data instead of an error page. */
export async function readVisitorSnapshot(): Promise<Snapshot> {
  const read = await logAndFallback(
    readHubViewWithSource(false),
    'Error fetching monitor state:',
    null,
  );
  const view = read?.view ?? null;
  if (Math.random() < VISITOR_SAMPLE_RATE) {
    // lastUpdate is the start of the recorded run, not the time it became visible.
    const runAgeMs = view?.lastUpdate ? Date.now() - view.lastUpdate * 1000 : undefined;
    log.info('Visitor snapshot timing', {
      source: read?.source ?? 'fallback',
      ...(runAgeMs !== undefined && runAgeMs >= 0 && { runAgeMs }),
    });
  }
  return visitorSnapshot(getConfig(), view, view?.maintenances ?? [], view?.announcements ?? []);
}
