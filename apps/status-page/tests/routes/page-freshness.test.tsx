// @vitest-environment jsdom

import { act, render, screen, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { beforeEach, expect, it, vi } from 'vite-plus/test';
import { routeTree } from '@/routeTree.gen';
import { createQueryClient } from '@/lib/query/client';
import { qk } from '@/lib/query/keys';
import type { Snapshot } from '@/lib/public-view';
import type { Session } from '@/lib/session';
import * as snapshots from '@/lib/snapshots';
import * as theme from '@/lib/theme-server';

const START = Date.parse('2026-03-10T12:00:00Z');
const monitorUrl = '/monitors/fixture';
const historyUrl = '/history?month=2026-03&monitor=fixture&type=incident';

function snapshot(down = false, age = 0): Snapshot {
  return {
    monitors: [{ id: 'fixture', name: 'Fixture website', method: 'GET' }],
    groups: {},
    state: {
      lastUpdate: Date.now() / 1000 - age,
      monitors: {
        fixture: {
          status: down ? 'down' : 'up',
          incidents: down ? [{ start: [START / 1000], error: ['Test outage'] }] : [],
        },
      },
    },
    maintenances: [],
    announcements: [],
  };
}

const session: Session = {
  viewer: 'visitor',
  name: null,
  signedInAt: null,
  canSignIn: false,
  passwordSignIn: false,
  providers: [],
  privateOnly: false,
};

async function openPage(path: string, readSnapshot = async () => snapshot(true), age = 0) {
  const requests: string[] = [];
  vi.spyOn(theme, 'getThemePreferenceServerFn').mockImplementation(async () => {
    requests.push('theme');
    return 'system';
  });
  vi.spyOn(snapshots, 'getVisitorSnapshot').mockImplementation(async () => {
    requests.push('snapshot');
    return readSnapshot();
  });
  vi.spyOn(snapshots, 'getMonitorLatency').mockImplementation(async () => {
    requests.push('latency');
    return [{ time: Date.now() / 1000, ping: 215, loc: 'FRA' }];
  });

  const queryClient = createQueryClient();
  queryClient.setQueryData(qk.visitorSnapshot, snapshot(false, age));
  queryClient.setQueryData(qk.latency('fixture'), [{ time: START / 1000, ping: 25, loc: 'FRA' }]);
  queryClient.setQueryData(qk.config, { subscribers: { enabled: false } });
  queryClient.setQueryData(qk.session, session);
  queryClient.setQueryData(qk.uiPrefs, { collapsedGroups: [] });
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  const ui = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
    { container: document },
  );
  return {
    router,
    requests,
    close: () => {
      ui.unmount();
      queryClient.clear();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

it.each([
  { path: monitorUrl, hidden: false },
  { path: monitorUrl, hidden: true },
  { path: historyUrl, hidden: false },
  { path: historyUrl, hidden: true },
])('refreshes an open $path (initially hidden: $hidden)', async ({ path, hidden }) => {
  const visibility = vi
    .spyOn(document, 'visibilityState', 'get')
    .mockReturnValue(hidden ? 'hidden' : 'visible');
  const { close, router, requests } = await openPage(path);
  try {
    if (path === monitorUrl) expect(screen.getByRole('img', { name: /latest 25ms/ })).toBeTruthy();
    else expect(screen.getByText('Nothing this month')).toBeTruthy();
    await advance(75_000);
    expect(requests).toEqual(['theme']);
    if (hidden) {
      await advance(60_000);
      expect(requests).toEqual(['theme']);
      visibility.mockReturnValue('visible');
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await advance(11_000);
      expect(requests).toEqual(['theme']);
    }
    await advance(1_100);
    if (path === monitorUrl) {
      expect.soft(screen.queryByRole('img', { name: /latest 215ms/ })).not.toBeNull();
    }
    const timeline =
      path === monitorUrl ? within(screen.getByRole('region', { name: 'History' })) : screen;
    expect(timeline.getByText('Test outage')).toBeTruthy();
    expect(router.state.location.href).toBe(path);
    expect([...requests].sort()).toEqual(
      path === monitorUrl ? ['latency', 'snapshot', 'theme'] : ['snapshot', 'theme'],
    );
    await advance(30_000);
    expect(requests.filter((request) => request === 'snapshot')).toHaveLength(1);
  } finally {
    close();
  }
});

it.each([historyUrl, monitorUrl])(
  'keeps the incident on %s through a failed refresh',
  async (path) => {
    const { close } = await openPage(path);
    try {
      await advance(76_100);
      const timeline = () =>
        path === monitorUrl ? within(screen.getByRole('region', { name: 'History' })) : screen;
      expect(timeline().getByText('Test outage')).toBeTruthy();
      vi.mocked(snapshots.getVisitorSnapshot).mockResolvedValue({ ...snapshot(), state: null });
      vi.mocked(snapshots.getMonitorLatency).mockResolvedValue(null);
      await advance(78_000);
      expect(timeline().getByText('Test outage')).toBeTruthy();
      if (path === monitorUrl)
        expect(screen.getByRole('img', { name: /latest 215ms/ })).toBeTruthy();

      vi.mocked(snapshots.getVisitorSnapshot).mockResolvedValue(snapshot());
      vi.mocked(snapshots.getMonitorLatency).mockResolvedValue([]);
      await advance(30_000);
      expect(timeline().queryByText('Test outage')).toBeNull();
      expect(screen.queryByRole('img', { name: /latest 215ms/ })).toBeNull();
    } finally {
      close();
    }
  },
);

it.each([historyUrl, monitorUrl])(
  'warns on %s after five minutes until fresh data arrives',
  async (path) => {
    const { close, requests } = await openPage(
      path,
      async () => ({ ...snapshot(), state: null }),
      300,
    );
    try {
      expect(screen.queryByText(/Data is stale/)).toBeNull();
      await advance(1_100);
      expect(screen.getByText(/Data is stale/).textContent).toContain('Mar 10, 11:55 UTC');
      expect(requests).toEqual(['theme']);
      await advance(12_000);
      expect(screen.getByText(/Data is stale/)).toBeTruthy();
      vi.mocked(snapshots.getVisitorSnapshot).mockResolvedValue(snapshot());
      await advance(30_000);
      expect(screen.queryByText(/Data is stale/)).toBeNull();
    } finally {
      close();
    }
  },
);

it('refreshes an old snapshot on mount without rereading fresh latency', async () => {
  const { close, requests } = await openPage(monitorUrl, undefined, 120);
  try {
    await advance(11_000);
    expect(requests).toEqual(['theme']);
    await advance(1_100);
    expect(requests).toEqual(['theme', 'snapshot']);
    expect(screen.getByRole('img', { name: /latest 25ms/ })).toBeTruthy();
  } finally {
    close();
  }
});

it('lets a slow refresh finish across ticks batched past the cooldown', async () => {
  let resolve!: (fresh: Snapshot) => void;
  const pending = new Promise<Snapshot>((done) => {
    resolve = done;
  });
  const { close, requests } = await openPage('/', () => pending);
  try {
    await advance(107_000);
    expect(requests.filter((request) => request === 'snapshot')).toHaveLength(1);
    resolve(snapshot(true));
    await advance(100);
    expect(screen.getByRole('heading', { name: 'All systems down' })).toBeTruthy();
  } finally {
    close();
  }
});

it('preloads and navigates to fresh pages without server calls, then refreshes Home without a loader request', async () => {
  const { close, router, requests } = await openPage('/');
  try {
    for (const to of ['/history', '/monitors/$monitorId', '/'] as const) {
      const target = { to, params: { monitorId: 'fixture' } };
      await act(async () => {
        await router.preloadRoute(target);
      });
      expect(requests).toEqual(['theme']);
      await act(async () => {
        await router.navigate(target);
      });
      expect(requests).toEqual(['theme']);
    }
    await advance(76_100);
    expect(screen.getByRole('heading', { name: 'All systems down' })).toBeTruthy();
    expect(requests).toEqual(['theme', 'snapshot']);
  } finally {
    close();
  }
});
