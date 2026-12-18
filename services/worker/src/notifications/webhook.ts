import {
  type JsonValue,
  type Monitor,
  type Webhook,
  type WebhookConfig,
  fetchWithTimeout,
  type Fetcher,
  createLogger,
  getErrorMessage,
  isJsonObject,
  readTextUpTo,
  toHeaders,
} from '@flarewatch/shared';
import type { AlertKind } from '../hub/alerts';
import { parseJson } from '../hub/sql';
import { getTemplate } from './templates';
import type { TemplateContext } from './templates/types';
import { singleLine } from './templates/format';

const log = createLogger('Webhook');

export const DEFAULT_WEBHOOK_TIMEOUT_MS = 5000;

function createDateFormatter(timeZone: string) {
  return new Intl.DateTimeFormat('en-US', {
    month: 'numeric',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone,
  });
}

export interface NotificationContext {
  deliveryId?: string;
  downAt?: number;
  monitor: Monitor;
  kind: AlertKind | 'summary';
  incidentStartTime: number;
  /** When it happened: the run's time, or when a held recovery came back up. */
  currentTime: number;
  /** From the incident's start to currentTime. */
  downtimeSeconds: number;
  reason: string;
  timeZone: string;
  /** Monitors behind this one that are down with it; their own alerts are held back. */
  alsoDown: string[];
  /** Reminders only: this one's number, counted from 1. */
  reminder?: number;
  ackedBy?: string;
}

/** A down alert sent the run its outage began; one delayed by a grace period, a retry or a reopen reads "still down". */
function isInitialOutage(ctx: NotificationContext): boolean {
  return ctx.kind === 'down' && ctx.downtimeSeconds === 0;
}

interface WebhookResult {
  success: boolean;
  statusCode?: number;
  error?: string;
}

export function formatNotificationMessage(ctx: NotificationContext): string {
  if (ctx.kind === 'summary') return ctx.reason;
  const { monitor, incidentStartTime, currentTime, reason, timeZone } = ctx;
  const formatter = createDateFormatter(timeZone);
  const downtimeMinutes = Math.round(ctx.downtimeSeconds / 60);

  if (ctx.kind === 'recovered') {
    return [
      `✅ ${monitor.name} is up!`,
      `The service recovered after ${downtimeMinutes} minutes of downtime.${ctx.ackedBy ? ` Acknowledged by ${ctx.ackedBy}.` : ''}`,
    ].join('\n');
  }

  if (ctx.kind === 'expiry') return `⚠️ ${monitor.name}: ${reason}`;

  const alsoDown = ctx.alsoDown.length > 0 ? [`Also down: ${ctx.alsoDown.join(', ')}`] : [];
  if (isInitialOutage(ctx)) {
    return [
      `🔴 ${monitor.name} is down`,
      `Detected at ${formatter.format(new Date(currentTime * 1000))}`,
      `Reason: ${reason || 'Unknown'}`,
      ...alsoDown,
    ].join('\n');
  }

  const reminder = ctx.kind === 'reminder' ? ` (reminder ${String(ctx.reminder)})` : '';
  return [
    `🔴 ${monitor.name} is still down${reminder}`,
    `Down since ${formatter.format(new Date(incidentStartTime * 1000))} (${downtimeMinutes} minutes)`,
    `Reason: ${reason || 'Unknown'}`,
    ...alsoDown,
  ].join('\n');
}

export function summaryContext(contexts: NotificationContext[]): NotificationContext {
  const currentTime = Math.max(...contexts.map((ctx) => ctx.currentTime));
  const groups = new Map<string, string[]>([
    ['Down', []],
    ['Recovered', []],
    ['Still down', []],
    ['Reminders', []],
    ['Expiry warnings', []],
  ]);
  for (const ctx of contexts) {
    const group =
      ctx.kind === 'recovered'
        ? 'Recovered'
        : ctx.kind === 'expiry'
          ? 'Expiry warnings'
          : ctx.kind === 'reminder'
            ? 'Reminders'
            : isInitialOutage(ctx)
              ? 'Down'
              : 'Still down';
    const detail =
      ctx.kind === 'recovered' && ctx.ackedBy
        ? ` (acknowledged by ${singleLine(ctx.ackedBy)})`
        : ctx.kind === 'expiry'
          ? `: ${singleLine(ctx.reason)}`
          : ctx.kind === 'reminder'
            ? ` (reminder ${String(ctx.reminder)})`
            : '';
    groups.get(group)!.push(`- ${singleLine(ctx.monitor.name)}${detail}`);
  }
  let reason = '';
  let included = 0;
  groups: for (const [name, lines] of groups) {
    for (const [index, line] of lines.entries()) {
      const next = `${reason}${index === 0 ? `${reason ? '\n\n' : ''}${name}\n` : '\n'}${line}`;
      const remaining = contexts.length - included - 1;
      const tail = remaining > 0 ? `\nand ${remaining} more` : '';
      if (next.length + tail.length > 1900) break groups;
      reason = next;
      included++;
    }
  }
  if (included < contexts.length)
    reason += `${reason ? '\n' : ''}and ${contexts.length - included} more`;
  return {
    monitor: {
      id: 'summary',
      name: `FlareWatch (${contexts.length} alerts)`,
      method: 'GET',
      target: '',
    },
    kind: 'summary',
    deliveryId: JSON.stringify(
      contexts.map(
        (ctx) =>
          ctx.deliveryId ?? [ctx.monitor.id, ctx.kind, ctx.incidentStartTime, ctx.currentTime],
      ),
    ),
    incidentStartTime: currentTime,
    currentTime,
    downtimeSeconds: 0,
    reason,
    timeZone: contexts[0]?.timeZone ?? 'UTC',
    alsoDown: [],
  };
}

function applyTemplate(payload: JsonValue, message: string): JsonValue {
  if (payload === '$MSG') {
    return message;
  }

  if (Array.isArray(payload)) {
    return payload.map((item) => applyTemplate(item, message));
  }

  if (isJsonObject(payload)) {
    const result: { [key: string]: JsonValue } = {};
    for (const [key, value] of Object.entries(payload)) {
      result[key] = applyTemplate(value, message);
    }
    return result;
  }

  return payload;
}

/**
 * An array repeats its key, the way an HTML form sends a multi-value field. An object has no form
 * representation, so it goes as JSON. `null` sends an empty field, not the text "null".
 */
function appendParams(target: URLSearchParams, payload: JsonValue | undefined): void {
  if (!isJsonObject(payload)) return;
  for (const [key, value] of Object.entries(payload)) {
    appendFormValue(target, key, value);
  }
}

function appendFormValue(target: URLSearchParams, key: string, value: JsonValue): void {
  if (Array.isArray(value)) {
    for (const item of value) appendFormValue(target, key, item);
    return;
  }
  if (value === null) {
    target.append(key, '');
    return;
  }
  target.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
}

/**
 * Text bound for the logs, without the webhook's URL or header values, which often carry its
 * secret. A short header value is no secret and masking it would garble the text.
 */
function redact(text: string, webhook: Webhook, finalUrl: string): string {
  const masked = [finalUrl, webhook.url].reduce(
    (result, secret) => result.replaceAll(secret, '<webhook URL>'),
    text,
  );
  return Object.values(webhook.headers ?? {})
    .flatMap((value) => [String(value), String(value).split(' ').pop() ?? ''])
    .filter((secret) => secret.length >= 8)
    .reduce((result, secret) => result.replaceAll(secret, '<header>'), masked);
}

/** The target without the user:pass@ of a URL; every other target exactly as written. */
function withoutCredentials(target: string): string {
  const url = URL.parse(target);
  if (!url || (!url.username && !url.password)) return target;
  url.username = '';
  url.password = '';
  return url.href;
}

export function buildTemplateContext(
  ctx: NotificationContext,
  webhook?: Pick<Webhook, 'url' | 'options'>,
): TemplateContext {
  const { monitor, incidentStartTime, currentTime, reason, timeZone } = ctx;
  const formatter = createDateFormatter(timeZone);

  return {
    monitorName: monitor.name,
    targetUrl: withoutCredentials(
      'target' in monitor ? monitor.target : typeof monitor.link === 'string' ? monitor.link : '',
    ),
    kind: ctx.kind,
    isInitialOutage: isInitialOutage(ctx),
    downtimeMinutes: Math.round(ctx.downtimeSeconds / 60),
    reason: reason || 'Unknown',
    alsoDown: ctx.alsoDown,
    ...(ctx.ackedBy !== undefined && { ackedBy: ctx.ackedBy }),
    ...(ctx.reminder !== undefined && { reminder: ctx.reminder }),
    timestamp: formatter.format(new Date(currentTime * 1000)),
    timestampIso: new Date(currentTime * 1000).toISOString(),
    incidentKey:
      ctx.kind === 'summary' ? crypto.randomUUID() : `${monitor.id}:${incidentStartTime}`,
    webhookUrl: webhook?.url ?? '',
    options: webhook?.options ?? {},
  };
}

/** Whether the channel takes this monitor's alerts: every monitor's, unless it lists some. */
export function routes(channel: { monitors?: string[] }, monitorId: string): boolean {
  return channel.monitors === undefined || channel.monitors.includes(monitorId);
}

// A synchronous fingerprint keeps a summary in the same dispatch order as single alerts.
function deliveryKey(id: string): string {
  let hash = 14695981039346656037n;
  for (const byte of new TextEncoder().encode(id))
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 1099511628211n);
  return 'fw-' + hash.toString(16);
}

export class WebhookNotifier {
  constructor(
    private config: WebhookConfig,
    private readonly fetcher: Fetcher = fetchWithTimeout,
  ) {}

  async send(
    ctx: NotificationContext,
    message: string,
    only?: Webhook,
    reserveRetry?: () => boolean,
  ): Promise<WebhookResult[]> {
    const configs = only ? [only] : Array.isArray(this.config) ? this.config : [this.config];
    return Promise.all(
      configs
        .filter((webhook) => routes(webhook, ctx.monitor.id))
        .map((webhook) => this.sendSingle(webhook, ctx, message, reserveRetry)),
    );
  }

  async sendSummary(webhook: Webhook, contexts: NotificationContext[]): Promise<WebhookResult> {
    const ctx = summaryContext(contexts);
    return this.sendSingle(webhook, ctx, formatNotificationMessage(ctx));
  }

  private async sendSingle(
    webhook: Webhook,
    ctx: NotificationContext,
    message: string,
    reserveRetry: () => boolean = () => true,
  ): Promise<WebhookResult> {
    const {
      url,
      template,
      method,
      headers,
      payload,
      payloadType,
      timeout = DEFAULT_WEBHOOK_TIMEOUT_MS,
    } = webhook;
    let finalUrl = url;
    try {
      let requestInit: RequestInit;

      const key =
        ctx.deliveryId &&
        deliveryKey(
          JSON.stringify([
            ctx.deliveryId,
            Array.isArray(this.config) ? this.config.indexOf(webhook) : 0,
            template,
            webhook.options?.from,
            webhook.options?.to,
          ]),
        );
      if (template) {
        const templateCtx = buildTemplateContext(
          template === 'resend' && ctx.downAt !== undefined
            ? {
                ...ctx,
                currentTime: ctx.downAt,
                downtimeSeconds: ctx.downAt - ctx.incidentStartTime,
              }
            : ctx,
          webhook,
        );
        if (key)
          templateCtx.deliveryKey =
            ctx.kind === 'summary' || ctx.kind === 'expiry'
              ? key
              : `${templateCtx.incidentKey}-${ctx.kind === 'recovered' ? 'up' : 'down'}-${new Date((ctx.downAt ?? ctx.currentTime) * 1000).toISOString()}~${key}`;
        const output = getTemplate(template)(templateCtx);

        const requestHeaders = toHeaders(headers);
        for (const [key, value] of Object.entries(output.headers)) {
          if (!requestHeaders.has(key)) {
            requestHeaders.set(key, value);
          }
        }

        finalUrl = output.url ?? finalUrl;

        requestInit = {
          method: method ?? output.method,
          headers: requestHeaders,
          body: output.body,
        };
      } else {
        // `param`/`x-www-form-urlencoded` need an object payload; reject early rather than
        // send a silently empty alert.
        if (payloadType !== undefined && payloadType !== 'json' && !isJsonObject(payload)) {
          return { success: false, error: `Webhook payloadType '${payloadType}' needs a payload` };
        }

        const templatedPayload =
          payload === undefined ? undefined : applyTemplate(payload, message);

        requestInit = this.buildRequest(payloadType ?? 'json', method, headers, templatedPayload);

        if (payloadType === 'param') {
          const urlWithParams = new URL(url);
          appendParams(urlWithParams.searchParams, templatedPayload);
          finalUrl = urlWithParams.toString();
        }
      }

      const requestHeaders = new Headers(requestInit.headers);
      const generatedKey = !requestHeaders.has('Idempotency-Key') && key;
      if (generatedKey) requestHeaders.set('Idempotency-Key', generatedKey);
      // The host only: a webhook URL often carries its secret (Telegram, Slack, Discord).
      log.info('Sending', { host: new URL(finalUrl).host });

      const send = async (headers: Headers) => {
        const response = await this.fetcher(finalUrl, {
          ...requestInit,
          headers,
          timeout,
          redirect: 'manual',
        });
        return { response, raw: response.ok ? '' : await readTextUpTo(response, 4096) };
      };
      let { response, raw } = await send(requestHeaders);
      if (
        template === 'resend' &&
        ctx.kind === 'down' &&
        generatedKey &&
        response.status === 409 &&
        typeof requestInit.body === 'string'
      ) {
        const conflict = parseJson(raw);
        if (
          isJsonObject(conflict) &&
          conflict.name === 'invalid_idempotent_request' &&
          reserveRetry()
        ) {
          const retryHeaders = new Headers(requestHeaders);
          retryHeaders.set('Idempotency-Key', `${generatedKey}-${deliveryKey(requestInit.body)}`);
          ({ response, raw } = await send(retryHeaders));
        }
      }
      if (!response.ok) {
        const body = redact(raw, webhook, finalUrl);
        log.info('Failed', { status: response.status, body: body.slice(0, 200) });
        return {
          success: false,
          statusCode: response.status,
          error: `HTTP ${response.status}`,
        };
      }

      // The receiver accepted the alert. A body that fails to release must not turn that into a retry.
      await response.body?.cancel().catch(() => {});
      log.info('Sent', { status: response.status });
      return { success: true, statusCode: response.status };
    } catch (error) {
      // A fetch error can quote the URL.
      const message = redact(getErrorMessage(error), webhook, finalUrl);
      log.error('Error', { error: message });
      return { success: false, error: message };
    }
  }

  private buildRequest(
    payloadType: string,
    method: string | undefined,
    headers: Webhook['headers'],
    payload: JsonValue | undefined,
  ): RequestInit {
    const requestHeaders = toHeaders(headers);

    switch (payloadType) {
      case 'json': {
        if (!requestHeaders.has('content-type')) {
          requestHeaders.set('content-type', 'application/json');
        }
        return {
          method: method ?? 'POST',
          headers: requestHeaders,
          body: JSON.stringify(payload),
        };
      }

      case 'x-www-form-urlencoded': {
        if (!requestHeaders.has('content-type')) {
          requestHeaders.set('content-type', 'application/x-www-form-urlencoded');
        }
        const formData = new URLSearchParams();
        appendParams(formData, payload);
        return {
          method: method ?? 'POST',
          headers: requestHeaders,
          body: formData.toString(),
        };
      }

      case 'param':
      default:
        return {
          method: method ?? 'GET',
          headers: requestHeaders,
        };
    }
  }
}

export function createNotifier(
  config: WebhookConfig | undefined,
  fetcher: Fetcher = fetchWithTimeout,
): WebhookNotifier | null {
  // An empty list would mark outages as alerted with nowhere to send them.
  if (!config || (Array.isArray(config) && config.length === 0)) return null;
  return new WebhookNotifier(config, fetcher);
}
