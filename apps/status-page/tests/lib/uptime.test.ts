import { pageZone } from '@/lib/page-zone';
import { restoreAfterEach } from '../helpers/config';
import { describe, it, expect, beforeEach, vi } from 'vite-plus/test';
import type { MonitorView, StatusView } from '@flarewatch/shared';
import {
  calculateUptimePercent,
  formatUptimeDisplay,
  generateAggregateDailyStatus,
  generateDailyStatus,
  getMonitorError,
} from '@/lib/uptime';
import { statusView } from '../helpers/status-view';

const view = (
  monitors: Record<string, Partial<MonitorView>>,
  lastUpdate = Math.floor(Date.now() / 1000),
): StatusView => statusView(monitors, lastUpdate);

describe('uptime utilities', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-15T12:00:00Z'));
  });

  describe('calculateUptimePercent', () => {
    it('changes from unknown to known at exactly sixty seconds of monitor age', () => {
      const before = view({ test: { startedAt: 100 } }, 159);
      const boundary = view({ test: { startedAt: 100 } }, 160);

      expect(calculateUptimePercent('test', before)).toBeNull();
      expect(generateDailyStatus('test', before).every((day) => day.status === 'unknown')).toBe(
        true,
      );
      expect(calculateUptimePercent('test', boundary)).toBe(100);
      expect(generateDailyStatus('test', boundary).at(-1)?.status).toBe('up');
    });

    it('returns 100% when there are no incidents', () => {
      const state = view({ test: { startedAt: Math.floor(Date.now() / 1000) - 86400 } });

      const result = calculateUptimePercent('test', state);

      expect(result).toBe(100);
    });

    it('calculates correct percentage for incident fully inside window', () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const state = view({
        test: {
          startedAt: nowSec - 86400,
          incidents: [{ start: [nowSec - 3600], end: nowSec - 1800, error: ['Error'] }],
        },
      });

      const result = calculateUptimePercent('test', state);

      expect(result).toBeCloseTo(97.9167, 3);
    });

    it('treats open incident end as now', () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const state = view({
        test: {
          status: 'down',
          startedAt: nowSec - 86400,
          incidents: [{ start: [nowSec - 3600], end: undefined, error: ['Ongoing error'] }],
        },
      });

      const result = calculateUptimePercent('test', state);

      expect(result).toBeCloseTo(95.8333, 3);
    });

    it('uses startedAt as window start for recently started monitors', () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const state = view({
        test: {
          startedAt: nowSec - 3600,
          incidents: [{ start: [nowSec - 1800], end: nowSec - 900, error: ['Error'] }],
        },
      });

      const result = calculateUptimePercent('test', state);

      expect(result).toBe(75);
    });

    it('clips incident downtime at the window start', () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const state = view({
        test: {
          startedAt: nowSec - 200 * 24 * 60 * 60,
          incidents: [
            {
              start: [nowSec - 100 * 24 * 60 * 60],
              end: nowSec - 50 * 24 * 60 * 60,
              error: ['Error'],
            },
          ],
        },
      });

      const result = calculateUptimePercent('test', state);

      expect(result).toBeCloseTo(55.5556, 3);
    });
  });

  it('counts overlapping downtime once across midnight and keeps each incident visible', () => {
    const midnight = Date.UTC(2026, 1, 1) / 1000;
    const state = view(
      {
        test: {
          startedAt: midnight - 180,
          incidents: [
            { start: [midnight - 60], end: midnight + 60, error: ['Timeout'] },
            { start: [midnight - 120], end: midnight + 30, error: ['Offline'] },
            { start: [midnight + 30], error: ['Unavailable'] },
          ],
        },
      },
      midnight + 120,
    );

    const days = generateDailyStatus('test', state);
    expect(days.at(-2)?.downtime).toBe(120_000);
    expect(days.at(-1)?.downtime).toBe(120_000);
    expect(days.at(-1)?.uptime).toBe(0);
    expect(days.at(-1)?.incidents.map((incident) => incident.error)).toEqual([
      'Timeout',
      'Offline',
      'Unavailable',
    ]);
    expect(calculateUptimePercent('test', state)).toBe(20);
  });

  describe('generateDailyStatus', () => {
    it('marks days before monitor start unknown', () => {
      const nowSec = Math.floor(Date.now() / 1000);
      const state = view({ test: { startedAt: nowSec - 3600 } });

      const result = generateDailyStatus('test', state);

      expect(result).toHaveLength(90);
      expect(result.filter((day) => day.status === 'unknown')).toHaveLength(89);
      expect(result[89]?.status).toBe('up');
    });

    it.each([
      [1, 'up'],
      [10, 'partial'],
      [30, 'down'],
    ])('colors a full day with %i minutes down as %s', (minutes, expected) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const yesterdayStart = new Date('2025-01-14T00:00:00Z').getTime() / 1000;
      const state = view({
        test: {
          startedAt: nowSec - 90 * 24 * 60 * 60,
          incidents: [
            { start: [yesterdayStart], end: yesterdayStart + minutes * 60, error: ['Error'] },
          ],
        },
      });

      const yesterday = generateDailyStatus('test', state).at(-2);

      expect(yesterday?.status).toBe(expected);
    });
  });

  describe('generateAggregateDailyStatus', () => {
    const now = new Date('2025-01-15T12:00:00Z');
    const nowSec = Math.floor(now.getTime() / 1000);
    const dayStart = new Date('2025-01-05T00:00:00Z').getTime() / 1000;

    it('prefers down over partial and skips unknown monitors', () => {
      const state = view(
        {
          down: {
            startedAt: nowSec - 90 * 24 * 60 * 60,
            incidents: [{ start: [dayStart], end: dayStart + 0.6 * 86_400, error: ['Down'] }],
          },
          partial: {
            startedAt: nowSec - 90 * 24 * 60 * 60,
            incidents: [{ start: [dayStart], end: dayStart + 0.2 * 86_400, error: ['Degraded'] }],
          },
        },
        nowSec,
      );

      const days = generateAggregateDailyStatus(
        ['down', 'partial', 'unknown'],
        new Map([
          ['down', 'Down monitor'],
          ['partial', 'Partial monitor'],
          ['unknown', 'Unknown monitor'],
        ]),
        state,
      );

      const downDay = days.find((day) => day.date.getTime() / 1000 === dayStart);
      expect(downDay?.status).toBe('down');
      expect(downDay?.uptime).toBe(60);

      const normalDay = days[days.length - 1];
      expect(normalDay?.status).toBe('up');
      expect(normalDay?.uptime).toBe(100);
    });
  });

  describe('getMonitorError', () => {
    it('returns null when there are no incidents', () => {
      expect(getMonitorError('test', view({ test: {} }))).toBeNull();
    });

    it('returns null when last incident is closed', () => {
      const state = view({
        test: { incidents: [{ start: [1000], end: 2000, error: ['Error'] }] },
      });

      expect(getMonitorError('test', state)).toBeNull();
    });

    it('returns error message when incident is open', () => {
      const state = view({
        test: {
          status: 'down',
          incidents: [
            { start: [1000, 2000], end: undefined, error: ['First error', 'Second error'] },
          ],
        },
      });

      expect(getMonitorError('test', state)).toBe('Second error');
    });
  });

  describe('formatUptimeDisplay', () => {
    it('never rounds uptime below 100 up to 100%', () => {
      expect(formatUptimeDisplay(99.96, true, 1)).toBe('99.9%');
      expect(formatUptimeDisplay(99.996, true, 2)).toBe('99.99%');
      expect(formatUptimeDisplay(99.9999, true, 0)).toBe('99%');
    });

    it('rounds other values to the given decimals', () => {
      expect(formatUptimeDisplay(100, true, 2)).toBe('100.00%');
      expect(formatUptimeDisplay(98.76, true, 1)).toBe('98.8%');
      expect(formatUptimeDisplay(99.954, true, 2)).toBe('99.95%');
      expect(formatUptimeDisplay(0, true, 2)).toBe('0.00%');
    });

    it('names a monitor without uptime by whether it has started', () => {
      expect(formatUptimeDisplay(null, true, 2)).toBe('Starting...');
      expect(formatUptimeDisplay(null, false, 2)).toBe('Pending');
    });
  });
});

restoreAfterEach(pageZone, ['timezone']);

it('keeps the uptime bar day and percentage on UTC with Asia/Tokyo at 23:30 UTC', () => {
  pageZone.timezone = 'Asia/Tokyo';
  const now = Date.parse('2026-01-06T01:00:00Z') / 1000;
  const start = Date.parse('2026-01-05T23:30:00Z') / 1000;
  const state = view(
    {
      test: {
        startedAt: Date.parse('2026-01-05T00:00:00Z') / 1000,
        incidents: [{ start: [start], end: start + 600, error: ['HTTP 503'] }],
        latest: { time: start, loc: 'NRT', ping: 20 },
      },
    },
    now,
  );
  const days = generateDailyStatus('test', state);
  const day = days.find((item) => item.date.toISOString() === '2026-01-05T00:00:00.000Z');
  expect(day?.downtime).toBe(600_000);
  expect(day?.uptime).toBeCloseTo(99.305556);
  expect(day?.incidents[0]?.startTime).toBe('08:30');
  expect(day?.incidents[0]?.endTime).toBe('08:40');
  expect(days.at(-1)?.downtime).toBe(0);
  expect(calculateUptimePercent('test', state)).toBeCloseTo(99.333333);
});
