import { describe, expect, it } from 'vite-plus/test';
import { isHubView, isVisitorView, parseHeartbeatSignal, parseHeartbeatState } from '../src/config';
import { isJsonObject } from '../src/utils';

const signal = {
  lastSuccess: 100,
  lastFail: 80,
  lastStart: 90,
  message: 'disk full',
  runs: [{ at: 100, outcome: 'ok', startedAt: 90 }],
};

describe('stored heartbeat parsing', () => {
  it('strips foreign signal and run fields without losing known fields', () => {
    expect(
      parseHeartbeatSignal({
        ...signal,
        status: 'down',
        deadline: 1,
        misses: [1],
        foreign: true,
        runs: [{ ...signal.runs[0], foreign: true }],
      }),
    ).toEqual(signal);
  });

  it('strips foreign state and run fields without losing known fields', () => {
    const state = { ...signal, status: 'running', deadline: 120, misses: [70] };
    expect(
      parseHeartbeatState({
        ...state,
        foreign: true,
        runs: [{ ...signal.runs[0], foreign: true }],
      }),
    ).toEqual(state);
  });

  it('keeps how late a run was', () => {
    const late = { ...signal, runs: [{ at: 200, outcome: 'late', startedAt: 190, lateSec: 30 }] };
    expect(parseHeartbeatSignal(late)).toEqual(late);
    expect(parseHeartbeatState({ ...late, status: 'up' })).toEqual({ ...late, status: 'up' });
  });

  it('keeps valid exit codes from 1 to 255', () => {
    for (const exitCode of [1, 3, 255]) {
      const withCode = { ...signal, exitCode };
      expect(parseHeartbeatSignal(withCode)).toEqual(withCode);
      expect(parseHeartbeatState({ ...withCode, status: 'down' })).toEqual({
        ...withCode,
        status: 'down',
      });
    }
  });

  it.each(
    [
      null,
      [],
      'signal',
      { lastSuccess: 'now' },
      { lastFail: null },
      { lastStart: false },
      { message: 1 },
      { exitCode: 0 },
      { exitCode: 256 },
      { exitCode: 1.5 },
      { exitCode: '3' },
      { runs: {} },
      { runs: [{ outcome: 'ok' }] },
      { runs: [{ at: 1, outcome: 'unknown' }] },
      { runs: [{ at: 1, outcome: 'ok', startedAt: 'now' }] },
      { runs: [{ at: 1, outcome: 'late', lateSec: 'soon' }] },
      { lastSuccess: Infinity },
      { lastFail: NaN },
    ].map((value: unknown) => ({ value })),
  )('rejects malformed stored signal %j in both parsers', ({ value }) => {
    expect(parseHeartbeatSignal(value)).toBeNull();
    expect(parseHeartbeatState(value)).toBeNull();
    if (isJsonObject(value)) {
      expect(parseHeartbeatState({ ...value, status: 'up' })).toBeNull();
    }
  });

  it.each([
    { status: 'unknown' },
    { status: 'up', deadline: 'now' },
    { status: 'up', misses: [null] },
    { status: 'up', misses: 'none' },
    {},
  ])('rejects malformed stored state %j', (value) => {
    expect(parseHeartbeatState(value)).toBeNull();
  });
});

describe('hub view guards', () => {
  const viewWith = (run: unknown) => ({
    lastUpdate: 300,
    maintenances: [],
    announcements: [],
    monitors: {
      backup: { status: 'up', incidents: [], heartbeat: { status: 'up', runs: [run] } },
    },
  });

  it.each([isHubView, isVisitorView])('accepts a run with a numeric lateSec', (guard) => {
    expect(guard(viewWith({ at: 200, outcome: 'late', lateSec: 30 }))).toBe(true);
  });

  it.each([isHubView, isVisitorView])('rejects a run whose lateSec is not a number', (guard) => {
    for (const lateSec of ['soon', null, NaN]) {
      expect(guard(viewWith({ at: 200, outcome: 'late', lateSec }))).toBe(false);
    }
  });
});
