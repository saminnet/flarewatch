import * as z from 'zod/mini';
import {
  HUB_LOCATIONS,
  NOTIFICATION_TEMPLATES,
  type AccessConfig,
  type Announcement,
  type CheckResultWithLocation,
  type EmailAlert,
  type HeartbeatSignal,
  type HeartbeatState,
  type LatencySample,
  type Maintenance,
  type NotificationConfig,
  type PageConfig,
  type PullMonitor,
  type RuntimeConfig,
  type HubView,
  type Webhook,
} from './types';
import { isNormalizedMaintenance, knownZone, normalizeMaintenance } from './maintenance';
import { isValidAnnouncement, isVisitorAnnouncement } from './announcement';
import { HEADER_NAME, isJsonObject, isNonEmptyString, isSecureUrl, jsonPathKeys } from './utils';

const PULL_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'TCP_PING',
  'DNS',
  'DOMAIN',
] as const;
const MONITOR_METHODS = new Set<string>([...PULL_METHODS, 'HEARTBEAT']);
const HEARTBEAT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_HEARTBEAT_PERIOD_SECONDS = 2_678_400;
const MAX_HEARTBEAT_GRACE_SECONDS = 604_800;
/** A check or delivery may not outlast the minute between check runs. */
const MAX_TIMEOUT_MS = 60_000;
/** About half an hour on the one-minute cron, so a long outage cannot flood a channel. */
const MIN_REMINDER_CHECKS = 30;

/** With a base, a path on that site passes too. */
function isValidHttpUrl(value: string, base?: string): boolean {
  try {
    const url = new URL(value, base);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** A URL the page renders as a link: never javascript: or another scheme a click would run. */
function pageLink(field: string) {
  const error = `${field} must be an http(s) URL or a path`;
  return z
    .string({ error })
    .check(z.refine((value) => isValidHttpUrl(value, 'https://page.invalid'), { error }));
}

function pageImage(field: string) {
  const error = `${field} must be an https URL, a path or a data:image/png, jpeg, gif, webp or x-icon URL`;
  return z
    .string({ error })
    .check(
      z.refine(
        (value) =>
          URL.parse(value, 'https://page.invalid')?.protocol === 'https:' ||
          /^data:image\/(?:png|jpeg|gif|webp|x-icon)[;,]/i.test(value),
        { error },
      ),
    );
}

function isValidHostPort(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;

  try {
    const url = new URL(`http://${trimmed}`);
    if (!url.hostname || !url.port) return false;
    if (url.username || url.password) return false;
    if (url.pathname !== '/' || url.search || url.hash) return false;

    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;

    return true;
  } catch {
    return false;
  }
}

function targetIssue(method: string, target: string): string | null {
  if (method === 'DNS' || method === 'DOMAIN') {
    const host =
      /^(?=.{1,253}\.?$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*\.?$/i.test(
        target,
      );
    if (method === 'DOMAIN')
      return host && target.includes('.') && !target.endsWith('.') && !target.includes('_')
        ? null
        : 'DOMAIN target must be a registrable domain, such as example.com';
    return host ? null : 'DNS target must be a host name';
  }
  if (method === 'TCP_PING') {
    return isValidHostPort(target)
      ? null
      : 'TCP_PING target must be host:port (e.g. "example.com:443")';
  }
  const url = URL.parse(target.trim());
  if (url?.protocol !== 'http:' && url?.protocol !== 'https:') {
    return `${method} target must be an http(s) URL`;
  }
  const { username, password } = url;
  // A Worker drops them and sends the request, and flarewatch-proxy fails the check.
  return username || password
    ? `${method} target must not hold a username or password, send them in headers`
    : null;
}

/** Without a template, a param or form webhook sends its payload's fields, so it needs an object. */
function isAllowedPayload(
  template: string | undefined,
  payloadType: string | undefined,
  payload: unknown,
): boolean {
  if (payloadType === undefined || payloadType === 'json' || isJsonObject(payload)) return true;
  return template !== undefined && (payload === undefined || payload === null);
}

function asTypeGuard<T>(schema: z.ZodMiniType<SchemaOutput<T>>): (value: unknown) => value is T {
  return (value): value is T => schema.safeParse(value).success;
}

type Prev = [never, 0, 1, 2, 3];

/**
 * zod types every optional key as `T | undefined`, which the exact-optional types in types.ts do
 * not. Loosening a target type this way keeps `z.ZodMiniType<SchemaOutput<T>>` a real constraint:
 * a schema that drops a field or changes its type stops compiling. The depth stops the recursion
 * short of the self-referential JsonValue, which TS cannot expand.
 */
type SchemaOutput<T, Depth extends number = 4> = Depth extends 0
  ? unknown
  : { [K in keyof T]: SchemaOutput<T[K], Prev[Depth]> | undefined };

/** The record to store: its id and times plus the window as normalizeMaintenance returns it. */
export function toStoredMaintenance(value: unknown, { capped = true } = {}): Maintenance | null {
  if (!isJsonObject(value) || !isNonEmptyString(value.id)) return null;
  const { createdAt, updatedAt } = value;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null;
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) return null;
  const result = normalizeMaintenance(value, { capped });
  if ('error' in result) return null;
  return { ...result.value, id: value.id, createdAt, updatedAt };
}

/**
 * A stored window, already normalized: one that is not would reach the schedule maths raw. Size
 * caps are not checked, so a window stored before them still loads.
 */
export function isValidMaintenance(value: unknown): value is Maintenance {
  return toStoredMaintenance(value, { capped: false }) !== null && isNormalizedMaintenance(value);
}

function nonEmptyString(field: string) {
  const error = `${field} must be a non-empty string`;
  return z.string({ error }).check(z.minLength(1, { error }));
}

function intInRange(field: string, min: number, max: number) {
  const error = `${field} must be an integer from ${min} to ${max}`;
  return z.int({ error }).check(z.gte(min, { error }), z.lte(max, { error }));
}

const reminderError = `reminderEveryChecks must be an integer of at least ${MIN_REMINDER_CHECKS}`;

// Views map monitor ids to objects, and `__proto__` is not an ordinary key there.
const notProto = z.refine<string>((value) => value !== '__proto__', {
  error: 'id cannot be __proto__',
});

const monitorCommon = {
  id: nonEmptyString('id').check(notProto),
  name: nonEmptyString('name'),
  private: z.optional(z.boolean({ error: 'private must be a boolean' })),
  dependsOn: z.optional(z.array(z.string(), { error: 'dependsOn must be a list of monitor ids' })),
  reminderEveryChecks: z.optional(
    z.int({ error: reminderError }).check(z.gte(MIN_REMINDER_CHECKS, { error: reminderError })),
  ),
  link: z.optional(
    z.union([z.literal(false), pageLink('link')], {
      error: 'link must be false or an http(s) URL or a path',
    }),
  ),
};

function timeZone(field: string) {
  const error = `${field} must be an IANA time zone name such as Europe/Helsinki`;
  return z.string({ error }).check(z.refine((value) => knownZone(value) !== undefined, { error }));
}

function optionalString(field: string) {
  return z.optional(z.string({ error: `${field} must be a string` }));
}

function optionalBoolean(field: string) {
  return z.optional(z.boolean({ error: `${field} must be a boolean` }));
}

/** Where a check runs. The message never quotes the value: a Globalping URL holds a token. */
function checkLocation(field: string) {
  const error = `${field} must be an http(s) URL, globalping://<token> or 'vpc'`;
  return z
    .string({ error })
    .check(
      z.refine(
        (value) =>
          value === 'vpc' ||
          (value.startsWith('globalping://')
            ? Boolean(URL.parse(value)?.hostname)
            : isValidHttpUrl(value)),
        { error },
      ),
    );
}

const HEADERS_ERROR = 'headers must map names to strings or numbers';

const pullMonitorShape = {
  ...monitorCommon,
  method: z.enum(PULL_METHODS),
  target: z.string({ error: 'target must be a string' }),
  checkEveryMinutes: z.optional(intInRange('checkEveryMinutes', 1, 1440)),
  downAfterChecks: z.optional(intInRange('downAfterChecks', 1, 10)),
  dnsRecordType: z.optional(z.enum(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'CAA'])),
  dnsExpected: z.optional(
    z
      .array(nonEmptyString('dnsExpected'))
      .check(z.minLength(1, { error: 'dnsExpected must list at least one value' })),
  ),
  dnsResolver: z.optional(
    z.string().check(
      z.refine((value) => URL.parse(value)?.protocol === 'https:', {
        error: 'dnsResolver must be an https URL',
      }),
    ),
  ),
  domainExpiryDays: z.optional(intInRange('domainExpiryDays', 1, 365)),
  tooltip: optionalString('tooltip'),
  hideLatencyChart: optionalBoolean('hideLatencyChart'),
  expectedCodes: z.optional(
    z
      .array(intInRange('expectedCodes', 100, 599), {
        error: 'expectedCodes must be a list of status codes',
      })
      .check(z.minLength(1, { error: 'expectedCodes must list at least one status code' })),
  ),
  timeout: z.optional(intInRange('timeout', 1, MAX_TIMEOUT_MS)),
  maxLatencyMs: z.optional(
    z
      .int({ error: 'maxLatencyMs must be a positive integer' })
      .check(z.gte(1, { error: 'maxLatencyMs must be a positive integer' })),
  ),
  headers: z.optional(
    z.record(z.string(), z.union([z.string(), z.number()], { error: HEADERS_ERROR }), {
      error: HEADERS_ERROR,
    }),
  ),
  body: optionalString('body'),
  responseKeyword: z.optional(nonEmptyString('responseKeyword')),
  responseForbiddenKeyword: z.optional(nonEmptyString('responseForbiddenKeyword')),
  responseJsonPath: z.optional(
    z.string({ error: 'responseJsonPath must be a string' }).check(
      z.refine((path) => jsonPathKeys(path) !== null, {
        error: 'responseJsonPath must be a path like $.a.b[0].c',
      }),
    ),
  ),
  responseJsonValue: z.optional(
    z.union([z.string(), z.number(), z.boolean(), z.null()], {
      error: 'responseJsonValue must be a string, number, boolean or null',
    }),
  ),
  responseHeaderEquals: z.optional(
    z
      .record(z.string(), z.string({ error: 'responseHeaderEquals values must be strings' }), {
        error: 'responseHeaderEquals must map header names to strings',
      })
      .check(
        z.refine((headers) => Object.keys(headers).length > 0, {
          error: 'responseHeaderEquals must name at least one header',
        }),
        z.refine((headers) => Object.keys(headers).every((name) => HEADER_NAME.test(name)), {
          error: 'responseHeaderEquals: bad header name',
        }),
      ),
  ),
  checkProxy: z.optional(checkLocation('checkProxy')),
  checkProxyFallback: optionalBoolean('checkProxyFallback'),
  confirmVia: z.optional(
    z.union(
      [
        checkLocation('confirmVia'),
        z.array(checkLocation('confirmVia')).check(
          z.refine((places) => places.length >= 1 && places.length <= 5, {
            error: 'confirmVia must have 1 to 5 places',
          }),
          z.refine((places) => new Set(places).size === places.length, {
            error: 'confirmVia must not contain duplicates',
          }),
        ),
      ],
      { error: "confirmVia must be an http(s) URL, globalping://<token> or 'vpc'" },
    ),
  ),
  confirmQuorum: z.optional(intInRange('confirmQuorum', 1, 5)),
  pingProtocol: z.optional(
    z.enum(['tcp', 'icmp'], { error: "pingProtocol must be 'tcp' or 'icmp'" }),
  ),
  sslCheckEnabled: optionalBoolean('sslCheckEnabled'),
  sslCheckDaysBeforeExpiry: z.optional(intInRange('sslCheckDaysBeforeExpiry', 0, 3650)),
  sslIgnoreSelfSigned: optionalBoolean('sslIgnoreSelfSigned'),
} satisfies Record<keyof PullMonitor, z.ZodMiniType>;

/** For a strict object, so a misspelt field fails the config instead of being ignored. */
const unknownFieldError = {
  error: (issue: z.core.$ZodRawIssue) =>
    issue.code === 'unrecognized_keys'
      ? `unknown field ${issue.keys.map((key) => JSON.stringify(key)).join(', ')}`
      : undefined,
};

export function confirmPlaces(confirmVia: string | string[] | undefined): string[] {
  return confirmVia === undefined ? [] : [confirmVia].flat();
}

const pullMonitorSchema = z.strictObject(pullMonitorShape, unknownFieldError).check((ctx) => {
  const {
    method,
    target,
    responseJsonPath,
    responseJsonValue,
    checkProxy,
    confirmVia,
    confirmQuorum,
  } = ctx.value;
  const confirmers = confirmPlaces(confirmVia);
  const issues = [
    targetIssue(method, target),
    networkMonitorIssue(ctx.value),
    (responseJsonPath === undefined) !== (responseJsonValue === undefined)
      ? 'responseJsonPath and responseJsonValue go together'
      : null,
    confirmers.some((place) => place === checkProxy)
      ? 'confirmVia must be another place than checkProxy'
      : null,
    confirmQuorum !== undefined && confirmers.length === 0
      ? 'confirmQuorum requires confirmVia'
      : null,
    confirmQuorum !== undefined && confirmQuorum > confirmers.length
      ? 'confirmQuorum must not exceed the number of confirmVia places'
      : null,
  ];
  for (const message of issues) {
    if (message) ctx.issues.push({ code: 'custom', message, input: ctx.value });
  }
});

export function networkMonitorIssue(target: SchemaOutput<PullMonitor>): string | null {
  if (target.method !== 'DNS' && target.method !== 'DOMAIN') return null;
  const fields = [
    'checkProxy',
    'checkProxyFallback',
    'confirmVia',
    'expectedCodes',
    'headers',
    'body',
    'responseKeyword',
    'responseForbiddenKeyword',
    'responseJsonPath',
    'responseJsonValue',
    'responseHeaderEquals',
    'sslCheckEnabled',
    'sslCheckDaysBeforeExpiry',
    'sslIgnoreSelfSigned',
    'pingProtocol',
  ] as const;
  const field = fields.find((name) => target[name] !== undefined);
  return field ? `${field} is not supported by ${target.method}` : null;
}

const heartbeatMonitorSchema = z.strictObject(
  {
    ...monitorCommon,
    id: z
      .string()
      .check(
        z.regex(HEARTBEAT_ID, { error: 'HEARTBEAT id must match ^[A-Za-z0-9_-]{1,64}$' }),
        notProto,
      ),
    method: z.literal('HEARTBEAT'),
    periodSeconds: intInRange('periodSeconds', 60, MAX_HEARTBEAT_PERIOD_SECONDS),
    graceSeconds: intInRange('graceSeconds', 0, MAX_HEARTBEAT_GRACE_SECONDS),
    target: z.optional(z.never({ error: 'HEARTBEAT must not define target' })),
    checkProxy: z.optional(z.never({ error: 'HEARTBEAT must not define checkProxy' })),
    maxLatencyMs: z.optional(z.never({ error: 'HEARTBEAT must not define maxLatencyMs' })),
    tooltip: optionalString('tooltip'),
  },
  unknownFieldError,
);

function methodIssue(method: unknown): string {
  const upper = typeof method === 'string' ? method.toUpperCase() : undefined;
  return upper !== undefined && upper !== method && MONITOR_METHODS.has(upper)
    ? `method must be uppercase: "${upper}"`
    : `unknown method ${JSON.stringify(method)}`;
}

const monitorSchema = z.pipe(
  z.looseObject(
    { method: z.string({ error: 'method must be a string' }) },
    { error: 'entry must be an object' },
  ),
  z.discriminatedUnion('method', [pullMonitorSchema, heartbeatMonitorSchema], {
    error: (issue) =>
      issue.code === 'invalid_union' && isJsonObject(issue.input)
        ? methodIssue(issue.input.method)
        : undefined,
  }),
);

const monitorListSchema = z.array(monitorSchema).check((ctx) => {
  const ids = new Set<string>();
  ctx.value.forEach((monitor, index) => {
    if (ids.has(monitor.id)) {
      ctx.issues.push({
        code: 'custom',
        message: 'id must be unique',
        input: monitor,
        path: [index],
      });
    }
    ids.add(monitor.id);
  });
  const byId = new Map(ctx.value.map((monitor) => [monitor.id, monitor]));
  ctx.value.forEach((monitor, index) => {
    for (const message of dependencyIssues(monitor, byId)) {
      ctx.issues.push({ code: 'custom', message, input: monitor, path: [index] });
    }
  });
});

type DependencyNode = { id: string; dependsOn?: string[] | undefined };

function dependencyIssues(monitor: DependencyNode, byId: Map<string, DependencyNode>): string[] {
  const dependsOn = monitor.dependsOn ?? [];
  const issues: string[] = [];
  dependsOn.forEach((id, index) => {
    if (id === monitor.id) issues.push('dependsOn cannot list the monitor itself');
    else if (!byId.has(id)) issues.push(`dependsOn: no monitor has id "${id}"`);
    else if (dependsOn.indexOf(id) !== index) issues.push(`dependsOn lists "${id}" twice`);
  });
  const loop = loopFrom(monitor.id, byId);
  if (loop) issues.push(`dependsOn forms a loop: ${loop.join(' → ')}`);
  return issues;
}

/** A dependency path from `start` back to itself, if there is one. */
function loopFrom(start: string, byId: Map<string, DependencyNode>): string[] | null {
  const seen = new Set<string>();
  const walk = (id: string, path: string[]): string[] | null => {
    for (const next of byId.get(id)?.dependsOn ?? []) {
      if (next === start) {
        if (path.length > 1) return [...path, start];
        continue;
      }
      if (seen.has(next) || !byId.has(next)) continue;
      seen.add(next);
      const loop = walk(next, [...path, next]);
      if (loop) return loop;
    }
    return null;
  };
  return walk(start, [start]);
}

const statusPageSchema: z.ZodMiniType<SchemaOutput<PageConfig>> = z.strictObject(
  {
    title: z.optional(z.string()),
    timezone: z.optional(
      z.string().check(
        z.refine((value) => knownZone(value) !== undefined, {
          error: (issue) => 'Unknown page timezone: ' + String(issue.input),
        }),
      ),
    ),
    visibility: z.optional(z.enum(['public', 'private'])),
    subscribers: z.optional(
      z.strictObject(
        {
          provider: z.optional(z.enum(['resend', 'cloudflare'])),
          from: z.string().check(z.minLength(3), z.maxLength(320), z.regex(/^[^\r\n]+@[^\r\n]+$/)),
          dailySendCap: z.optional(intInRange('dailySendCap', 1, 100000)),
          maxSubscribers: z.optional(intInRange('maxSubscribers', 1, 100000)),
        },
        unknownFieldError,
      ),
    ),
    links: z.optional(
      z.array(
        z.object({
          link: pageLink('links[].link'),
          label: z.string(),
          highlight: z.optional(z.boolean()),
        }),
      ),
    ),
    favicon: z.optional(pageImage('favicon')),
    logo: z.optional(pageImage('logo')),
    group: z.optional(z.record(z.string(), z.array(z.string()))),
    apiCorsOrigins: z.optional(z.array(z.string())),
  },
  unknownFieldError,
);

const webhookMethod = z.pipe(
  z.string().check(z.toUpperCase()),
  z.enum(['GET', 'POST', 'PUT', 'PATCH']),
);

const webhookTimeout = intInRange('timeout', 1, MAX_TIMEOUT_MS);

const webhookShape = {
  url: z.string().check(z.refine(isValidHttpUrl)),
  template: z.optional(z.enum(NOTIFICATION_TEMPLATES)),
  options: z.optional(z.record(z.string(), z.string())),
  method: z.optional(webhookMethod),
  headers: z.optional(z.record(z.string(), z.union([z.string(), z.number()]))),
  payloadType: z.optional(z.enum(['param', 'json', 'x-www-form-urlencoded'])),
  payload: z.optional(z.json()),
  timeout: z.optional(webhookTimeout),
  monitors: z.optional(z.array(z.string(), { error: 'monitors must be a list of monitor ids' })),
};

// Strict: a misspelt `monitors` would otherwise vanish and route every monitor to the webhook.
const webhookSchema: z.ZodMiniType<SchemaOutput<Webhook>> = z
  .strictObject(webhookShape)
  .check(
    z.refine((webhook) => isAllowedPayload(webhook.template, webhook.payloadType, webhook.payload)),
  );

const plainEmailAddress = z
  .string()
  .check(z.minLength(3), z.maxLength(320), z.regex(/^[^\s<>@]+@[^\s<>@]+$/));

const emailAlertShape = {
  from: plainEmailAddress,
  to: plainEmailAddress,
  monitors: z.optional(z.array(z.string(), { error: 'monitors must be a list of monitor ids' })),
};

const emailAlertSchema: z.ZodMiniType<SchemaOutput<EmailAlert>> = z.strictObject(emailAlertShape);

const notificationSchema: z.ZodMiniType<SchemaOutput<NotificationConfig>> = z.object({
  summaryAfter: z.optional(intInRange('summaryAfter', 2, 50)),
  webhook: z.optional(z.union([webhookSchema, z.array(webhookSchema)])),
  email: z.optional(z.union([emailAlertSchema, z.array(emailAlertSchema)])),
  timeZone: z.optional(timeZone('timeZone')),
  gracePeriod: z.optional(z.number()),
  skipNotificationIds: z.optional(z.array(z.string())),
  skipErrorChangeNotification: z.optional(z.boolean()),
});

const runtimeConfigSchema: z.ZodMiniType<SchemaOutput<RuntimeConfig>> = z
  .object({
    monitors: monitorListSchema,
    hubLocation: z.optional(z.enum(HUB_LOCATIONS)),
    statusPage: z.optional(statusPageSchema),
    notification: z.optional(notificationSchema),
  })
  .check((ctx) => {
    const ids = ctx.value.monitors.map(({ id }) => id);
    const checkMonitors = (
      field: 'webhook' | 'email',
      entries:
        | { monitors?: unknown[] | undefined }
        | ({ monitors?: unknown[] | undefined } | undefined)[]
        | undefined,
    ) => {
      const listed = Array.isArray(entries);
      (listed ? entries : [entries]).forEach((entry, index) => {
        for (const id of entry?.monitors ?? []) {
          if (typeof id !== 'string' || ids.includes(id)) continue;
          ctx.issues.push({
            code: 'custom',
            message: `no monitor has id "${id}"`,
            input: entry,
            path: ['notification', field, ...(listed ? [index] : []), 'monitors'],
          });
        }
      });
    };
    checkMonitors('webhook', ctx.value.notification?.webhook);
    checkMonitors('email', ctx.value.notification?.email);
  });

const PROVIDER_ID = /^[A-Za-z0-9_-]{1,32}$/;
const ACCESS_RULE = /^(\*@[^@\s]+|[^@\s*]+@[^@\s]+|group:\S+|github:[A-Za-z0-9-]+)$/;

const providerId = z
  .string()
  .check(z.regex(PROVIDER_ID, { error: 'provider id must match ^[A-Za-z0-9_-]{1,32}$' }));
const accessRules = z.array(
  z.string().check(
    z.regex(ACCESS_RULE, {
      error: 'access rules are an email, *@domain, group:<name> or github:<login>',
    }),
  ),
);

const accessConfigSchema: z.ZodMiniType<SchemaOutput<AccessConfig>> = z
  .object({
    providers: z.optional(
      z.array(
        z.union([
          z.object({
            id: providerId,
            name: nonEmptyString('provider name'),
            type: z.literal('github'),
            clientId: nonEmptyString('clientId'),
          }),
          z.object({
            id: providerId,
            name: nonEmptyString('provider name'),
            type: z.optional(z.literal('oidc')),
            issuer: z.string().check(
              z.refine(isSecureUrl, {
                error: 'issuer must be an https URL (http only on localhost)',
              }),
            ),
            clientId: nonEmptyString('clientId'),
          }),
        ]),
      ),
    ),
    operators: z.optional(accessRules),
    members: z.optional(accessRules),
    audiences: z.optional(
      z.record(z.string(), z.object({ members: accessRules, groups: z.array(z.string()) })),
    ),
  })
  .check(
    z.refine(
      (access) => {
        const ids = (access.providers ?? []).map((provider) => provider.id.toLowerCase());
        return new Set(ids).size === ids.length;
      },
      { error: 'provider ids must be unique' },
    ),
  );

const heartbeatRunSchema = z.object({
  at: z.number(),
  outcome: z.enum(['ok', 'late', 'fail', 'miss']),
  startedAt: z.exactOptional(z.number()),
  lateSec: z.exactOptional(z.number()),
});

const heartbeatSignalShape = {
  lastSuccess: z.exactOptional(z.number()),
  lastFail: z.exactOptional(z.number()),
  lastStart: z.exactOptional(z.number()),
  message: z.exactOptional(z.string()),
  runs: z.exactOptional(z.array(heartbeatRunSchema)),
};

const heartbeatSignalSchema = z.object(heartbeatSignalShape);

const heartbeatStateSchema = z.object({
  ...heartbeatSignalShape,
  status: z.enum(['up', 'late', 'pending', 'running', 'down']),
  deadline: z.exactOptional(z.number()),
  misses: z.exactOptional(z.array(z.number())),
});

const incidentSchema = z.object({
  acked_at: z.exactOptional(z.number()),
  acked_by: z.exactOptional(z.string()),
  start: z.array(z.number()),
  end: z.exactOptional(z.number()),
  error: z.array(z.string()),
});

const latencySampleSchema = z.object({ loc: z.string(), ping: z.number(), time: z.number() });

const viewMonitorsSchema = z.record(
  z.string(),
  z.object({
    status: z.enum(['up', 'late', 'pending', 'running', 'down', 'degraded']),
    warning: z.exactOptional(z.string()),
    startedAt: z.exactOptional(z.number()),
    incidents: z.array(incidentSchema),
    latest: z.exactOptional(latencySampleSchema),
    heartbeat: z.exactOptional(heartbeatStateSchema),
  }),
);

const viewSchema = (
  isAnnouncement: (value: unknown) => value is Announcement,
): z.ZodMiniType<SchemaOutput<HubView>> =>
  z.object({
    lastUpdate: z.number(),
    maintenances: z.array(z.custom<Maintenance>(isValidMaintenance)),
    announcements: z.array(z.custom<Announcement>(isAnnouncement)),
    monitors: viewMonitorsSchema,
  });

export function configIssues(value: unknown): string[] {
  const result = runtimeConfigSchema.safeParse(value);
  if (result.success) return [];

  const monitors = isJsonObject(value) && Array.isArray(value.monitors) ? value.monitors : [];
  return result.error.issues.map(({ path, message }) => {
    const [first, index] = path;
    const monitor: unknown = first === 'monitors' ? monitors[Number(index)] : undefined;
    if (monitor === undefined) return `${path.map(String).join('.') || 'config'}: ${message}`;
    const id =
      isJsonObject(monitor) && isNonEmptyString(monitor.id) ? monitor.id : `#${String(index)}`;
    return `monitor "${id}": ${message}`;
  });
}

function parseSecretEntries<T, Parsed>(
  text: string,
  monitorIds: string[],
  label: string,
  knownKeys: ReadonlySet<string>,
  schema: z.ZodMiniType<Parsed>,
  accept: (data: Parsed) => T | undefined,
  prepare?: (entry: unknown, index: number, issues: string[]) => unknown,
) {
  const entries: T[] = [];
  const issues: string[] = [];
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    issues.push('not valid JSON');
    return { entries, issues };
  }
  const raw: unknown[] = Array.isArray(value) ? value : [value];
  raw.forEach((item, index) => {
    let entry = prepare ? prepare(item, index, issues) : item;
    // An unknown field or monitor id is ignored, not fatal. Issues count them without naming them,
    // since any part of the secret could carry a token or private address.
    if (isJsonObject(entry)) {
      const known = Object.entries(entry).filter(([key]) => knownKeys.has(key));
      const unknown = Object.keys(entry).length - known.length;
      if (unknown > 0)
        issues.push(`${label} ${index + 1}: ${countOf(unknown, 'unknown field')} ignored`);
      entry = Object.fromEntries(known);
    }
    if (isJsonObject(entry) && Array.isArray(entry.monitors)) {
      const listed: unknown[] = entry.monitors;
      const monitors = listed.filter((id) => typeof id !== 'string' || monitorIds.includes(id));
      const unknown = listed.length - monitors.length;
      if (unknown > 0) {
        issues.push(
          `${label} ${index + 1}.monitors: ${countOf(unknown, 'unknown monitor id')} ignored`,
        );
      }
      entry = { ...entry, monitors };
    }
    const result = schema.safeParse(entry);
    const accepted = result.success ? accept(result.data) : undefined;
    if (accepted !== undefined) entries.push(accepted);
    for (const { path, message } of result.error?.issues ?? []) {
      // The top field only: a deeper key sits inside headers or options and could be a token.
      issues.push(
        `${label} ${index + 1}${path.length > 0 ? `.${String(path[0])}` : ''}: ${message}`,
      );
    }
  });
  return { entries, issues };
}

/**
 * The webhooks in the FLAREWATCH_WEBHOOKS secret, one or a list as in `notification.webhook`.
 * A bad entry is dropped with an issue; the others still alert. Issues never quote the secret.
 * `monitorIds` are the configured monitors, which an entry's `monitors` may list.
 */
export function parseSecretWebhooks(text: string, monitorIds: string[]) {
  const { entries: webhooks, issues } = parseSecretEntries(
    text,
    monitorIds,
    'webhook',
    new Set(Object.keys(webhookShape)),
    webhookSchema,
    (data) => (isWebhook(data) ? data : undefined),
    (entry, index, list) => {
      // A bad timeout falls back to the default: dropping the webhook would silence its alerts,
      // and unlike the config, the secret has no CI check to catch it first.
      const timeout = isJsonObject(entry) ? webhookTimeout.safeParse(entry.timeout) : undefined;
      if (isJsonObject(entry) && entry.timeout !== undefined && timeout?.error) {
        list.push(
          `webhook ${index + 1}.timeout: ${timeout.error.issues[0]?.message}; using the default`,
        );
        return { ...entry, timeout: undefined };
      }
      return entry;
    },
  );
  return { webhooks, issues };
}

/**
 * Operator email alerts in the FLAREWATCH_ALERT_EMAILS secret, one or a list as in
 * `notification.email`. Issues never quote the secret.
 */
export function parseSecretAlertEmails(text: string, monitorIds: string[]) {
  const { entries: emails, issues } = parseSecretEntries(
    text,
    monitorIds,
    'email',
    new Set(Object.keys(emailAlertShape)),
    emailAlertSchema,
    (data) =>
      typeof data.from === 'string' && typeof data.to === 'string'
        ? {
            from: data.from,
            to: data.to,
            ...(Array.isArray(data.monitors) && {
              monitors: data.monitors.filter((id): id is string => typeof id === 'string'),
            }),
          }
        : undefined,
  );
  return { emails, issues };
}

function countOf(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export function accessConfigIssues(value: unknown, pageGroups: string[]): string[] {
  const result = accessConfigSchema.safeParse(value);
  if (!result.success) {
    return result.error.issues.map(
      ({ path, message }) => `${['access', ...path.map(String)].join('.')}: ${message}`,
    );
  }
  if (!isAccessConfig(value)) return [];
  // An audience whose groups are not on the page would sign in to an empty page.
  return Object.entries(value.audiences ?? {}).flatMap(([name, audience]) =>
    audience.groups
      .filter((group) => !pageGroups.includes(group))
      .map((group) => `access.audiences.${name}: no page group is named "${group}"`),
  );
}

/** Returns only the known signal fields, so a foreign key in storage cannot override derived state. */
export function parseHeartbeatSignal(value: unknown): HeartbeatSignal | null {
  const result = heartbeatSignalSchema.safeParse(value);
  return result.success ? result.data : null;
}

export function parseHeartbeatState(value: unknown): HeartbeatState | null {
  const result = heartbeatStateSchema.safeParse(value);
  return result.success ? result.data : null;
}

export const isHubView = asTypeGuard<HubView>(viewSchema(isValidAnnouncement));
/** The view a visitor may see, as the location cache holds it: no update names its responder. */
export const isVisitorView = asTypeGuard<HubView>(viewSchema(isVisitorAnnouncement));
const isAccessConfig = asTypeGuard<AccessConfig>(accessConfigSchema);
const isWebhook = asTypeGuard<Webhook>(webhookSchema);
export const isLatencySamples = asTypeGuard<LatencySample[]>(z.array(latencySampleSchema));

const checkResultWithLocationSchema: z.ZodMiniType<SchemaOutput<CheckResultWithLocation>> =
  z.object({
    location: z.string(),
    result: z.discriminatedUnion('ok', [
      z.object({
        ok: z.literal(true),
        latency: z.number(),
        warning: z.exactOptional(z.object({ text: z.string(), expiryDate: z.number() })),
        ssl: z.exactOptional(
          z.object({
            expiryDate: z.number(),
            daysUntilExpiry: z.number(),
            issuer: z.exactOptional(z.string()),
            subject: z.exactOptional(z.string()),
          }),
        ),
      }),
      z.object({ ok: z.literal(false), error: z.string(), latency: z.exactOptional(z.number()) }),
    ]),
  });
export const isCheckResultWithLocation = asTypeGuard<CheckResultWithLocation>(
  checkResultWithLocationSchema,
);

export function parseMaintenances(value: unknown): Maintenance[] {
  return Array.isArray(value) ? value.filter(isValidMaintenance) : [];
}
