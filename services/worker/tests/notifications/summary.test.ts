import { expect, it } from 'vite-plus/test';
import { NOTIFICATION_TEMPLATES } from '@flarewatch/shared';
import { WebhookNotifier, type NotificationContext } from '../../src/notifications/webhook';
import { createMonitor } from '@flarewatch/shared/testing/monitors';
import { notificationContext } from '../helpers/notification-context';

const context = (
  kind: NotificationContext['kind'],
  name: string,
  downtimeSeconds = 0,
): NotificationContext =>
  notificationContext({
    monitor: createMonitor({ id: name, name }),
    kind,
    currentTime: 1800000000,
    incidentStartTime: 1800000000 - downtimeSeconds,
    downtimeSeconds,
    reason: 'Expires tomorrow',
    ...(kind === 'reminder' && { reminder: 2 }),
  });

it('scopes a Resend idempotency key to its recipient across retries', async () => {
  const keys: (string | null)[] = [];
  const hooks = ['first@example.com', 'second@example.com'].map((to) => ({
    url: 'https://api.resend.com/emails',
    template: 'resend' as const,
    options: { from: 'status@example.com', to },
  }));
  const notifier = new WebhookNotifier(hooks, async (_url, init) => {
    keys.push(new Headers(init?.headers).get('Idempotency-Key'));
    return new Response('ok');
  });
  const alert = { ...context('down', 'api'), deliveryId: 'one' };
  await notifier.send(alert, 'down');
  await notifier.send(
    { ...alert, currentTime: alert.currentTime + 1200, downAt: alert.currentTime },
    'down',
  );
  expect(keys[0]).toBeTruthy();
  expect(keys[0]).not.toBe(keys[1]);
  expect(keys.slice(2)).toEqual(keys.slice(0, 2));
});

it('distinguishes entries at one generic endpoint for both individual alerts and summaries', async () => {
  const hooks = ['one', 'two'].map((room) => ({
    url: 'https://hooks.example/send',
    payload: { room },
  }));
  const keys: string[] = [];
  const notifier = new WebhookNotifier(hooks, async (_url, init) => {
    keys.push(new Headers(init?.headers).get('Idempotency-Key')!);
    return new Response('ok');
  });
  const alert = { ...context('down', 'api'), deliveryId: 'outage' };
  for (let i = 0; i < 2; i++) {
    for (const hook of hooks) {
      await notifier.send(alert, 'down', hook);
      await notifier.sendSummary(hook, [alert, context('expiry', 'cert')]);
    }
  }
  expect(keys.every(Boolean)).toBe(true);
  expect(new Set(keys)).toHaveLength(4);
  expect(keys.slice(4)).toEqual(keys.slice(0, 4));
});

it.each([100, 2000])(
  'bounds summaries with %i-character names and counts omitted alerts',
  async (length) => {
    let text = '';
    const webhook = { url: 'https://hooks.example/summary', payload: '$MSG' };
    const notifier = new WebhookNotifier(webhook, async (_url, options) => {
      text = JSON.parse(typeof options?.body === 'string' ? options.body : '') as string;
      return new Response('ok');
    });
    const contexts = Array.from({ length: 50 }, (_, i) =>
      context(i < 25 ? 'down' : 'expiry', `${i}`.padEnd(length, 'x')),
    );
    expect((await notifier.sendSummary(webhook, contexts)).success).toBe(true);
    expect(text.length).toBeLessThanOrEqual(1900);
    const listed = text.split('\n').filter((line) => line.startsWith('- '));
    expect(text.split('\n').pop()).toBe(`and ${50 - listed.length} more`);
    for (const line of listed)
      expect(
        contexts.some(
          (ctx) =>
            line === `- ${ctx.monitor.name}` || line === `- ${ctx.monitor.name}: Expires tomorrow`,
        ),
      ).toBe(true);
    expect(listed).toHaveLength(length === 100 ? 18 : 0);
  },
);

it.each(NOTIFICATION_TEMPLATES.filter((name) => name !== 'mattermost' && name !== 'rocketchat'))(
  'sends the five summary groups through %s without a monitor-specific target',
  async (template) => {
    const requests: { url: string; text: string }[] = [];
    const webhook = { url: 'https://hooks.example/summary', template };
    const notifier = new WebhookNotifier(webhook, async (url, options) => {
      requests.push({
        url,
        text: decodeURIComponent(
          (typeof options?.body === 'string' ? options.body : '').replaceAll('+', ' '),
        ),
      });
      return new Response('ok');
    });
    const contexts = [
      context('expiry', 'Certificate'),
      context('reminder', 'Reminder', 60),
      context('error', 'Changed', 60),
      context('recovered', 'Recovered', 60),
      context('down', 'Down'),
    ];
    expect((await notifier.sendSummary(webhook, contexts)).success).toBe(true);
    const text = requests[0]?.text ?? '';
    for (const name of ['Certificate', 'Reminder', 'Changed', 'Recovered', 'Down'])
      expect(text).toContain(name);
    expect(text.indexOf('Down')).toBeLessThan(text.indexOf('Recovered'));
    expect(text.indexOf('Recovered')).toBeLessThan(text.indexOf('Still down'));
    expect(text.indexOf('Still down')).toBeLessThan(text.indexOf('Reminders'));
    expect(text.indexOf('Reminders')).toBeLessThan(text.indexOf('Expiry warnings'));
    expect(text).not.toContain('https://example.com');
    if (template === 'discord') {
      const payload = JSON.parse(text) as {
        embeds: { fields: { name: string; value: string }[] }[];
      };
      expect(payload.embeds[0]?.fields.some((field) => field.name === 'Target')).toBe(false);
      expect(payload.embeds[0]?.fields.every((field) => field.value.length > 0)).toBe(true);
    }
    if (template === 'pushover')
      expect(new URLSearchParams(requests[0]?.text).has('url')).toBe(false);
    if (template === 'telegram') expect(text).not.toContain('<code></code>');
    if (template === 'zulip') expect(text).not.toContain('- Target: ');
    if (template === 'matrix') {
      await notifier.sendSummary(webhook, contexts);
      expect(requests[0]?.url).toBe(requests[1]?.url);
      await notifier.sendSummary(webhook, contexts.slice(1));
      expect(requests[0]?.url).not.toBe(requests[2]?.url);
    }
  },
);
