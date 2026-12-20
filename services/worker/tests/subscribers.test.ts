import {
  cloudflareSender,
  type SubscriberEmailBinding,
} from '../src/notifications/subscriber-sender';
import { subscriberMail } from '../src/notifications/subscriber-mail';
import * as z from 'zod/mini';
import { describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { handleSubscriberRequest } from '../src/subscriber-routes';
import { createHub, hubNamespace } from './helpers/hub';
import { check, down, up } from './helpers/check-records';

const T = 1_736_942_400;
const policy = { gracePeriodSeconds: 0, skipIds: [], skipErrorChanges: false };

function outbox(db: ReturnType<typeof createHub>['db']) {
  return db.prepare('SELECT kind, payload FROM subscriber_outbox ORDER BY id').all();
}

describe('subscriber storage', () => {
  it('keeps signup idempotent and counts pending addresses against the cap', () => {
    const { hub, db } = createHub();
    expect(hub.subscribe('one@example.com', T, 2)).toBe(true);
    expect(hub.subscribe('one@example.com', T, 2)).toBe(false);
    expect(hub.subscribe('two@example.com', T, 2)).toBe(true);
    expect(hub.confirmSubscriber('one@example.com', '1', T + 1)).toBe(true);
    expect(hub.subscribe('three@example.com', T, 2)).toBe(false);
    expect(hub.subscriberCount()).toBe(1);
    expect(outbox(db)).toHaveLength(2);
  });

  it('expires pending addresses and their confirmations at 24 hours', () => {
    const { hub, db } = createHub();
    hub.subscribe('one@example.com', T, 1);
    expect(hub.confirmSubscriber('one@example.com', '1', T + 86400)).toBe(false);
    expect(outbox(db)).toEqual([]);
    expect(hub.subscribe('two@example.com', T + 86400, 1)).toBe(true);
    expect(hub.confirmSubscriber('two@example.com', '1', T + 86401)).toBe(false);
  });

  it('enqueues once despite webhook retries and queues recovery despite webhook failure', () => {
    const { hub, db } = createHub();
    const first = hub.record(T, [check('api', down())], policy, true);
    hub.confirmAlerts(first.alerts.map((alert) => ({ ...alert, delivered: false })));
    hub.record(T + 60, [check('api', down())], policy, true);
    const recovered = hub.record(T + 120, [check('api', up())], policy, true);
    expect(recovered.alerts).toEqual([]);
    expect(outbox(db).map(({ kind }) => kind)).toEqual(['down', 'recovered']);
  });

  it('excludes private monitors, private descendants and raw errors from the stored payload', () => {
    const { hub, db } = createHub();
    const root = check('api', down('private error'));
    const child = check('secret', down());
    child.monitor.private = true;
    child.monitor.dependsOn = ['api'];
    hub.record(T, [root, child], policy, true);
    expect(outbox(db)).toHaveLength(1);
    expect(JSON.stringify(outbox(db))).not.toContain('secret');
    expect(JSON.stringify(outbox(db))).not.toContain('private error');
  });
});

const mailEnv = {
  RESEND_API_KEY: 'test-key',
  SUBSCRIBER_SECRET: 'test-secret',
  PUBLIC_ORIGIN: 'https://status.example.com',
};
const settings = { from: 'status@example.com', dailySendCap: 200 };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function subscriberAlarmFixture(send: SubscriberEmailBinding['send']) {
  const env = { ...mailEnv, SUBSCRIBER_EMAIL: { send } };
  const { ctx, storage, db, hub } = createHub(undefined, env);
  const tasks: Promise<unknown>[] = [];
  ctx.waitUntil = (task) => {
    tasks.push(task.catch((error: unknown) => error));
  };
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const page = { subscribers: { ...settings, provider: 'cloudflare' as const, dailySendCap: 4 } };
  const settle = () => Promise.all(tasks.splice(0));
  return { hub, db, env, storage, page, settle };
}

function confirmed(db: ReturnType<typeof createHub>['db'], count: number) {
  for (let id = 1; id <= count; id++) {
    db.prepare(
      "INSERT INTO subscribers (email, state, created_at, confirmed_at) VALUES (?, 'confirmed', ?, ?)",
    ).run(`person${id}@example.com`, T - 10, T - 1);
  }
}

function captureMail(afterSend?: (index: number) => void) {
  const sent: {
    body: { to: string[]; text: string; html: string; headers: Record<string, string> }[];
    key: string | null;
  }[] = [];
  const network = vi.fn<typeof fetch>(async (_url, init) => {
    const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '');
    const messages = z
      .array(
        z.object({
          to: z.array(z.string()),
          text: z.string(),
          html: z.string(),
          headers: z.record(z.string(), z.string()),
        }),
      )
      .parse(body);
    sent.push({ body: messages, key: new Headers(init?.headers).get('Idempotency-Key') });
    afterSend?.(sent.length);
    return Response.json({ data: messages.map((_, index) => ({ id: `mail-${index}` })) });
  });
  vi.stubGlobal('fetch', network);
  return { sent, network };
}

describe('subscriber outbox action sequences', () => {
  async function droppedConfirmation(code: string, failures: number) {
    const mail: string[] = [];
    const { hub, db, env, page, settle } = subscriberAlarmFixture(async ({ text }) => {
      mail.push(text);
      if (mail.length <= failures) throw Object.assign(new Error('refused'), { code });
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.setSystemTime(T * 1000);
    page.subscribers.dailySendCap = 8;
    const config = { ...page, subscribers: { ...page.subscribers, maxSubscribers: 1 } };
    hub.record(T, [check('api', up())], policy, true, page);
    const post = (path: string, body: string | null = null) =>
      handleSubscriberRequest(
        new Request('https://internal/subscribers' + path, { method: 'POST', body }),
        { ...env, MONITOR_HUB: hubNamespace(hub) },
        config,
      );
    const signup = () => post('', JSON.stringify({ email: 'retry@example.com' }));
    expect((await signup()).status).toBe(200);
    await settle();
    for (const delay of [0, 30, 90].slice(0, failures)) {
      vi.setSystemTime((T + delay) * 1000);
      await hub.alarm();
    }
    expect(mail).toHaveLength(failures);
    const confirm = (text: string) => {
      const link = text.split(/\s+/).find((word) => word.includes('/subscribe/confirm?'));
      return post('/confirm' + new URL(link!).search);
    };
    return { hub, db, signup, confirm, mail, settle };
  }

  it.each([
    ['E_SENDER_NOT_VERIFIED', 1, 86399, 200],
    ['E_FIXTURE_UNKNOWN', 3, 86399, 200],
    ['E_FIXTURE_UNKNOWN', 3, 86400, 400],
  ] as const)(
    'checks the original link after %s at %i attempts and %i seconds',
    async (code, failures, age, status) => {
      const { hub, db, confirm, mail } = await droppedConfirmation(code, failures);
      vi.setSystemTime((T + age) * 1000);
      expect((await confirm(mail[0]!)).status).toBe(status);
      expect(hub.subscriberCount()).toBe(status === 200 ? 1 : 0);
      expect(db.prepare('SELECT subscriber_id FROM dropped_confirmations').all()).toEqual([]);
    },
  );

  it.each([
    ['E_SENDER_NOT_VERIFIED', 1],
    ['E_SENDER_DOMAIN_NOT_AVAILABLE', 1],
    ['E_FIXTURE_UNKNOWN', 3],
  ] as const)('accepts only the retry email link after %s', async (code, failures) => {
    const { hub, signup, confirm, mail, settle } = await droppedConfirmation(code, failures);
    expect((await signup()).status).toBe(200);
    expect(hub.subscribe('retry@example.com', T + 90)).toBe(false);
    await settle();
    await hub.alarm();
    expect(mail).toHaveLength(failures + 1);
    expect((await confirm(mail[0]!)).status).toBe(400);
    expect((await confirm(mail[failures]!)).status).toBe(200);
    expect(hub.subscriberCount()).toBe(1);
  });

  it.each(['pending', 'confirmed', 'replaced'])(
    'handles a dropped confirmation when the original signup is %s',
    async (signup) => {
      const email = 'retry@example.com';
      let attempts = 0;
      const { hub, db, page, settle } = subscriberAlarmFixture(async () => {
        attempts++;
        if (attempts === 3) {
          if (signup === 'confirmed') hub.confirmSubscriber(email, '1', T + 90);
          if (signup === 'replaced') {
            hub.unsubscribe(email);
            hub.subscribe(email, T + 90);
          }
        }
        if (attempts <= 3) throw new Error('recipient refused');
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      page.subscribers.dailySendCap = 8;
      hub.record(T, [check('api', up())], policy, true, page);
      hub.subscribe(email, T);
      await settle();
      for (const delay of [0, 30, 90]) {
        vi.setSystemTime((T + delay) * 1000);
        await hub.alarm();
      }
      expect(hub.subscribe(email, T + 90)).toBe(signup === 'pending');
      if (signup === 'confirmed') {
        expect(hub.subscriberCount()).toBe(1);
        expect(attempts).toBe(3);
      } else {
        await settle();
        await hub.alarm();
        expect(attempts).toBe(4);
        expect(hub.confirmSubscriber(email, '1', T + 91)).toBe(false);
        expect(hub.confirmSubscriber(email, '2', T + 91)).toBe(true);
      }
      expect(outbox(db)).toEqual([]);
    },
  );

  it('refuses the first address repeatedly but delivers to the second recipient and the next row', async () => {
    const attempted: string[] = [];
    const { hub, db, env, page, settle } = subscriberAlarmFixture(async ({ to }) => {
      attempted.push(to[0]!);
      if (to[0] === 'person1@example.com')
        throw Object.assign(new Error(`refused ${to[0]}`), { code: 'E_FIXTURE_UNKNOWN' });
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    confirmed(db, 2);
    hub.subscribe('pending@example.com', T);
    hub.record(T, [check('api', down())], policy, true, page);
    await settle();
    for (const delay of [0, 30, 90, 150]) {
      vi.setSystemTime((T + delay) * 1000);
      await createHub(db, env).hub.alarm();
    }
    expect(attempted).toEqual([
      'person1@example.com',
      'person1@example.com',
      'person1@example.com',
      'person2@example.com',
    ]);
    vi.setSystemTime((Math.floor(T / 86400) + 1) * 86400000);
    await createHub(db, env).hub.alarm();
    expect(attempted.slice(4)).toEqual(['pending@example.com']);
    const skips = log.mock.calls.filter(([message]) =>
      String(message).includes('recipient skipped'),
    );
    expect(skips).toHaveLength(1);
    expect(JSON.stringify(skips)).not.toContain('person1@example.com');
  });

  it('bounds refusals after changing providers with a deferred Resend batch', async () => {
    const attempted: string[] = [];
    const { hub, db, env, page, settle } = subscriberAlarmFixture(async ({ to }) => {
      attempted.push(to[0]!);
      if (to[0] === 'person1@example.com') throw new Error('recipient refused');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    confirmed(db, 2);
    const records = [check('api', down())];
    const resend = { subscribers: settings };
    vi.stubGlobal('fetch', async () =>
      Response.json({ name: 'daily_quota_exceeded' }, { status: 429 }),
    );
    hub.record(T, records, policy, true, resend);
    await settle();
    vi.setSystemTime(T * 1000);
    await hub.alarm();
    const midnight = (Math.floor(T / 86400) + 1) * 86400;
    hub.record(midnight, records, policy, true, page);
    await settle();
    for (const delay of [0, 30, 90]) {
      vi.setSystemTime((midnight + delay) * 1000);
      await createHub(db, env).hub.alarm();
    }
    expect(attempted).toEqual([
      'person1@example.com',
      'person1@example.com',
      'person1@example.com',
      'person2@example.com',
    ]);
  });

  it.each(['off', 'private', 'private monitor', 'off with a legacy queue row'] as const)(
    'recovers while %s, then enables and drains without stale news',
    async (mode) => {
      const sent: string[] = [];
      const { hub, db, env, page, settle } = subscriberAlarmFixture(async ({ subject }) => {
        sent.push(subject);
      });
      confirmed(db, 1);
      const failed = hub.record(T, [check('api', down())], policy, true, page);
      hub.confirmAlerts(failed.alerts.map((alert) => ({ ...alert, delivered: true })));
      if (mode === 'off with a legacy queue row') {
        db.exec('UPDATE incidents SET subscriber_down_id = 0');
      }
      const paused =
        mode === 'off' || mode === 'off with a legacy queue row'
          ? {}
          : mode === 'private'
            ? { ...page, visibility: 'private' as const }
            : page;
      const passing = check('api', up());
      const failing = check('api', down());
      if (mode === 'private monitor') passing.monitor.private = failing.monitor.private = true;
      hub.record(T + 30, [failing], policy, mode === 'private monitor', paused);
      hub.record(T + 60, [passing], policy, mode === 'private monitor', paused);
      await settle();
      const restarted = createHub(db, env).hub;
      restarted.record(T + 120, [check('api', up())], policy, true, page);
      vi.setSystemTime((T + 120) * 1000);
      await restarted.alarm();
      expect(sent).toEqual([]);
      expect(outbox(db)).toEqual([]);
    },
  );

  it('discards queued outage mail when a removed monitor returns healthy before delivery', async () => {
    const sent: string[] = [];
    const { hub, db, env, page, settle } = subscriberAlarmFixture(async ({ subject }) => {
      sent.push(subject);
    });
    confirmed(db, 1);
    hub.record(T, [check('api', down())], policy, true, page);
    expect(outbox(db)).toHaveLength(1);
    hub.record(T + 60, [check('other', up())], policy, true, page);
    await settle();
    const restarted = createHub(db, env).hub;
    restarted.record(T + 120, [check('api', up()), check('other', up())], policy, true, page);
    vi.setSystemTime((T + 120) * 1000);
    await restarted.alarm();
    expect(sent).toEqual([]);
    expect(outbox(db)).toEqual([]);
  });

  it('does not send a legacy down notice again after a disabled recovery and a reopen', async () => {
    const sent: string[] = [];
    const { hub, db, page, settle } = subscriberAlarmFixture(async ({ subject }) => {
      sent.push(subject);
    });
    confirmed(db, 1);
    const failed = hub.record(T, [check('api', down())], policy, true, page);
    hub.confirmAlerts(failed.alerts.map((alert) => ({ ...alert, delivered: true })));
    db.exec('UPDATE incidents SET subscriber_down_id = 0');
    hub.record(T + 60, [check('api', up())], policy, false, {});
    hub.record(T + 120, [check('api', down())], policy, true, page);
    await settle();
    vi.setSystemTime((T + 120) * 1000);
    await hub.alarm();
    expect(sent).toEqual(['api is down']);
    expect(outbox(db)).toEqual([]);
  });

  it('repairs a failed enqueue wakeup after restart on unchanged checks without routine alarm writes', async () => {
    const sent: string[] = [];
    const { hub, db, env, storage, page, settle } = subscriberAlarmFixture(async ({ subject }) => {
      sent.push(subject);
    });
    confirmed(db, 1);
    const failure = new Error('injected alarm failure');
    const arm = vi.spyOn(storage, 'setAlarm').mockRejectedValue(failure);
    hub.record(T, [check('api', down())], policy, true, page);
    expect(await settle()).toContain(failure);
    arm.mockRestore();
    const restarted = createHub(db, env);
    const initial = vi.spyOn(restarted.storage, 'setAlarm');
    restarted.hub.record(T + 60, [check('api', down())], policy, true, page);
    await Promise.resolve();
    expect(await restarted.storage.getAlarm()).toBe((T + 60) * 1000);
    restarted.hub.record(T + 61, [check('api', down())], policy, true, page);
    await Promise.resolve();
    expect(initial).toHaveBeenCalledTimes(1);
    vi.setSystemTime((T + 60) * 1000);
    await restarted.storage.deleteAlarm();
    await restarted.hub.alarm();
    expect(sent).toEqual([expect.stringContaining('is down')]);
    initial.mockClear();
    restarted.hub.record(T + 120, [check('api', down())], policy, true, page);
    await Promise.resolve();
    expect(initial).not.toHaveBeenCalled();
  });

  it.each(['cloudflare', 'resend'] as const)(
    'preserves an earlier incident wakeup after a late %s confirmation quota refusal',
    async (provider) => {
      const requested: string[] = [];
      const entered = deferred<void>();
      const reply = deferred<void>();
      const { hub, db, storage, page, settle } = subscriberAlarmFixture(async ({ to }) => {
        requested.push(to[0]!);
        entered.resolve();
        await reply.promise;
        throw Object.assign(new Error('quota'), { code: 'E_DAILY_LIMIT_EXCEEDED' });
      });
      vi.stubGlobal('fetch', async () => {
        requested.push('resend');
        entered.resolve();
        await reply.promise;
        return Response.json({ name: 'daily_quota_exceeded' }, { status: 429 });
      });
      const config = { subscribers: { ...page.subscribers, provider, dailySendCap: 1 } };
      confirmed(db, 1);
      hub.record(T - 60, [check('api', up())], policy, true, config);
      hub.subscribe('pending@example.com', T);
      await settle();
      vi.setSystemTime(T * 1000);
      await storage.deleteAlarm();
      const running = hub.alarm();
      await entered.promise;
      hub.record(T + 10, [check('api', down())], policy, true, config);
      await settle();
      reply.resolve();
      await running;
      expect(await storage.getAlarm()).toBe((T + 10) * 1000);
      vi.setSystemTime((T + 10) * 1000);
      await storage.deleteAlarm();
      await hub.alarm();
      expect(requested).toHaveLength(1);
      expect(await storage.getAlarm()).toBe((Math.floor(T / 86400) + 1) * 86400000);
    },
  );

  it.each(['E_RATE_LIMIT_EXCEEDED', 'E_INTERNAL_SERVER_ERROR', 'E_EMAIL_SENDING_NOT_READY'])(
    'keeps %s retryable beyond the recipient refusal budget',
    async (code) => {
      const delivered: string[] = [];
      let unavailable = true;
      const { hub, db, env, page, settle } = subscriberAlarmFixture(async ({ to }) => {
        if (unavailable) throw Object.assign(new Error('try later'), { code });
        delivered.push(to[0]!);
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      confirmed(db, 2);
      hub.record(T, [check('api', down())], policy, true, page);
      await settle();
      for (const delay of [0, 30, 90, 210, 450]) {
        vi.setSystemTime((T + delay) * 1000);
        await createHub(db, env).hub.alarm();
      }
      unavailable = false;
      vi.setSystemTime((T + 930) * 1000);
      await createHub(db, env).hub.alarm();
      expect(delivered).toEqual(['person1@example.com', 'person2@example.com']);
    },
  );

  it('lets a waiting alarm retry cleanup after the first drain fails without resending mail', async () => {
    const send = vi.fn<SubscriberEmailBinding['send']>().mockResolvedValue(undefined);
    const { hub, db, storage, page, settle } = subscriberAlarmFixture(send);
    confirmed(db, 1);
    hub.record(T, [check('api', down())], policy, true, page);
    await settle();
    vi.setSystemTime(T * 1000);
    const failure = new Error('injected alarm cleanup failure');
    const cleanup = vi.spyOn(storage, 'deleteAlarm').mockRejectedValueOnce(failure);
    const results = await Promise.allSettled([hub.alarm(), hub.alarm()]);
    expect(results).toEqual([
      { status: 'rejected', reason: failure },
      { status: 'fulfilled', value: undefined },
    ]);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not give a second claimant the same recipient before the first reply settles', async () => {
    const requested: string[] = [];
    const entered = deferred<void>();
    const reply = deferred<void>();
    const { hub, db, page, settle } = subscriberAlarmFixture(async ({ to }) => {
      requested.push(to[0]!);
      entered.resolve();
      await reply.promise;
    });
    confirmed(db, 2);
    hub.record(T, [check('api', down())], policy, true, page);
    await settle();
    vi.setSystemTime(T * 1000);
    const first = hub.alarm();
    await entered.promise;
    const second = hub.alarm();
    await vi.advanceTimersByTimeAsync(0);
    reply.resolve();
    await Promise.all([first, second]);
    expect(requested).toEqual(['person1@example.com', 'person2@example.com']);
  });

  it('does not start another send after privacy changes while the first reply is late', async () => {
    const requested: string[] = [];
    const entered = deferred<void>();
    const reply = deferred<void>();
    const { hub, db, page, settle } = subscriberAlarmFixture(async ({ to }) => {
      requested.push(to[0]!);
      entered.resolve();
      await reply.promise;
    });
    confirmed(db, 2);
    hub.record(T, [check('api', down())], policy, true, page);
    await settle();
    vi.setSystemTime(T * 1000);
    const running = hub.alarm();
    await entered.promise;
    hub.record(T + 30, [check('api', down())], policy, false, { ...page, visibility: 'private' });
    reply.resolve();
    await running;
    expect(requested).toEqual(['person1@example.com']);
    hub.record(T + 60, [check('api', down())], policy, true, page);
    await settle();
    vi.setSystemTime((T + 60) * 1000);
    await hub.alarm();
    expect(requested).toEqual(['person1@example.com', 'person2@example.com']);
  });
});

describe('subscriber alarm drain', () => {
  it('persists only alarm fields and writes the settings row only when they change', () => {
    const { hub, db } = createHub();
    const records = [check('api', up())];
    records[0]!.monitor.private = true;
    records[0]!.monitor.dependsOn = ['db'];
    const page = { subscribers: { ...settings, maxSubscribers: 2 } };
    db.exec(`CREATE TABLE settings_writes (value TEXT);
      CREATE TRIGGER settings_insert AFTER INSERT ON meta WHEN NEW.key = 'subscriber_settings'
      BEGIN INSERT INTO settings_writes VALUES (NEW.value); END;
      CREATE TRIGGER settings_update AFTER UPDATE ON meta WHEN NEW.key = 'subscriber_settings'
      BEGIN INSERT INTO settings_writes VALUES (NEW.value); END;`);
    hub.record(T, records, policy, true, page);
    hub.record(T + 60, records, policy, true, page);
    expect(db.prepare('SELECT value FROM settings_writes').all()).toEqual([
      {
        value: JSON.stringify({
          subscribers: { from: 'status@example.com', dailySendCap: 200, maxSubscribers: 2 },
          monitors: [{ id: 'api', name: 'api', private: true, dependsOn: ['db'] }],
        }),
      },
    ]);
    hub.record(T + 120, records, policy, true, { subscribers: { ...settings, dailySendCap: 1 } });
    expect(db.prepare('SELECT COUNT(*) AS count FROM settings_writes').get()).toEqual({ count: 2 });
    expect(
      db.prepare("SELECT COUNT(*) AS count FROM meta WHERE key = 'subscriber_settings'").get(),
    ).toEqual({ count: 1 });
  });

  it('uses persisted alarm settings after restart', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T * 1000);
    const { hub, db } = createHub(undefined, mailEnv);
    confirmed(db, 3);
    hub.record(T, [check('api', down())], policy, true, {
      subscribers: { ...settings, dailySendCap: 2 },
    });
    const { sent } = captureMail();
    await createHub(db, mailEnv).hub.alarm();
    expect(sent.map(({ body }) => body.length)).toEqual([2]);
    vi.useRealTimers();
  });

  it('rearms delivery when settings become available on a healthy run', async () => {
    const { hub, storage } = createHub();
    hub.subscribe('one@example.com', T);
    await Promise.resolve();
    await storage.deleteAlarm();
    await hub.alarm();
    hub.record(T + 60, [check('api', up())], policy, true, { subscribers: settings });
    await Promise.resolve();
    expect(await storage.getAlarm()).toBe((T + 60) * 1000);
  });

  it.each(['missing', 'removed', 'private'] as const)(
    'leaves the outbox untouched when settings are %s',
    async (state) => {
      const { hub, db } = createHub(undefined, mailEnv);
      const records = [check('api', down())];
      hub.record(T, records, policy, true);
      if (state !== 'missing') {
        hub.record(T + 60, records, policy, true, { subscribers: settings });
        hub.record(
          T + 120,
          records,
          policy,
          false,
          state === 'removed' ? {} : { subscribers: settings, visibility: 'private' },
        );
      }
      const before = outbox(db);
      const { network } = captureMail();
      await hub.alarm();
      expect(network).not.toHaveBeenCalled();
      expect(outbox(db)).toEqual(before);
    },
  );

  it('rejects oversized settings without recording the run', () => {
    const { hub } = createHub();
    const record = check('api', up());
    record.monitor.name = 'x'.repeat(1_900_001);
    expect(() => hub.record(T, [record], policy, true, { subscribers: settings })).toThrow(
      'Subscriber alarm settings exceed the hub row limit',
    );
    expect(hub.view().lastUpdate).toBe(0);
  });

  it('sends batches of 100, persists progress and honours unsubscribe before the next batch', async () => {
    const { hub, db } = createHub(undefined, mailEnv);
    confirmed(db, 201);
    hub.record(T, [check('api', down())], policy, true);
    const { sent, network } = captureMail((batch) => {
      if (batch === 1) hub.unsubscribe('person101@example.com');
    });
    await hub.drainSubscriberOutbox(settings, [check('api', down()).monitor], T);
    expect(sent.map(({ body }) => body.length)).toEqual([100, 100]);
    expect(network.mock.calls[0]?.[1]?.redirect).toBe('manual');
    expect(sent.flatMap(({ body }) => body).flatMap(({ to }) => to)).not.toContain(
      'person101@example.com',
    );
    expect(sent.map(({ key }) => key)).toEqual([
      expect.stringMatching(/^subscribers\/[0-9a-f-]{36}\/1\/0$/),
      expect.stringMatching(/^subscribers\/[0-9a-f-]{36}\/1\/1$/),
    ]);
    await hub.drainSubscriberOutbox(settings, [check('api', down()).monitor], T + 1);
    expect(sent).toHaveLength(2);
  });

  it('stops at the daily cap and continues after UTC midnight', async () => {
    const { hub, db, storage } = createHub(undefined, mailEnv);
    confirmed(db, 3);
    hub.record(T, [check('api', down())], policy, true);
    const { sent } = captureMail();
    await hub.drainSubscriberOutbox(
      { ...settings, dailySendCap: 2 },
      [check('api', down()).monitor],
      T,
    );
    expect(sent.map(({ body }) => body.length)).toEqual([2]);
    const midnight = (Math.floor(T / 86400) + 1) * 86400;
    expect(await storage.getAlarm()).toBe(midnight * 1000);
    await hub.drainSubscriberOutbox(
      { ...settings, dailySendCap: 2 },
      [check('api', down()).monitor],
      midnight,
    );
    expect(sent.map(({ body }) => body.length)).toEqual([2, 1]);
  });

  it('replays the persisted batch after failure and restart without spending the quota twice', async () => {
    const { hub, db, storage } = createHub(undefined, mailEnv);
    confirmed(db, 2);
    hub.record(T, [check('api', down())], policy, true);
    const { sent, network } = captureMail();
    network.mockRejectedValueOnce(new Error('network interrupted'));
    await hub.drainSubscriberOutbox(
      { ...settings, dailySendCap: 2 },
      [check('api', down()).monitor],
      T,
    );
    expect(
      db.prepare('SELECT sent_to, batch_index, attempts FROM subscriber_outbox').get(),
    ).toEqual({ sent_to: 0, batch_index: 0, attempts: 1 });
    const failedRequest = network.mock.calls[0]?.[1];
    expect(await storage.getAlarm()).toBe((T + 30) * 1000);
    const restarted = createHub(db, mailEnv).hub;
    await restarted.drainSubscriberOutbox(
      { ...settings, dailySendCap: 2 },
      [check('api', down()).monitor],
      T + 30,
    );
    expect(
      db.prepare('SELECT sent_to, batch_index, attempts FROM subscriber_outbox').get(),
    ).toEqual({ sent_to: 2, batch_index: 1, attempts: 0 });
    expect(sent).toHaveLength(1);
    expect(network.mock.calls[1]?.[1]?.body).toBe(failedRequest?.body);
    expect(new Headers(network.mock.calls[1]?.[1]?.headers).get('Idempotency-Key')).toBe(
      new Headers(failedRequest?.headers).get('Idempotency-Key'),
    );
  });

  it('counts confirmations against the daily cap and purges them after expiry', async () => {
    const { hub, storage } = createHub(undefined, mailEnv);
    hub.subscribe('one@example.com', T);
    hub.subscribe('two@example.com', T);
    const { sent } = captureMail();
    await hub.drainSubscriberOutbox({ ...settings, dailySendCap: 1 }, [], T);
    expect(sent.map(({ body }) => body.length)).toEqual([1]);
    expect(sent[0]?.body[0]?.text).toContain('/subscribe/confirm?token=');
    expect(sent[0]?.body[0]?.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    await hub.drainSubscriberOutbox({ ...settings, dailySendCap: 1 }, [], T + 86400);
    expect(sent).toHaveLength(1);
    expect(await storage.getAlarm()).toBeNull();
  });

  it('sends incident mail ahead of confirmations queued before it', async () => {
    const { hub, db } = createHub(undefined, mailEnv);
    confirmed(db, 1);
    hub.subscribe('new@example.com', T);
    hub.record(T, [check('api', down())], policy, true);
    const { sent } = captureMail();
    await hub.drainSubscriberOutbox(settings, [check('api', down()).monitor], T);
    expect(sent.map(({ body }) => body[0]?.to[0])).toEqual([
      'person1@example.com',
      'new@example.com',
    ]);
  });

  it('keeps half the daily cap for incident mail during a burst of signups', async () => {
    const { hub, db } = createHub(undefined, mailEnv);
    for (let id = 1; id <= 6; id++) hub.subscribe(`new${id}@example.com`, T, 100);
    const monitor = check('api', down()).monitor;
    const { sent } = captureMail();
    await hub.drainSubscriberOutbox({ ...settings, dailySendCap: 4 }, [monitor], T);
    expect(sent).toHaveLength(2);

    confirmed(db, 2);
    hub.record(T + 60, [check('api', down())], policy, true);
    await hub.drainSubscriberOutbox({ ...settings, dailySendCap: 4 }, [monitor], T + 60);
    expect(sent.slice(2).flatMap(({ body }) => body.map(({ text }) => text))).toEqual([
      expect.stringContaining('api is down'),
      expect.stringContaining('api is down'),
    ]);
  });

  it('never sends a queued incident after the monitor becomes private', async () => {
    const { hub, db } = createHub(undefined, mailEnv);
    confirmed(db, 1);
    hub.record(T, [check('api', down())], policy, true);
    const { sent } = captureMail();
    await hub.drainSubscriberOutbox(
      settings,
      [{ ...check('api', down()).monitor, private: true }],
      T,
    );
    expect(sent).toEqual([]);
  });

  it.each([400, 422, 'timeout'] as const)(
    'allows replacement after Resend drops a confirmation: %s',
    async (failure) => {
      const { hub, db } = createHub(undefined, mailEnv);
      const { network, sent } = captureMail();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const email = 'retry@example.com';
      expect(hub.subscribe(email, T, 1)).toBe(true);
      if (failure === 'timeout') network.mockRejectedValueOnce(new Error('connection lost'));
      else
        network.mockResolvedValueOnce(
          Response.json({ name: 'invalid_parameter' }, { status: failure }),
        );
      await hub.drainSubscriberOutbox(settings, [], T);
      const now = failure === 'timeout' ? T + 23 * 3600 : T;
      if (failure === 'timeout') {
        expect(hub.subscribe(email, T + 60, 1)).toBe(false);
        await hub.drainSubscriberOutbox(settings, [], now);
      }
      expect(network).toHaveBeenCalledTimes(1);
      expect(outbox(db)).toEqual([]);
      expect(hub.subscribe(email, now, 1)).toBe(true);
      await hub.drainSubscriberOutbox(settings, [], now);
      expect(sent).toHaveLength(1);
      expect(hub.confirmSubscriber(email, '1', now)).toBe(false);
      expect(hub.confirmSubscriber(email, '2', now)).toBe(true);
    },
  );

  it('does not retry ambiguous batches after the provider forgets their idempotency key', async () => {
    const { hub, db } = createHub(undefined, mailEnv);
    confirmed(db, 1);
    hub.record(T, [check('api', down())], policy, true);
    const { network } = captureMail();
    network.mockRejectedValueOnce(new Error('connection lost'));
    await hub.drainSubscriberOutbox(settings, [check('api', down()).monitor], T);
    await hub.drainSubscriberOutbox(settings, [check('api', down()).monitor], T + 23 * 3600);
    expect(network).toHaveBeenCalledTimes(1);
  });
});

it('brings a new outbox entry forward instead of waiting for pending expiry', async () => {
  const { hub, storage } = createHub(undefined, mailEnv);
  captureMail();
  hub.subscribe('one@example.com', T);
  await hub.drainSubscriberOutbox(settings, [], T);
  expect(await storage.getAlarm()).toBe((T + 86400) * 1000);
  hub.subscribe('two@example.com', T + 10);
  await Promise.resolve();
  expect(await storage.getAlarm()).toBe((T + 10) * 1000);
});

it.each(['refused', 'invalid acknowledgement'])(
  'retries a batch after %s without losing its recipients',
  async (failure) => {
    const { hub, db } = createHub(undefined, mailEnv);
    confirmed(db, 1);
    hub.record(T, [check('api', down())], policy, true);
    const { network, sent } = captureMail();
    network.mockResolvedValueOnce(
      failure === 'refused'
        ? new Response('Rate limit', { status: 429 })
        : Response.json({ data: [] }),
    );
    await hub.drainSubscriberOutbox(
      { ...settings, dailySendCap: 1 },
      [check('api', down()).monitor],
      T,
    );
    await hub.drainSubscriberOutbox(
      { ...settings, dailySendCap: 1 },
      [check('api', down()).monitor],
      T + 30,
    );
    expect(network).toHaveBeenCalledTimes(2);
    expect(sent[0]?.body[0]?.to).toEqual(['person1@example.com']);
  },
);

it('arms an alarm when an incident enqueues without any signup request', async () => {
  const { hub, storage } = createHub();
  hub.record(T, [check('api', down())], policy, true);
  await Promise.resolve();
  expect(await storage.getAlarm()).toBe(T * 1000);
});

it('leaves expiry, error-change and reminder claims idle for subscriber-only monitors', () => {
  const { hub, db } = createHub();
  const subscriberPolicy = { ...policy, webhookIds: [] };
  const warning = check('api', {
    ok: true,
    latency: 10,
    warning: { text: 'Domain expires soon', expiryDate: T + 86400 },
  });
  warning.monitor.reminderEveryChecks = 1;
  expect(hub.record(T, [warning], subscriberPolicy, true).alerts).toEqual([]);
  expect(db.prepare('SELECT * FROM expiry_alerts').all()).toEqual([]);
  const failed = check('api', down());
  failed.monitor.reminderEveryChecks = 1;
  const first = hub.record(T + 60, [failed], subscriberPolicy, true);
  hub.confirmAlerts(first.alerts.map((event) => ({ ...event, delivered: true })));
  const changed = { ...failed, check: { location: 'HEL', result: down('changed') } };
  expect(hub.record(T + 120, [changed], subscriberPolicy, true).alerts).toEqual([]);
  expect(hub.record(T + 180, [changed], subscriberPolicy, true).alerts).toEqual([]);
  expect(outbox(db).map(({ kind }) => kind)).toEqual(['down']);
});

it.each([60, 86400])(
  'resumes Cloudflare after each recorded recipient across restart after %s seconds',
  async (delay) => {
    const recipients: string[][] = [];
    let fail = true;
    const binding = {
      async send(message: { to: string[] }) {
        if (recipients.length === 1 && fail)
          throw Object.assign(new Error('slow down'), { code: 'E_RATE_LIMIT_EXCEEDED' });
        recipients.push(message.to);
      },
    };
    const env = {
      SUBSCRIBER_EMAIL: binding,
      SUBSCRIBER_SECRET: 'secret',
      PUBLIC_ORIGIN: mailEnv.PUBLIC_ORIGIN,
    };
    const { hub, db, storage } = createHub(undefined, env);
    confirmed(db, 3);
    const monitors = [check('api', down()).monitor];
    hub.record(T, [check('api', down())], policy, true);
    const options = { ...settings, provider: 'cloudflare' as const, dailySendCap: 3 };
    await hub.drainSubscriberOutbox(options, monitors, T);
    expect(recipients).toEqual([['person1@example.com']]);
    expect(await storage.getAlarm()).toBe((T + 30) * 1000);
    expect(db.prepare('SELECT batch FROM subscriber_outbox').get()?.batch).toContain('"sent":1');
    fail = false;
    await createHub(db, env).hub.drainSubscriberOutbox(options, monitors, T + delay);
    expect(recipients).toEqual([
      ['person1@example.com'],
      ['person2@example.com'],
      ['person3@example.com'],
    ]);
    expect(db.prepare('SELECT id FROM subscriber_outbox WHERE batch IS NOT NULL').all()).toEqual(
      [],
    );
    expect(
      db.prepare("SELECT value FROM meta WHERE key = 'subscriber_sends'").get()?.value,
    ).toContain(`"count":${delay === 60 ? 3 : 2}`);
  },
);

it.each(['E_SENDER_NOT_VERIFIED', 'E_SENDER_DOMAIN_NOT_AVAILABLE'])(
  'logs permanent Cloudflare %s without a retry loop',
  async (code) => {
    const send = vi.fn(async () => {
      throw Object.assign(new Error('verify status.example.com'), { code });
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { hub, db } = createHub(undefined, {
      SUBSCRIBER_SECRET: mailEnv.SUBSCRIBER_SECRET,
      PUBLIC_ORIGIN: mailEnv.PUBLIC_ORIGIN,
      SUBSCRIBER_EMAIL: { send },
    });
    confirmed(db, 2);
    hub.record(T, [check('api', down())], policy, true);
    const options = { ...settings, provider: 'cloudflare' as const };
    const monitors = [check('api', down()).monitor];
    await hub.drainSubscriberOutbox(options, monitors, T);
    await hub.drainSubscriberOutbox(options, monitors, T + 60);
    expect(send).toHaveBeenCalledTimes(1);
    expect(outbox(db)).toEqual([]);
    expect(log).toHaveBeenCalledWith('Permanent subscriber send failure', {
      event: 1,
      cause: `Error: ${code}: Error: verify status.example.com`,
    });
    expect(log.mock.calls.flatMap((call) => JSON.stringify(call)).join()).toContain(
      'status.example.com',
    );
  },
);

it('uses the Cloudflare batch size and daily cap', async () => {
  const recipients: string[] = [];
  const { hub, db, storage } = createHub(undefined, {
    ...mailEnv,
    SUBSCRIBER_EMAIL: {
      async send(message) {
        recipients.push(...message.to);
      },
    },
  });
  confirmed(db, 12);
  hub.record(T, [check('api', down())], policy, true);
  const options = { ...settings, provider: 'cloudflare' as const, dailySendCap: 11 };
  const monitors = [check('api', down()).monitor];
  await hub.drainSubscriberOutbox(options, monitors, T);
  expect(recipients).toHaveLength(11);
  expect(db.prepare('SELECT batch_index FROM subscriber_outbox').get()?.batch_index).toBe(2);
  expect(await storage.getAlarm()).toBe((Math.floor(T / 86400) + 1) * 86400000);
  await hub.drainSubscriberOutbox(options, monitors, T + 86400);
  expect(recipients).toHaveLength(12);
});

it('spreads a Cloudflare batch over days when the cap drops below it', async () => {
  const recipients: string[] = [];
  let failNext = true;
  const { hub, db } = createHub(undefined, {
    ...mailEnv,
    SUBSCRIBER_EMAIL: {
      async send(message) {
        if (failNext) {
          failNext = false;
          throw new Error('send failed');
        }
        recipients.push(...message.to);
      },
    },
  });
  confirmed(db, 10);
  hub.record(T, [check('api', down())], policy, true);
  const monitors = [check('api', down()).monitor];
  const cloudflare = { ...settings, provider: 'cloudflare' as const };
  await hub.drainSubscriberOutbox({ ...cloudflare, dailySendCap: 10 }, monitors, T);
  expect(recipients).toEqual([]);
  const day = (n: number) => (Math.floor(T / 86400) + n) * 86400;
  await hub.drainSubscriberOutbox({ ...cloudflare, dailySendCap: 4 }, monitors, day(1));
  expect(recipients).toHaveLength(4);
  await hub.drainSubscriberOutbox({ ...cloudflare, dailySendCap: 4 }, monitors, day(1) + 600);
  expect(recipients).toHaveLength(4);
  await hub.drainSubscriberOutbox({ ...cloudflare, dailySendCap: 4 }, monitors, day(2));
  await hub.drainSubscriberOutbox({ ...cloudflare, dailySendCap: 4 }, monitors, day(3));
  expect(recipients).toEqual(Array.from({ length: 10 }, (_, i) => `person${i + 1}@example.com`));
  expect(outbox(db)).toEqual([]);
});

it('skips a Resend batch that the lowered cap can never fit, and keeps sending later mail', async () => {
  const { hub, db } = createHub(undefined, mailEnv);
  confirmed(db, 10);
  hub.record(T, [check('api', down())], policy, true);
  const { sent, network } = captureMail();
  network.mockRejectedValueOnce(new Error('network interrupted'));
  const monitors = [check('api', down()).monitor];
  await hub.drainSubscriberOutbox({ ...settings, dailySendCap: 10 }, monitors, T);
  hub.record(T + 60, [check('api', up())], policy, true);
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const nextDay = (Math.floor(T / 86400) + 1) * 86400;
  await hub.drainSubscriberOutbox({ ...settings, dailySendCap: 4 }, monitors, nextDay);
  expect(errors).toHaveBeenCalledWith(
    'Subscriber batch larger than the daily cap skipped',
    expect.objectContaining({ size: 10, cap: 4 }),
  );
  expect(sent.map(({ body }) => body.length)).toEqual([4]);
  expect(sent[0]?.body[0]?.text).toContain('Downtime:');
  expect(outbox(db).map(({ kind }) => kind)).toEqual(['recovered']);
});

it('sends every Cloudflare adapter message as a separate plain object', async () => {
  const messages = await Promise.all(
    ['one@example.com', 'two@example.com'].map((email) =>
      subscriberMail(settings.from, mailEnv.PUBLIC_ORIGIN, mailEnv.SUBSCRIBER_SECRET, email, {
        kind: 'down',
        name: 'API',
        start: T,
      }),
    ),
  );
  const received: unknown[] = [];
  const sender = cloudflareSender({
    async send(message) {
      received.push(message);
    },
  });
  await sender.send(messages, 'unused');
  expect(received).toEqual(messages);
  expect(messages.map(({ to }) => to)).toEqual([['one@example.com'], ['two@example.com']]);
});

it('allows another down notice after reopen but keeps relapse in the same notice cycle', () => {
  const { hub, db } = createHub();
  const record = (at: number, ok: boolean) => {
    const result = hub.record(at, [check('api', ok ? up() : down())], policy, true);
    hub.confirmAlerts(result.alerts.map((alert) => ({ ...alert, delivered: true })));
  };
  record(T, false);
  record(T + 60, true);
  record(T + 120, false);
  expect(outbox(db).map(({ kind }) => kind)).toEqual(['down', 'recovered', 'down']);
  record(T + 180, true);
  record(T + 240, false);
  expect(outbox(db).map(({ kind }) => kind)).toEqual(['down', 'recovered', 'down']);
});

it('replays the same recipients and key after a crash between send and cursor write', async () => {
  const { hub, db } = createHub(undefined, mailEnv);
  confirmed(db, 2);
  hub.record(T, [check('api', down())], policy, true);
  const { sent } = captureMail();
  db.exec(`CREATE TRIGGER crash_cursor BEFORE UPDATE ON subscriber_outbox
    WHEN NEW.sent_to > OLD.sent_to OR NEW.attempts > OLD.attempts
    BEGIN SELECT RAISE(ABORT, 'crash before cursor write'); END;`);
  await expect(
    hub.drainSubscriberOutbox(settings, [check('api', down()).monitor], T),
  ).rejects.toThrow('crash before cursor write');
  expect(db.prepare('SELECT sent_to, batch_index, attempts FROM subscriber_outbox').get()).toEqual({
    sent_to: 0,
    batch_index: 0,
    attempts: 0,
  });
  db.exec('DROP TRIGGER crash_cursor');
  const restarted = createHub(db, mailEnv).hub;
  await restarted.drainSubscriberOutbox(
    { ...settings, dailySendCap: 2 },
    [check('api', down()).monitor],
    T + 30,
  );
  expect(sent.map(({ key }) => key)).toEqual([sent[0]?.key, sent[0]?.key]);
  expect(sent.map(({ body }) => body.map(({ to }) => to))).toEqual([
    [['person1@example.com'], ['person2@example.com']],
    [['person1@example.com'], ['person2@example.com']],
  ]);
  expect(sent[1]?.body).toEqual(sent[0]?.body);
  expect(db.prepare('SELECT sent_to, batch_index, attempts FROM subscriber_outbox').get()).toEqual({
    sent_to: 2,
    batch_index: 1,
    attempts: 0,
  });
});

it('keeps recipient IDs stable when addresses leave and join between batches', async () => {
  const { hub, db } = createHub(undefined, mailEnv);
  confirmed(db, 102);
  hub.record(T, [check('api', down())], policy, true);
  const { sent } = captureMail((batch) => {
    if (batch !== 1) return;
    hub.unsubscribe('person1@example.com');
    hub.unsubscribe('person101@example.com');
    hub.subscribe('person1@example.com', T + 1);
    hub.confirmSubscriber('person1@example.com', '103', T + 1);
    hub.subscribe('new@example.com', T + 1);
    hub.confirmSubscriber('new@example.com', '104', T + 1);
  });
  await hub.drainSubscriberOutbox(
    { ...settings, dailySendCap: 101 },
    [check('api', down()).monitor],
    T,
  );
  expect(sent.map(({ key }) => key)).toEqual([
    expect.stringMatching(/^subscribers\/[0-9a-f-]{36}\/1\/0$/),
    expect.stringMatching(/^subscribers\/[0-9a-f-]{36}\/1\/1$/),
  ]);
  expect(sent.flatMap(({ body }) => body.flatMap(({ to }) => to))).toEqual([
    ...Array.from({ length: 100 }, (_, index) => `person${index + 1}@example.com`),
    'person102@example.com',
  ]);
});

it('does not enqueue recovery when subscribers missed the incident down notice', () => {
  const { hub, db } = createHub();
  const first = hub.record(T, [check('api', down())], policy, false);
  hub.confirmAlerts(first.alerts.map((alert) => ({ ...alert, delivered: true })));
  hub.record(T + 60, [check('api', up())], policy, true);
  expect(outbox(db)).toEqual([]);
  expect(
    db.prepare('SELECT subscriber_notified, subscriber_recovered FROM incidents').get(),
  ).toEqual({ subscriber_notified: 0, subscriber_recovered: 0 });
});

it.each([
  [400, 'validation_error'],
  [400, 'invalid_idempotency_key'],
  [422, 'missing_required_field'],
  [422, 'invalid_parameter'],
  [409, 'invalid_idempotent_request'],
  [400, null],
  [422, null],
])('skips only the rejected batch for Resend %s %s', async (status, name) => {
  const { hub, db } = createHub(undefined, mailEnv);
  confirmed(db, 101);
  hub.record(T, [check('api', down())], policy, true);
  const { network, sent } = captureMail();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  network.mockResolvedValueOnce(
    name === null
      ? new Response('invalid', { status })
      : Response.json({ name, message: mailEnv.RESEND_API_KEY }, { status }),
  );
  await hub.drainSubscriberOutbox(settings, [check('api', down()).monitor], T);
  expect(sent.flatMap(({ body }) => body.flatMap(({ to }) => to))).toEqual([
    'person101@example.com',
  ]);
  expect(outbox(db)).toEqual([]);
  const error = JSON.stringify(log.mock.calls);
  expect(error).toContain('https://api.resend.com/emails/batch');
  expect(error).toContain(String(status));
  expect(error).toContain(name ?? 'unknown');
  expect(error).not.toContain(mailEnv.RESEND_API_KEY);
});

it.each(['daily_quota_exceeded', 'monthly_quota_exceeded'])(
  'keeps the batch until next UTC day for %s',
  async (name) => {
    const { hub, db, storage } = createHub(undefined, mailEnv);
    confirmed(db, 1);
    hub.record(T, [check('api', down())], policy, true);
    const { network, sent } = captureMail();
    network.mockResolvedValueOnce(Response.json({ name }, { status: 429 }));
    await hub.drainSubscriberOutbox(settings, [check('api', down()).monitor], T);
    expect(await storage.getAlarm()).toBe((Math.floor(T / 86400) + 1) * 86400000);
    expect(db.prepare('SELECT batch FROM subscriber_outbox').get()?.batch).toBeTypeOf('string');
    expect(sent).toEqual([]);
    const midnight = (Math.floor(T / 86400) + 1) * 86400;
    await hub.drainSubscriberOutbox(settings, [check('api', down()).monitor], midnight);
    expect(network.mock.calls[1]?.[1]?.body).toBe(network.mock.calls[0]?.[1]?.body);
  },
);

it.each([
  [409, 'concurrent_idempotent_requests'],
  [409, 'resource_locked'],
  [409, null],
  [429, 'rate_limit_exceeded'],
  [429, null],
  [401, 'validation_error'],
  [403, 'validation_error'],
  [500, 'application_error'],
  [503, 'service_unavailable'],
  [401, null],
  [403, null],
  [503, null],
])('retains Resend %s %s with capped backoff', async (status, name) => {
  const { hub, db, storage } = createHub(undefined, mailEnv);
  confirmed(db, 1);
  hub.record(T, [check('api', down())], policy, true);
  const { network } = captureMail();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  network.mockImplementation(async () =>
    name === null
      ? new Response('invalid', { status })
      : Response.json({ name, message: mailEnv.RESEND_API_KEY }, { status }),
  );
  const monitors = [check('api', down()).monitor];
  await hub.drainSubscriberOutbox(settings, monitors, T);
  const batch = db.prepare('SELECT batch FROM subscriber_outbox').get()?.batch;
  expect(batch).toBeTypeOf('string');
  expect(await storage.getAlarm()).toBe((T + 30) * 1000);
  expect(log).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(log.mock.calls)).toContain(`answered ${status} (${name ?? 'unknown'})`);
  expect(JSON.stringify(log.mock.calls)).toContain('https://api.resend.com/emails/batch');
  expect(JSON.stringify(log.mock.calls)).not.toContain(mailEnv.RESEND_API_KEY);
  db.exec('UPDATE subscriber_outbox SET attempts = 20');
  await hub.drainSubscriberOutbox(settings, monitors, T + 30);
  expect(await storage.getAlarm()).toBe((T + 30 + 3600) * 1000);
  expect(db.prepare('SELECT batch FROM subscriber_outbox').get()?.batch).toBe(batch);
});

it('gives two installs distinct keys for the same row and batch', async () => {
  const keys: (string | null)[] = [];
  for (let install = 0; install < 2; install++) {
    const { hub, db } = createHub(undefined, mailEnv);
    confirmed(db, 1);
    hub.record(T, [check('api', down())], policy, true);
    const { sent } = captureMail();
    await hub.drainSubscriberOutbox(settings, [check('api', down()).monitor], T);
    keys.push(sent[0]!.key);
    expect(sent[0]!.key).toMatch(/^subscribers\/[0-9a-f-]{36}\/1\/0$/);
  }
  expect(keys[0]).not.toBe(keys[1]);
});

it('uses the delivery index without a temporary B-tree', () => {
  const { db } = createHub();
  const plan = db
    .prepare(
      "EXPLAIN QUERY PLAN SELECT * FROM subscriber_outbox ORDER BY kind = 'confirm', id LIMIT 1",
    )
    .all();
  expect(plan.map(({ detail }) => detail).join('\n')).toContain(
    'USING INDEX subscriber_outbox_delivery',
  );
  expect(plan.map(({ detail }) => detail).join('\n')).not.toContain('TEMP B-TREE');
  const repair = db.prepare('EXPLAIN QUERY PLAN SELECT 1 FROM subscriber_outbox LIMIT 1').all();
  expect(repair.map(({ detail }) => detail).join('\n')).toMatch(
    /USING (?:COVERING )?INDEX subscriber_outbox_delivery/,
  );
  const partner = db
    .prepare(
      "EXPLAIN QUERY PLAN SELECT id FROM subscriber_outbox WHERE (kind = 'confirm') = 0 AND id > ? AND incident_id = ? AND kind = 'recovered' AND sent_to = 0 AND batch_index = 0 AND batch IS NULL LIMIT 1",
    )
    .all(1, 1);
  expect(partner.map(({ detail }) => detail).join('\n')).toContain(
    'USING INDEX subscriber_outbox_delivery (<expr>=? AND id>?)',
  );
  const expiry = db
    .prepare(
      "EXPLAIN QUERY PLAN DELETE FROM subscriber_outbox WHERE kind = 'confirm' AND created_at <= ?",
    )
    .all(T);
  expect(expiry.map(({ detail }) => detail).join('\n')).toContain(
    'USING INDEX subscriber_outbox_expiry',
  );
  const indexes = db.prepare("PRAGMA index_list('subscriber_outbox')").all();
  expect(new Set(indexes.filter(({ partial }) => partial === 0).map(({ name }) => name))).toEqual(
    new Set(['subscriber_outbox_delivery']),
  );
});

it.each([1, 200])(
  'deletes an unstarted incident pair before the quota check (cap %s)',
  async (dailySendCap) => {
    const { hub, db } = createHub(undefined, mailEnv);
    confirmed(db, 1);
    if (dailySendCap === 1)
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(
        'subscriber_sends',
        JSON.stringify({ day: Math.floor(T / 86400), count: 1 }),
      );
    hub.record(T, [check('api', down())], policy, true);
    hub.record(T + 60, [check('api', up())], policy, true);
    expect(db.prepare('SELECT incident_id FROM subscriber_outbox ORDER BY id').all()).toEqual([
      { incident_id: 1 },
      { incident_id: 1 },
    ]);
    const { network } = captureMail();
    await hub.drainSubscriberOutbox(
      { ...settings, dailySendCap },
      [check('api', down()).monitor],
      T + 60,
    );
    expect(outbox(db)).toEqual([]);
    expect(network).not.toHaveBeenCalled();
    expect(
      db.prepare('SELECT subscriber_notified, subscriber_recovered FROM incidents').get(),
    ).toEqual({ subscriber_notified: 1, subscriber_recovered: 1 });
  },
);

it.each(['sent one batch', 'batch persisted'])(
  'finishes down and recovery when down has %s',
  async (progress) => {
    const { hub, db } = createHub(undefined, mailEnv);
    confirmed(db, 2);
    hub.record(T, [check('api', down())], policy, true);
    const { network, sent } = captureMail();
    if (progress === 'batch persisted') network.mockRejectedValueOnce(new Error('connection lost'));
    await hub.drainSubscriberOutbox(
      { ...settings, dailySendCap: 1 },
      [check('api', down()).monitor],
      T,
    );
    hub.record(T + 60, [check('api', up())], policy, true);
    await hub.drainSubscriberOutbox(settings, [check('api', down()).monitor], T + 60);
    expect(sent.flatMap(({ body }) => body.map(({ text }) => text))).toEqual([
      expect.stringContaining('api is down'),
      expect.stringContaining('api is down'),
      expect.stringContaining('api is up'),
      expect.stringContaining('api is up'),
    ]);
    expect(outbox(db)).toEqual([]);
  },
);

it('bounds twenty closed incidents while the daily cap is used up', async () => {
  const { hub, db } = createHub(undefined, mailEnv);
  confirmed(db, 1);
  const { network } = captureMail();
  for (let incident = 0; incident < 20; incident++) {
    const at = T + incident * 1000;
    hub.record(at, [check('api', down())], policy, true);
    hub.record(at + 60, [check('api', up())], policy, true);
  }
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(
    'subscriber_sends',
    JSON.stringify({ day: Math.floor((T + 20_000) / 86400), count: 1 }),
  );
  hub.record(T + 20_000, [check('api', down())], policy, true);
  await hub.drainSubscriberOutbox(
    { ...settings, dailySendCap: 1 },
    [check('api', down()).monitor],
    T + 20_000,
  );
  expect(outbox(db).map(({ kind }) => kind)).toEqual(['down']);
  expect(network).not.toHaveBeenCalled();
});

it('rejects a stale generation after the same address signs up again', () => {
  const { hub } = createHub();
  hub.subscribe('one@example.com', T);
  hub.unsubscribe('one@example.com');
  hub.subscribe('one@example.com', T + 1);
  expect(hub.confirmSubscriber('one@example.com', '1', T + 2)).toBe(false);
  expect(hub.confirmSubscriber('one@example.com', '2', T + 2)).toBe(true);
  expect(hub.confirmSubscriber('one@example.com', '2', T + 3)).toBe(true);
  expect(hub.subscriberCount()).toBe(1);
});

it('keeps the original confirmation time on repeated confirmation', () => {
  const { hub, db } = createHub();
  hub.subscribe('one@example.com', T);
  expect(hub.confirmSubscriber('one@example.com', '1', T + 1)).toBe(true);
  expect(hub.confirmSubscriber('one@example.com', '1', T + 86400)).toBe(true);
  expect(db.prepare('SELECT confirmed_at FROM subscribers').get()).toEqual({ confirmed_at: T + 1 });
});

it('defers Cloudflare E_DAILY_LIMIT_EXCEEDED to the next UTC day and keeps the outbox row', async () => {
  const err = Object.assign(new Error('daily quota reached'), { code: 'E_DAILY_LIMIT_EXCEEDED' });
  const send = vi.fn().mockRejectedValue(err);
  const cfEnv = {
    SUBSCRIBER_EMAIL: { send },
    SUBSCRIBER_SECRET: 'test-secret',
    PUBLIC_ORIGIN: 'https://status.example.com',
  };
  const { hub, db, storage } = createHub(undefined, cfEnv);
  confirmed(db, 1);
  hub.record(T, [check('api', down())], policy, true);
  await hub.drainSubscriberOutbox(
    { ...settings, provider: 'cloudflare' },
    [check('api', down()).monitor],
    T,
  );
  const tomorrowMs = (Math.floor(T / 86400) + 1) * 86400 * 1000;
  expect(await storage.getAlarm()).toBe(tomorrowMs);
  expect(outbox(db)).toHaveLength(1);
  expect(send).toHaveBeenCalledTimes(1);

  // An early wakeup on the same UTC day (e.g. a new signup moving the alarm) must not retry until tomorrow.
  await hub.drainSubscriberOutbox(
    { ...settings, provider: 'cloudflare' },
    [check('api', down()).monitor],
    T + 60,
  );
  expect(await storage.getAlarm()).toBe(tomorrowMs);
  expect(send).toHaveBeenCalledTimes(1);
});

it('does not re-send an already-built Resend batch on the same UTC day after daily_quota_exceeded', async () => {
  const { hub, db, storage } = createHub(undefined, mailEnv);
  confirmed(db, 1);
  hub.record(T, [check('api', down())], policy, true);
  const { network } = captureMail();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  network.mockImplementation(async () =>
    Response.json({ name: 'daily_quota_exceeded', message: 'limit reached' }, { status: 429 }),
  );
  const monitors = [check('api', down()).monitor];
  await hub.drainSubscriberOutbox(settings, monitors, T);
  const tomorrowMs = (Math.floor(T / 86400) + 1) * 86400 * 1000;
  expect(await storage.getAlarm()).toBe(tomorrowMs);
  expect(network).toHaveBeenCalledTimes(1);

  // Early wakeup on the same UTC day (even with a higher cap) must keep waiting until tomorrow.
  await hub.drainSubscriberOutbox({ ...settings, dailySendCap: 200 }, monitors, T + 60);
  expect(await storage.getAlarm()).toBe(tomorrowMs);
  expect(network).toHaveBeenCalledTimes(1);

  // Next UTC day — even >23h later — delivers instead of expiring as an ambiguous batch.
  network.mockResolvedValueOnce(Response.json({ data: [{ id: 'ok' }] }));
  await hub.drainSubscriberOutbox(settings, monitors, Math.floor(tomorrowMs / 1000) + 60);
  expect(outbox(db)).toEqual([]);
  expect(network).toHaveBeenCalledTimes(2);
});

it('does not advance a Cloudflare cursor before submission and retries an ambiguous send', async () => {
  const submitted: string[] = [];
  const positions: unknown[] = [];
  const env = {
    ...mailEnv,
    SUBSCRIBER_EMAIL: {
      async send(message: { to: string[] }) {
        positions.push(
          db
            .prepare(`SELECT MAX(json_extract(batch,'$.sent'), COALESCE(
            (SELECT json_extract(value,'$.sent') FROM meta WHERE key='subscriber_alert_cursor'),0))
            AS position FROM subscriber_outbox`)
            .get()?.position,
        );
        submitted.push(...message.to);
        if (submitted.length === 1) throw new Error('reply lost');
      },
    },
  };
  const { db, hub } = createHub(undefined, env);
  confirmed(db, 1);
  hub.record(T, [check('api', down())], policy, true);
  const drain = (at: number) =>
    createHub(db, env).hub.drainSubscriberOutbox(
      { ...settings, provider: 'cloudflare' },
      [check('api', down()).monitor],
      at,
    );
  await drain(T);
  expect(
    db
      .prepare("SELECT json_extract(value,'$.count') AS n FROM meta WHERE key='subscriber_sends'")
      .get(),
  ).toEqual({ n: 1 });
  await drain(T + 30);
  expect(positions).toEqual([0, 0]);
  expect(submitted).toEqual(['person1@example.com', 'person1@example.com']);
  expect(outbox(db)).toEqual([]);
});

it('does not repeat an accepted Cloudflare member or send after consent changes across rollover', async () => {
  const recipients: string[] = [];
  let restart: ReturnType<typeof createHub> | undefined;
  const env = {
    ...mailEnv,
    SUBSCRIBER_EMAIL: {
      async send(message: { to: string[] }) {
        recipients.push(...message.to);
        if (recipients.length === 1) {
          hub.unsubscribe('person2@example.com');
          hub.subscribe('person2@example.com', T + 1);
          hub.confirmSubscriber('person2@example.com', '4', T + 1);
          restart = createHub(db, env);
          db.exec(
            "CREATE TRIGGER stop BEFORE UPDATE ON subscriber_outbox BEGIN SELECT RAISE(ABORT,'crash'); END",
          );
        }
      },
    },
  };
  const { db, hub } = createHub(undefined, env);
  confirmed(db, 3);
  hub.record(T, [check('api', down())], policy, true);
  const options = { ...settings, provider: 'cloudflare' as const, dailySendCap: 3 };
  const monitors = [check('api', down()).monitor];
  await expect(hub.drainSubscriberOutbox(options, monitors, T)).rejects.toThrow('crash');
  db.exec('DROP TRIGGER stop');
  await restart!.hub.drainSubscriberOutbox(options, monitors, T + 86400);
  expect(recipients).toEqual(['person1@example.com', 'person3@example.com']);
});

it('keeps definite quota deferrals retryable across days without extending a lost reply', async () => {
  const { hub, db } = createHub(undefined, mailEnv);
  confirmed(db, 2);
  hub.record(T, [check('api', down())], policy, true);
  const { network, sent } = captureMail();
  const quota = () => Response.json({ name: 'daily_quota_exceeded' }, { status: 429 });
  network.mockResolvedValueOnce(quota()).mockResolvedValueOnce(quota());
  const drain = (at: number) =>
    createHub(db, mailEnv).hub.drainSubscriberOutbox(settings, [check('api', down()).monitor], at);
  await drain(T);
  await drain(T + 86400);
  await drain(T + 2 * 86400);
  expect(sent.flatMap((m) => m.body.flatMap((b) => b.to))).toEqual([
    'person1@example.com',
    'person2@example.com',
  ]);
  const start = T + 3 * 86400;
  hub.record(start, [check('api', up())], policy, true);
  network.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(quota());
  await drain(start);
  await drain(start + 60);
  await drain(start + 86400);
  expect(sent).toHaveLength(1);
  expect(outbox(db)).toEqual([]);
});

it('reserves fresh quota for a smaller Resend retry even if the old key used the cap', async () => {
  const { hub, db } = createHub(undefined, mailEnv);
  confirmed(db, 2);
  hub.record(T, [check('api', down())], policy, true);
  const { sent, network } = captureMail();
  network.mockRejectedValueOnce(new Error('lost'));
  const drain = (at: number) =>
    createHub(db, mailEnv).hub.drainSubscriberOutbox(
      { ...settings, dailySendCap: 2 },
      [check('api', down()).monitor],
      at,
    );
  await drain(T);
  hub.unsubscribe('person2@example.com');
  await drain(T + 60);
  expect(sent).toEqual([]);
  await drain(T + 86400);
  expect(sent.flatMap((m) => m.body.flatMap((b) => b.to))).toEqual(['person1@example.com']);
  expect(
    db
      .prepare("SELECT json_extract(value,'$.count') AS n FROM meta WHERE key='subscriber_sends'")
      .get(),
  ).toEqual({ n: 1 });
});

it('does not replay a frozen Resend body to an address that left', async () => {
  const { hub, db } = createHub(undefined, mailEnv);
  confirmed(db, 2);
  hub.record(T, [check('api', down())], policy, true);
  const { sent, network } = captureMail();
  network.mockRejectedValueOnce(new Error('interrupted'));
  const monitors = [check('api', down()).monitor];
  await hub.drainSubscriberOutbox(settings, monitors, T);
  hub.unsubscribe('person1@example.com');
  const frozen = db.prepare('SELECT batch FROM subscriber_outbox');
  const original = new Headers(network.mock.calls[0]?.[1]?.headers).get('Idempotency-Key');
  let atSubmission: unknown;
  network.mockImplementationOnce(async () => {
    atSubmission = frozen.get()?.batch;
    throw new Error('reply lost');
  });
  await createHub(db, mailEnv).hub.drainSubscriberOutbox(settings, monitors, T + 60);
  const retry = network.mock.calls[1]?.[1];
  expect(retry?.body).toContain('person2@example.com');
  expect(retry?.body).not.toContain('person1@example.com');
  const key = new Headers(retry?.headers).get('Idempotency-Key');
  expect(key).toBeTruthy();
  expect(key).not.toBe(original);
  expect(atSubmission).toBe(frozen.get()?.batch);
  expect(atSubmission).not.toContain('person1@example.com');
  expect(atSubmission).toContain(key);
  expect(
    db
      .prepare("SELECT json_extract(value,'$.count') AS n FROM meta WHERE key='subscriber_sends'")
      .get(),
  ).toEqual({ n: 3 });
  await createHub(db, mailEnv).hub.drainSubscriberOutbox(settings, monitors, T + 120);
  expect(sent.map((m) => m.key)).toEqual([key]);
  expect(sent.flatMap((m) => m.body.flatMap((b) => b.to))).toEqual(['person2@example.com']);
  expect(network.mock.calls[2]?.[1]?.body).toBe(retry?.body);
  expect(sent.flatMap((batch) => batch.body.flatMap((message) => message.to))).not.toContain(
    'person1@example.com',
  );
  expect(outbox(db)).toEqual([]);
});
