import { expect, it } from 'vite-plus/test';
import { replay, scenarios } from '../helpers/lifecycle-replay';
import baseline from '../fixtures/hub-lifecycle-logs.json';

for (const [name, sequence, options] of scenarios) {
  it('replays ' + name + ' through the public hub', () => {
    const first = new Map<string, { run: number; at: number }>();
    const expected = structuredClone(baseline.find((entry) => entry.name === name)!.log);
    for (const entry of expected) {
      for (const alert of [
        ...('alerts' in entry ? (entry.alerts ?? []) : []),
        ...('outcomes' in entry ? (entry.outcomes ?? []) : []),
      ]) {
        if (alert.kind !== 'down') continue;
        const id = JSON.stringify([alert.incident, alert.reopenedAt]);
        const original = first.get(id);
        if (!original && 'now' in entry) first.set(id, { run: alert.run, at: entry.now });
        if (original && original.run !== alert.run) Object.assign(alert, { downAt: original.at });
      }
    }
    expect(replay(sequence, options)).toEqual(expected);
  });
}
