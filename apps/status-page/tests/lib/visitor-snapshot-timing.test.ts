import { expect, it, vi } from 'vite-plus/test';
import { isJsonObject } from '@flarewatch/shared';
import { stubMonitorWorker } from '../helpers/bindings';

const now = 1_800_000_000_000;

it('samples hub, isolate and location reads without extending cache deadlines or logging snapshot fields', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  const view = {
    lastUpdate: now / 1000 - 10,
    monitors: { 'private-monitor': { status: 'up', incidents: [] } },
    maintenances: [],
    announcements: [],
  };
  const io: string[] = [];
  let stored: Response | undefined;
  vi.stubGlobal('caches', {
    default: {
      async match() {
        io.push('cache read');
        return stored?.clone();
      },
      async put(_key: string, value: Response) {
        io.push('cache write');
        stored = value;
      },
    },
  });
  stubMonitorWorker(async (input, init) => {
    if (new Headers(init?.headers).get('X-FlareWatch-Revision') === 'v1') {
      io.push('validate');
      return new Response(null, { status: 204 });
    }
    io.push(input);
    return Response.json(view, { headers: { 'X-FlareWatch-Revision': 'v1' } });
  });

  vi.resetModules();
  const { readVisitorSnapshot } = await import('@/lib/hub-cache');
  const first = await readVisitorSnapshot();
  expect(first.state?.lastUpdate).toBe(view.lastUpdate);
  vi.setSystemTime(now + 2_000);
  expect(await readVisitorSnapshot()).toEqual(first);

  vi.resetModules();
  const { readVisitorSnapshot: anotherIsolate } = await import('@/lib/hub-cache');
  vi.setSystemTime(now + 5_000);
  expect(await anotherIsolate()).toEqual(first);
  vi.setSystemTime(now + 20_000);
  stored = undefined;
  expect(await anotherIsolate()).toEqual(first);

  expect(io).toEqual([
    'cache read',
    'https://internal/view',
    'cache write',
    'validate',
    'cache read',
    'validate',
    'cache read',
    'https://internal/view',
    'cache write',
  ]);
  expect(info.mock.calls.map(([line]) => toTiming(line))).toEqual([
    { source: 'hub', runAgeMs: 10_000 },
    { source: 'isolate', runAgeMs: 12_000 },
    { source: 'location', runAgeMs: 15_000 },
    { source: 'hub', runAgeMs: 30_000 },
  ]);
});

it('omits age on failure and before the first run, and does not log unsampled reads', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubGlobal('caches', undefined);
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  let unavailable = true;
  stubMonitorWorker(async (input) => {
    if (input.endsWith('/trigger')) return new Response(null, { status: 202 });
    if (unavailable) throw new Error('test refusal');
    return Response.json({ lastUpdate: 0, monitors: {}, maintenances: [], announcements: [] });
  });
  vi.resetModules();
  const { readVisitorSnapshot } = await import('@/lib/hub-cache');
  expect((await readVisitorSnapshot()).state).toBeNull();
  unavailable = false;
  await readVisitorSnapshot();
  random.mockReturnValue(0.5);
  await readVisitorSnapshot();
  expect(info.mock.calls.map(([line]) => toTiming(line))).toEqual([
    { source: 'fallback' },
    { source: 'hub' },
  ]);
});

function toTiming(line: unknown) {
  const parsed: unknown = JSON.parse(String(line));
  if (!isJsonObject(parsed)) throw new Error('Expected a timing log');
  const {
    timestamp: _timestamp,
    component: _component,
    level: _level,
    message,
    ...fields
  } = parsed;
  expect(message).toBe('Visitor snapshot timing');
  return fields;
}
