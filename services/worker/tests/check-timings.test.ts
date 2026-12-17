import { afterEach, expect, it, vi } from 'vite-plus/test';
import { isJsonObject, type Fetcher, type MonitorTarget } from '@flarewatch/shared';
import { checkExternalProxy } from '../src/checkers/proxy';
import { runChecks } from '../src/index';
import { createHub, hubNamespace } from './helpers/hub';
import { createWorkerDeps } from './helpers/worker-deps';

const start = 1_800_000_000_000;
const target: MonitorTarget = {
  id: 'secret-id',
  name: 'Private Monitor',
  method: 'GET',
  target: 'https://private.example.test/path',
};

async function delay(ms: number) {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function captureTiming(message: string) {
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  return () => {
    const entries = info.mock.calls
      .map(([line]): unknown => JSON.parse(String(line)))
      .filter(isJsonObject)
      .filter((entry) => entry.message === message);
    expect(entries).toHaveLength(1);
    const {
      timestamp: _timestamp,
      component: _component,
      message: _message,
      level: _level,
      ...fields
    } = entries[0]!;
    return fields;
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('separates probe wait, hub replies and failed operator delivery without logging private data', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const timing = captureTiming('Complete');
  const { hub } = createHub();
  const rpc = Object.assign(Object.create(hub) as typeof hub, {
    async recordEarly(...args: Parameters<typeof hub.recordEarly>) {
      await delay(10);
      return hub.recordEarly(...args);
    },
    async record(...args: Parameters<typeof hub.record>) {
      await delay(25);
      return hub.record(...args);
    },
    async confirmAlerts(...args: Parameters<typeof hub.confirmAlerts>) {
      await delay(5);
      return hub.confirmAlerts(...args);
    },
  });
  const fetcher: Fetcher = async (input) => {
    const fails = input === target.target;
    await delay(fails ? 50 : 1000);
    return new Response(null, { status: fails ? 503 : 200 });
  };
  vi.stubGlobal('fetch', async () => {
    await delay(70);
    return new Response('private payload', { status: 500 });
  });
  const deps = createWorkerDeps(
    {
      monitors: [
        target,
        { ...target, id: 'slow', target: 'https://slow.example.test' },
        { ...target, id: 'a', checkEveryMinutes: 2 },
      ],
      notification: { webhook: { url: 'https://hooks.example.test/private', payload: {} } },
    },
    { fetcher },
  );
  const pending = runChecks({ MONITOR_HUB: hubNamespace(rpc) }, deps, start);
  await vi.runAllTimersAsync();
  await pending;

  expect(hub.view().lastUpdate).toBe(start / 1000);
  expect(timing()).toEqual({
    monitors: 3,
    probes: 2,
    notProbed: 1,
    budgetSkipped: 0,
    runMs: 1030,
    probeBatchMs: 1000,
    firstProbeToRecordMs: 950,
    firstFailedProbeToRecordMs: 950,
    runStartToRecordReplyMs: 1025,
    hubRecordRpcMs: 25,
    deliveryAttempts: 1,
    deliverySuccesses: 0,
    earlyRecords: 1,
    earlyRecordRpcMs: 10,
    firstFailedProbeToEarlyAttemptMs: 10,
    alertConfirmationMs: 5,
  });
});

it('omits probe and delivery durations when no check ran', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  const timing = captureTiming('Complete');
  const { hub } = createHub();
  await runChecks(
    { MONITOR_HUB: hubNamespace(hub) },
    createWorkerDeps({ monitors: [{ ...target, id: 'a', checkEveryMinutes: 2 }] }),
    start,
  );
  expect(timing()).toEqual({
    monitors: 1,
    probes: 0,
    notProbed: 1,
    budgetSkipped: 0,
    runMs: 0,
    runStartToRecordReplyMs: 0,
    hubRecordRpcMs: 0,
    earlyRecords: 0,
    earlyRecordRpcMs: 0,
    deliveryAttempts: 0,
    deliverySuccesses: 0,
  });
});

it.each([true, false])(
  'times the full proxy call for success=%s without changing target latency',
  async (ok) => {
    vi.useFakeTimers();
    const timing = captureTiming('Proxy call timing');
    const result = { ok: true, latency: 12 };
    const pending = checkExternalProxy(
      target,
      'https://proxy.example.test/secret',
      { FLAREWATCH_PROXY_TOKEN: 'only-a-test' },
      async () => {
        await delay(20);
        if (!ok) throw new Error('test network refusal');
        return new Response(
          new ReadableStream({
            async start(controller) {
              await delay(30);
              controller.enqueue(
                new TextEncoder().encode(JSON.stringify({ location: 'test-edge', result })),
              );
              controller.close();
            },
          }),
        );
      },
    );
    await vi.runAllTimersAsync();
    if (ok) expect(await pending).toEqual({ location: 'test-edge', result });
    else expect(await pending).toMatchObject({ unreachable: true });
    expect(timing()).toEqual(
      ok
        ? { outcome: 'target-ok', proxyCallMs: 50, targetLatencyMs: 12 }
        : { outcome: 'proxy-failure', proxyCallMs: 20 },
    );
  },
);
