// @vitest-environment jsdom

import { useState } from 'react';
import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vite-plus/test';
import * as prefs from '@/lib/ui-prefs-server';
import type { AdminMonitor } from '@/lib/public-view';
import { renderWithProviders } from '../helpers/render';
import type { StatusView } from '@flarewatch/shared';

import { MonitorList } from '@/components/monitor-list';

const state: StatusView = { lastUpdate: 0, monitors: {} };

const heartbeatMonitors: AdminMonitor[] = [
  { id: 'job_a', name: 'Job A', method: 'HEARTBEAT', periodSeconds: 3600, graceSeconds: 60 },
  { id: 'job_b', name: 'Job B', method: 'HEARTBEAT', periodSeconds: 60, graceSeconds: 0 },
];

describe('MonitorList', () => {
  it('keeps both group preferences after filtering, toggling, and reloading', () => {
    let cookie: string | undefined;
    vi.spyOn(prefs, 'setUiPrefsServerFn').mockImplementation(async (options) => {
      cookie = JSON.stringify(prefs.validateUiPrefs(options?.data));
    });
    const monitors: AdminMonitor[] = [
      { id: 'api', name: 'API', method: 'GET' },
      ...heartbeatMonitors,
    ];
    function Page() {
      const [kind, setKind] = useState<'web' | 'jobs'>();
      return (
        <MonitorList
          monitors={monitors}
          state={state}
          maintenances={[]}
          nowMs={0}
          groups={{ Checks: ['api'], Tasks: ['job_a', 'job_b'] }}
          uiPrefs={prefs.parseUiPrefsCookie(cookie)}
          kind={kind}
          onKindChange={setKind}
        />
      );
    }

    const group = (name: string) => screen.getByRole('button', { name: `Toggle ${name}` });
    const { unmount } = renderWithProviders(<Page />);
    fireEvent.click(group('Checks (1 monitor)'));
    fireEvent.click(screen.getByRole('button', { name: 'Scheduled jobs' }));
    expect(screen.queryByRole('button', { name: /^Toggle Checks/ })).toBeNull();
    fireEvent.click(group('Tasks (2 jobs)'));
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(group('Checks (1 monitor)').getAttribute('aria-expanded')).toBe('false');
    expect(group('Tasks (2 jobs)').getAttribute('aria-expanded')).toBe('false');

    unmount();
    renderWithProviders(<Page />);
    expect(group('Checks (1 monitor)').getAttribute('aria-expanded')).toBe('false');
    expect(group('Tasks (2 jobs)').getAttribute('aria-expanded')).toBe('false');
  });
  it('renders every card when the page has only heartbeats and no groups', () => {
    renderWithProviders(
      <MonitorList monitors={heartbeatMonitors} state={state} maintenances={[]} nowMs={0} />,
    );

    expect(screen.getByText('Job A')).toBeTruthy();
    expect(screen.getByText('Job B')).toBeTruthy();
    expect(screen.queryByText('Scheduled jobs')).toBeNull();
    expect(screen.queryByRole('group', { name: 'Filter monitors by kind' })).toBeNull();
  });

  it('counts only the days a young monitor has been watched in the row label', () => {
    const lastUpdate = Date.parse('2025-01-15T12:00:00Z') / 1000;
    const startedAt = Date.parse('2024-12-23T12:00:00Z') / 1000;
    const outage = Date.parse('2025-01-10T08:00:00Z') / 1000;
    const young: StatusView = {
      lastUpdate,
      monitors: {
        quiet: { status: 'up', startedAt, incidents: [] },
        flaky: {
          status: 'up',
          startedAt,
          incidents: [{ start: [outage], end: outage + 3600, error: ['HTTP 503'] }],
        },
      },
    };
    const monitors: AdminMonitor[] = [
      { id: 'quiet', name: 'Quiet', method: 'GET' },
      { id: 'flaky', name: 'Flaky', method: 'GET' },
    ];

    renderWithProviders(
      <MonitorList monitors={monitors} state={young} maintenances={[]} nowMs={lastUpdate * 1000} />,
    );

    expect(
      screen.getByRole('link', { name: /^Quiet, .*, no downtime in the last 24 days$/ }),
    ).toBeTruthy();
    expect(
      screen.getByRole('link', { name: /^Flaky, .*, downtime on 1 of the last 24 days$/ }),
    ).toBeTruthy();
  });
});
