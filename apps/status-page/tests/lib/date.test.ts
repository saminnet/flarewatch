import { pageZone } from '@/lib/page-zone';
import { restoreAfterEach } from '../helpers/config';
import { describe, it, expect } from 'vite-plus/test';
import {
  formatUtc,
  formatPageDate,
  formatPageTime,
  isValidYearMonth,
  shiftYearMonth,
  getUtcMonthBounds,
  generateCalendarGrids,
  formatDuration,
  formatCadence,
  scheduleLabel,
} from '@/lib/date';

describe('isValidYearMonth', () => {
  it('accepts valid year-month strings', () => {
    expect(isValidYearMonth('2024-01')).toBe(true);
    expect(isValidYearMonth('2024-12')).toBe(true);
    expect(isValidYearMonth('1999-06')).toBe(true);
  });

  it('rejects invalid formats', () => {
    expect(isValidYearMonth('2024-1')).toBe(false);
    expect(isValidYearMonth('24-01')).toBe(false);
    expect(isValidYearMonth('2024/01')).toBe(false);
    expect(isValidYearMonth('invalid')).toBe(false);
    expect(isValidYearMonth(null)).toBe(false);
    expect(isValidYearMonth(undefined)).toBe(false);
  });

  it('rejects invalid month values', () => {
    expect(isValidYearMonth('2024-00')).toBe(false);
    expect(isValidYearMonth('2024-13')).toBe(false);
  });
});

describe('shiftYearMonth', () => {
  it('shifts months forward', () => {
    expect(shiftYearMonth('2024-01', 1)).toBe('2024-02');
    expect(shiftYearMonth('2024-06', 3)).toBe('2024-09');
  });

  it('shifts months backward', () => {
    expect(shiftYearMonth('2024-03', -1)).toBe('2024-02');
    expect(shiftYearMonth('2024-06', -3)).toBe('2024-03');
  });

  it('handles year boundaries', () => {
    expect(shiftYearMonth('2024-12', 1)).toBe('2025-01');
    expect(shiftYearMonth('2024-01', -1)).toBe('2023-12');
    expect(shiftYearMonth('2024-06', 12)).toBe('2025-06');
  });
});

describe('getUtcMonthBounds', () => {
  it('returns correct month boundaries', () => {
    const { monthStart, monthEnd } = getUtcMonthBounds('2024-01');
    expect(monthStart.toISOString()).toBe('2024-01-01T00:00:00.000Z');
    expect(monthEnd.toISOString()).toBe('2024-01-31T23:59:59.999Z');
  });

  it('handles February in leap year', () => {
    const { monthEnd } = getUtcMonthBounds('2024-02');
    expect(monthEnd.getUTCDate()).toBe(29);
  });

  it('handles February in non-leap year', () => {
    const { monthEnd } = getUtcMonthBounds('2023-02');
    expect(monthEnd.getUTCDate()).toBe(28);
  });
});

describe('generateCalendarGrids', () => {
  it.each([
    {
      month: '2024-02',
      weeks: 5,
      first: [null, null, null, 1, 2, 3, 4],
      last: [26, 27, 28, 29, null, null, null],
    },
    {
      month: '2023-10',
      weeks: 6,
      first: [null, null, null, null, null, null, 1],
      last: [30, 31, null, null, null, null, null],
    },
    {
      month: '2024-04',
      weeks: 5,
      first: [1, 2, 3, 4, 5, 6, 7],
      last: [29, 30, null, null, null, null, null],
    },
  ])(
    'aligns $month Monday-first and marks UTC today and future days',
    ({ month, weeks, first, last }) => {
      const [grid] = generateCalendarGrids(new Date(`${month}-15T23:59:59Z`), 1);

      expect(grid?.yearMonth).toBe(month);
      expect(grid?.weeks).toHaveLength(weeks);
      expect(grid?.weeks.every((week) => week.length === 7)).toBe(true);
      expect(grid?.weeks[0]?.map((day) => day?.date.getUTCDate() ?? null)).toEqual(first);
      expect(grid?.weeks.at(-1)?.map((day) => day?.date.getUTCDate() ?? null)).toEqual(last);
      const days = grid?.weeks.flat().filter((day) => day !== null) ?? [];
      expect(days.filter((day) => day.isToday).map((day) => day.date.toISOString())).toEqual([
        `${month}-15T00:00:00.000Z`,
      ]);
      for (const day of days) expect(day.isFuture).toBe(day.date.getUTCDate() > 15);
    },
  );

  it('rolls months back across a year boundary', () => {
    const grids = generateCalendarGrids(new Date('2025-03-15T12:00:00Z'), 3, '2025-01');

    expect(grids.map((grid) => grid.yearMonth)).toEqual(['2024-11', '2024-12', '2025-01']);
    expect(grids.map((grid) => grid.weeks.flat().filter(Boolean).length)).toEqual([30, 31, 31]);
    expect(
      grids.map((grid) => grid.weeks.flat().find(Boolean)?.date.toISOString().slice(0, 10)),
    ).toEqual(['2024-11-01', '2024-12-01', '2025-01-01']);
  });
});

describe('formatCadence', () => {
  it('picks the shortest unit that divides the period evenly', () => {
    expect(formatCadence(900)).toBe('15m');
    expect(formatCadence(1800)).toBe('30m');
    expect(formatCadence(3600)).toBe('1h');
    expect(formatCadence(86400)).toBe('24h');
    expect(formatCadence(604800)).toBe('7d');
  });

  it('renders zero as 0s instead of 0h', () => {
    expect(formatCadence(0)).toBe('0s');
  });

  it('falls back to seconds for odd values', () => {
    expect(formatCadence(90)).toBe('90s');
  });

  it('prefers the larger unit when both divide', () => {
    expect(formatCadence(172800)).toBe('2d');
  });
});

describe('scheduleLabel', () => {
  it('reads a period schedule as Every', () => {
    expect(scheduleLabel({ periodSeconds: 86400 })).toBe('Every 24h');
  });

  it('reads a cron schedule with its time zone', () => {
    expect(scheduleLabel({ cron: '0 10 * * 3', timezone: 'America/Los_Angeles' })).toBe(
      '0 10 * * 3 (America/Los_Angeles)',
    );
  });

  it('reads a cron schedule without a time zone as UTC', () => {
    expect(scheduleLabel({ cron: '0 10 * * 3' })).toBe('0 10 * * 3 (UTC)');
  });

  it('has no label for a monitor without a schedule', () => {
    expect(scheduleLabel({})).toBeUndefined();
  });
});

describe('formatDuration', () => {
  it('formats seconds', () => {
    expect(formatDuration(5000)).toBe('5s');
    expect(formatDuration(45000)).toBe('45s');
  });

  it('formats minutes and seconds', () => {
    expect(formatDuration(90000)).toBe('1m 30s');
    expect(formatDuration(125000)).toBe('2m 5s');
  });

  it('keeps a zero secondary unit unpadded', () => {
    expect(formatDuration(240000)).toBe('4m 0s');
    expect(formatDuration(7200000)).toBe('2h 0m');
    expect(formatDuration(3660000)).toBe('1h 1m');
  });

  it('formats hours and minutes', () => {
    expect(formatDuration(4320000)).toBe('1h 12m');
  });

  it('formats days and hours', () => {
    expect(formatDuration(90000000)).toBe('1d 1h');
    expect(formatDuration(86400000)).toBe('1d 0h');
  });

  it('handles zero and negative values', () => {
    expect(formatDuration(0)).toBe('0m');
    expect(formatDuration(-1000)).toBe('0m');
  });

  it('respects minUnit option', () => {
    expect(formatDuration(30000, { minUnit: 'minutes' })).toBe('0m');
    expect(formatDuration(90000, { minUnit: 'minutes' })).toBe('1m');
  });
});

restoreAfterEach(pageZone, ['timezone']);

describe('page date formatting', () => {
  it.each([
    ['MMMM yyyy', 'September 2026'],
    ['MMM yyyy', 'Sep 2026'],
    ['MMM d, yyyy', 'Sep 16, 2026'],
    ['HH:mm', '07:02'],
    ['MMM d, yyyy HH:mm z', 'Sep 16, 2026 07:02 UTC'],
    ['MMM d, HH:mm', 'Sep 16, 07:02'],
    ['HH:mm z', '07:02 UTC'],
  ] as const)('preserves captured UTC output for %s without a setting', (pattern, expected) => {
    delete pageZone.timezone;
    const date = new Date('2026-09-16T07:02:42Z');
    expect(formatUtc(date, pattern)).toBe(expected);
    expect(formatPageDate(date, pattern)).toBe(expected);
    expect(formatPageTime(date.getTime() / 1000)).toBe('Sep 16, 07:02 UTC');
  });

  it('uses the page zone for displayed times and UTC for calendar labels', () => {
    pageZone.timezone = 'America/Los_Angeles';
    const date = new Date('2026-01-05T02:00:00Z');
    expect(formatPageDate(date, 'MMM d, yyyy HH:mm z')).toBe('Jan 4, 2026 18:00 UTC-8');
    expect(formatPageTime(date.getTime() / 1000)).toBe('Jan 4, 18:00 UTC-8');
    expect(formatUtc(date, 'MMM d, yyyy')).toBe('Jan 5, 2026');
    expect(getUtcMonthBounds('2026-01').monthStart.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(generateCalendarGrids(date, 1)[0]?.label).toBe('January 2026');
  });
});
