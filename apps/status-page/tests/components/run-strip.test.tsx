// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vite-plus/test';

import { RunStrip } from '../../src/components/run-strip';
import type { HeartbeatView } from '../../src/lib/heartbeat';
import { formatUtcShort } from '@flarewatch/shared';

describe('RunStrip', () => {
  it('labels a failed run cell with its time and outcome', () => {
    const { container } = render(
      <RunStrip
        heartbeat={{
          phase: 'up',
          lastRunSec: 1234,
          lastResult: 'fail',
          nowSec: 1234,
          runs: [{ at: 1234, outcome: 'fail' }],
        }}
      />,
    );

    const failCell = container.querySelector('[role="group"] [aria-label*="Failed at"]');
    expect(failCell).toBeTruthy();
    expect(failCell!.getAttribute('aria-label')).toContain(formatUtcShort(1234));
  });

  it('opens the run detail on tap', async () => {
    const { container } = render(
      <RunStrip
        heartbeat={{
          phase: 'up',
          lastRunSec: 1234,
          lastResult: 'fail',
          nowSec: 1234,
          runs: [{ at: 1234, outcome: 'fail' }],
        }}
      />,
    );

    const failCell = container.querySelector<HTMLElement>(
      '[role="group"] [aria-label*="Failed at"]',
    );
    fireEvent.click(failCell!);

    expect(await screen.findByText(`Failed at ${formatUtcShort(1234)}`)).toBeTruthy();
  });

  const lateRun = (lateSec?: number): HeartbeatView => ({
    phase: 'up',
    lastRunSec: 5000,
    lastResult: 'success',
    nowSec: 5000,
    runs: [{ at: 5000, outcome: 'late', ...(lateSec !== undefined && { lateSec }) }],
  });

  it('reads how late a run was from the run, not from the period the monitor has now', () => {
    render(<RunStrip heartbeat={lateRun(1530)} />);

    expect(screen.getByLabelText(/Received 25m 30s late/)).toBeTruthy();
  });

  it.each([undefined, 0, -5])(
    'shows when a late run completed if its recorded lateness is %s',
    (lateSec) => {
      render(<RunStrip heartbeat={lateRun(lateSec)} />);

      expect(screen.getByLabelText(`Completed late at ${formatUtcShort(5000)}`)).toBeTruthy();
    },
  );
});
