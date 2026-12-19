import { describe, expect, it } from 'vite-plus/test';
import { deadlineAfter, dueTimesAfter, nextDueAfter } from '../src/schedule';

const sec = (iso: string) => Date.parse(iso) / 1000;
const iso = (unixSec: number) => new Date(unixSec * 1000).toISOString();

describe('nextDueAfter', () => {
  it('adds the period to a period schedule', () => {
    expect(nextDueAfter({ periodSeconds: 3600 }, 1000)).toBe(4600);
  });

  it('follows the wall clock across the end of daylight saving time', () => {
    const schedule = { cron: '0 10 * * 0', timezone: 'America/Los_Angeles' };

    expect(nextDueAfter(schedule, sec('2026-10-25T17:05:00Z'))).toBe(sec('2026-11-01T18:00:00Z'));
  });

  it('is strictly after the given time', () => {
    const schedule = { cron: '0 10 * * 0', timezone: 'America/Los_Angeles' };

    expect(nextDueAfter(schedule, sec('2026-11-01T18:00:00Z'))).toBe(sec('2026-11-08T18:00:00Z'));
  });

  it('matches the day of month or the day of week when both are set', () => {
    expect(nextDueAfter({ cron: '0 10 1 * 1' }, sec('2026-12-01T10:00:00Z'))).toBe(
      sec('2026-12-07T10:00:00Z'),
    );
  });

  it('finds the next monthly run', () => {
    const schedule = { cron: '0 10 15 * *', timezone: 'America/Los_Angeles' };

    expect(nextDueAfter(schedule, sec('2026-12-15T18:30:00Z'))).toBe(sec('2027-01-15T18:00:00Z'));
  });
});

describe('deadlineAfter', () => {
  it('adds the grace to the next due time', () => {
    expect(deadlineAfter({ periodSeconds: 60, graceSeconds: 10 }, 100)).toBe(170);
    expect(
      deadlineAfter({ cron: '0 10 * * 3', graceSeconds: 3600 }, sec('2026-12-09T10:00:00Z')),
    ).toBe(sec('2026-12-16T11:00:00Z'));
  });
});

describe('nextDueAfter across calendar edges', () => {
  const dueTimes = (cron: string, timezone: string, from: string, until: string) =>
    dueTimesAfter({ cron, timezone }, sec(from), sec(until), 20).map(iso);

  it('is due at the first time after a spring-forward jump in Los Angeles', () => {
    // 2026-03-08 02:00 PST jumps to 03:00 PDT (10:00Z), so 02:30 does not exist.
    expect(
      dueTimes('30 2 * * *', 'America/Los_Angeles', '2026-03-07T00:00:00Z', '2026-03-10T00:00:00Z'),
    ).toEqual(['2026-03-07T10:30:00.000Z', '2026-03-08T10:00:00.000Z', '2026-03-09T09:30:00.000Z']);
    expect(
      nextDueAfter(
        { cron: '30 2 * * *', timezone: 'America/Los_Angeles' },
        sec('2026-03-07T10:30:00Z'),
      ),
    ).toBe(sec('2026-03-08T10:00:00Z'));
  });

  it('is due once on a fall-back day in Los Angeles for a fixed time', () => {
    // 2026-11-01 02:00 PDT falls back to 01:00 PST, so 01:30 happens twice but is due once.
    expect(
      dueTimes('30 1 * * *', 'America/Los_Angeles', '2026-10-31T12:00:00Z', '2026-11-03T00:00:00Z'),
    ).toEqual(['2026-11-01T08:30:00.000Z', '2026-11-02T09:30:00.000Z']);
  });

  it('is due at the first time after a spring-forward jump in Sydney', () => {
    // 2026-10-04 02:00 AEST jumps to 03:00 AEDT (2026-10-03T16:00Z).
    expect(
      dueTimes('30 2 * * *', 'Australia/Sydney', '2026-10-02T00:00:00Z', '2026-10-07T00:00:00Z'),
    ).toEqual([
      '2026-10-02T16:30:00.000Z',
      '2026-10-03T16:00:00.000Z',
      '2026-10-04T15:30:00.000Z',
      '2026-10-05T15:30:00.000Z',
      '2026-10-06T15:30:00.000Z',
    ]);
  });

  it('is due once on a fall-back day in Sydney for a fixed time', () => {
    // 2026-04-05 03:00 AEDT falls back to 02:00 AEST (2026-04-04T16:00Z), so 02:30 happens twice.
    expect(
      dueTimes('30 2 * * *', 'Australia/Sydney', '2026-04-03T00:00:00Z', '2026-04-08T00:00:00Z'),
    ).toEqual([
      '2026-04-03T15:30:00.000Z',
      '2026-04-04T15:30:00.000Z',
      '2026-04-05T16:30:00.000Z',
      '2026-04-06T16:30:00.000Z',
      '2026-04-07T16:30:00.000Z',
    ]);
  });

  it('skips months without a 31st', () => {
    expect(dueTimes('0 9 31 * *', 'UTC', '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z')).toEqual([
      '2026-01-31T09:00:00.000Z',
      '2026-03-31T09:00:00.000Z',
      '2026-05-31T09:00:00.000Z',
    ]);
    expect(nextDueAfter({ cron: '0 9 31 * *' }, sec('2026-01-31T09:00:00Z'))).toBe(
      sec('2026-03-31T09:00:00Z'),
    );
  });

  it("accepts croner's L for the last day of the month", () => {
    expect(dueTimes('0 9 L * *', 'UTC', '2026-01-01T00:00:00Z', '2026-05-01T00:00:00Z')).toEqual([
      '2026-01-31T09:00:00.000Z',
      '2026-02-28T09:00:00.000Z',
      '2026-03-31T09:00:00.000Z',
      '2026-04-30T09:00:00.000Z',
    ]);
  });

  it("accepts croner's # for the nth weekday of the month", () => {
    // The second Friday of the month.
    expect(dueTimes('0 9 * * 5#2', 'UTC', '2026-12-01T00:00:00Z', '2027-02-01T00:00:00Z')).toEqual([
      '2026-12-11T09:00:00.000Z',
      '2027-01-08T09:00:00.000Z',
    ]);
  });

  it.each(['2026-11-01T08:30:00Z', '2026-11-01T08:35:00Z', '2026-11-01T09:10:00Z'])(
    'skips the repeated 01:30 on fall-back day for a fixed-time job after %s',
    (after) => {
      const schedule = { cron: '30 1 * * *', timezone: 'America/Los_Angeles' };

      // 01:30 PDT (08:30Z) is the day's due time; the repeated 01:30 PST (09:30Z) is not, even from
      // 01:10 PST (09:10Z), in the repeated hour.
      expect(iso(nextDueAfter(schedule, sec(after)))).toBe('2026-11-02T09:30:00.000Z');
    },
  );
});

describe('dueTimesAfter', () => {
  it('returns period due times strictly after afterSec and keeps the latest up to limit', () => {
    const schedule = { periodSeconds: 60 };

    expect(dueTimesAfter(schedule, 160, 160 + 60 * 4 + 25, 10)).toEqual([220, 280, 340, 400]);
    expect(dueTimesAfter(schedule, 160, 160 + 60 * 1000 + 5, 3)).toEqual([
      160 + 60 * 998,
      160 + 60 * 999,
      160 + 60 * 1000,
    ]);
    expect(dueTimesAfter(schedule, 160, 219, 10)).toEqual([]);
  });

  it('excludes a cron fire on afterSec and includes one on untilSec', () => {
    const schedule = { cron: '0 * * * *' };

    expect(
      dueTimesAfter(schedule, sec('2026-12-09T10:00:00Z'), sec('2026-12-09T12:00:00Z'), 10).map(
        iso,
      ),
    ).toEqual(['2026-12-09T11:00:00.000Z', '2026-12-09T12:00:00.000Z']);

    expect(
      dueTimesAfter(schedule, sec('2026-12-09T10:00:01Z'), sec('2026-12-09T11:59:59Z'), 10).map(
        iso,
      ),
    ).toEqual(['2026-12-09T11:00:00.000Z']);
  });

  it('trims oldest cron due times over limit and returns empty when none fall in range', () => {
    const schedule = { cron: '0 10 * * 3' };
    const afterSec = sec('2026-12-10T06:00:00Z');
    const untilSec = sec('2026-12-23T12:00:00Z');

    expect(dueTimesAfter(schedule, afterSec, untilSec, 10).map(iso)).toEqual([
      '2026-12-16T10:00:00.000Z',
      '2026-12-23T10:00:00.000Z',
    ]);
    expect(dueTimesAfter(schedule, afterSec, untilSec, 1).map(iso)).toEqual([
      '2026-12-23T10:00:00.000Z',
    ]);
    expect(
      dueTimesAfter(
        { cron: '0 10 * * *' },
        sec('2026-12-09T10:01:00Z'),
        sec('2026-12-10T09:59:00Z'),
        10,
      ),
    ).toEqual([]);
  });

  it('steps business-hours cron in America/Los_Angeles across a weekend', () => {
    const schedule = { cron: '0 9-17 * * 1-5', timezone: 'America/Los_Angeles' };

    // Friday 2026-12-11 16:00 & 17:00 PST (UTC-8), then Monday 2026-12-14 09:00 PST.
    expect(
      dueTimesAfter(schedule, sec('2026-12-11T23:00:00Z'), sec('2026-12-14T17:00:00Z'), 10).map(
        iso,
      ),
    ).toEqual(['2026-12-12T00:00:00.000Z', '2026-12-12T01:00:00.000Z', '2026-12-14T17:00:00.000Z']);
  });

  it('uses OR semantics for day of month and day of week', () => {
    const schedule = { cron: '0 10 1 * 1' };

    expect(
      dueTimesAfter(schedule, sec('2026-12-01T00:00:00Z'), sec('2026-12-15T00:00:00Z'), 10).map(
        iso,
      ),
    ).toEqual(['2026-12-01T10:00:00.000Z', '2026-12-07T10:00:00.000Z', '2026-12-14T10:00:00.000Z']);
  });

  it('omits wildcard and step fires inside the hour skipped by spring-forward', () => {
    const timezone = 'America/Los_Angeles';
    const range = (cron: string, until: string) =>
      dueTimesAfter({ cron, timezone }, sec('2026-03-08T07:00:00Z'), sec(until), 20).map(iso);

    // 02:00 PST jumps to 03:00 PDT (10:00Z): there is no 02:30, and nothing is moved to 03:00 or 03:30.
    expect(range('30 * * * *', '2026-03-08T12:00:00Z')).toEqual([
      '2026-03-08T07:30:00.000Z',
      '2026-03-08T08:30:00.000Z',
      '2026-03-08T09:30:00.000Z',
      '2026-03-08T10:30:00.000Z',
      '2026-03-08T11:30:00.000Z',
    ]);
    expect(range('*/15 2 * * *', '2026-03-08T12:00:00Z')).toEqual([]);
    expect(iso(nextDueAfter({ cron: '*/15 2 * * *', timezone }, sec('2026-03-08T07:00:00Z')))).toBe(
      '2026-03-09T09:00:00.000Z',
    );
  });

  it('returns both occurrences of the repeated hour across DST fall-back for a stepped minute', () => {
    const schedule = { cron: '*/30 1 * * *', timezone: 'America/Los_Angeles' };

    // On 2026-11-01 America/Los_Angeles falls back from 02:00 PDT (UTC-7) to 01:00 PST (UTC-8).
    // Because */30 is a step in the minute field, croner fires on every matching wall-clock time
    // that exists: 01:00/01:30 PDT (08:00Z/08:30Z) and 01:00/01:30 PST (09:00Z/09:30Z).
    expect(
      dueTimesAfter(schedule, sec('2026-11-01T07:00:00Z'), sec('2026-11-01T11:00:00Z'), 10).map(
        iso,
      ),
    ).toEqual([
      '2026-11-01T08:00:00.000Z',
      '2026-11-01T08:30:00.000Z',
      '2026-11-01T09:00:00.000Z',
      '2026-11-01T09:30:00.000Z',
    ]);
  });

  it('returns at most the latest limit cron fires, oldest first', () => {
    const schedule = { cron: '*/15 * * * *' };

    expect(
      dueTimesAfter(schedule, sec('2026-12-09T00:00:00Z'), sec('2026-12-09T03:00:00Z'), 3).map(iso),
    ).toEqual(['2026-12-09T02:30:00.000Z', '2026-12-09T02:45:00.000Z', '2026-12-09T03:00:00.000Z']);
  });

  it('returns empty for an empty, inverted range or non-positive limit', () => {
    expect(dueTimesAfter({ periodSeconds: 60 }, 200, 100, 10)).toEqual([]);
    expect(dueTimesAfter({ periodSeconds: 60 }, 100, 100, 10)).toEqual([]);
    expect(dueTimesAfter({ periodSeconds: 60 }, 100, 200, 0)).toEqual([]);
    expect(dueTimesAfter({ periodSeconds: 60 }, 100, 200, -1)).toEqual([]);
    expect(
      dueTimesAfter(
        { cron: '0 10 * * *' },
        sec('2026-12-09T11:00:00Z'),
        sec('2026-12-09T10:00:00Z'),
        10,
      ),
    ).toEqual([]);
    expect(
      dueTimesAfter(
        { cron: '0 10 * * *' },
        sec('2026-12-09T10:00:00Z'),
        sec('2026-12-09T10:00:00Z'),
        10,
      ),
    ).toEqual([]);
    expect(
      dueTimesAfter(
        { cron: '0 10 * * *' },
        sec('2026-12-09T10:00:00Z'),
        sec('2026-12-10T10:00:00Z'),
        0,
      ),
    ).toEqual([]);
  });
});
