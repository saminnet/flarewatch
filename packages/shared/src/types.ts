import type { HeartbeatSchedule } from './schedule';

export type PageConfig = {
  subscribers?: {
    provider?: 'resend' | 'cloudflare';
    from: string;
    dailySendCap?: number;
    maxSubscribers?: number;
  };
  title?: string;
  timezone?: string;
  links?: PageConfigLink[];
  group?: PageConfigGroup;
  favicon?: string;
  logo?: string;
  apiCorsOrigins?: string[];
  /** 'private' shows visitors only the sign-in page. Defaults to 'public'. */
  visibility?: 'public' | 'private';
};

export type PageConfigGroup = { [key: string]: string[] };

/** A sign-in provider. OpenID Connect by default; GitHub has its own flow. */
export type AuthProvider =
  | {
      /** Letters, digits, `-` and `_`. Keys the client secret in FLAREWATCH_OIDC_SECRETS. */
      id: string;
      name: string;
      type?: 'oidc';
      /** The issuer URL; its /.well-known/openid-configuration is read at sign-in. */
      issuer: string;
      clientId: string;
    }
  | { id: string; name: string; type: 'github'; clientId: string };

/**
 * Who may sign in and what they see. A rule is an email (`me@example.com`), a
 * domain (`*@example.com`), a group claim (`group:admins`) or a GitHub login
 * (`github:octocat`).
 */
export type AccessConfig = {
  providers?: AuthProvider[];
  /** Everything, including maintenance editing and ping URLs. */
  operators?: string[];
  /** Every monitor, private ones included, read only. */
  members?: string[];
  /** Published monitors plus the monitors in these page groups. */
  audiences?: Record<string, { members: string[]; groups: string[] }>;
  /** Lets people sign MCP apps on their computer in to /mcp, which then needs sign-in on every page. */
  mcp?: boolean;
};

type PageConfigLink = {
  link: string;
  label: string;
  highlight?: boolean;
};

/**
 * Repeats the window from its start and end, which must be at most 24 hours apart. Each run
 * starts at the start's wall-clock time in `timeZone`.
 */
export type MaintenanceRepeat = {
  every: 'day' | 'week' | 'month';
  /** Weekly only: 0 is Sunday. Defaults to the start's weekday. */
  weekdays?: number[];
  /** Monthly only: 1 to 31. Defaults to the start's day; months without that day are skipped. */
  dayOfMonth?: number;
  /** No run starts after this. Without it the window repeats for good. */
  until?: number | string;
  /** An IANA time zone, like Europe/Berlin. Defaults to UTC. */
  timeZone?: string;
};

export type MaintenanceConfig = {
  monitors?: string[];
  title?: string;
  body: string;
  start: number | string;
  end?: number | string;
  color?: string;
  repeat?: MaintenanceRepeat;
};

export type Maintenance = MaintenanceConfig & {
  id: string;
  /** Unix timestamp (ms) */
  createdAt: number;
  /** Unix timestamp (ms) */
  updatedAt: number;
};

export type IncidentStatus = 'investigating' | 'identified' | 'monitoring' | 'resolved';

export type AnnouncementUpdate = {
  at: string;
  status: IncidentStatus;
  body: string;
  /** The responder. The hub always stores it, and only operators see it. */
  by?: string;
};

export type AnnouncementConfig = {
  kind?: 'notice' | 'incident';
  monitors?: string[];
  status?: IncidentStatus;
  updates?: AnnouncementUpdate[];
  title: string;
  body: string;
  /** Unix timestamp (ms) or a date/time string. */
  end?: number | string;
};

export type Announcement = AnnouncementConfig & {
  id: string;
  /** Unix timestamp (ms) */
  createdAt: number;
  /** Unix timestamp (ms) */
  updatedAt: number;
};

export type PullMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'HEAD'
  | 'OPTIONS'
  | 'TCP_PING'
  | 'DNS'
  | 'DOMAIN';

export type PullMonitor = {
  id: string;
  name: string;
  method: PullMethod;
  target: string;
  checkEveryMinutes?: number;
  downAfterChecks?: number;
  dnsRecordType?: 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'NS' | 'CAA';
  dnsExpected?: string[];
  dnsResolver?: string;
  domainExpiryDays?: number;
  tooltip?: string;
  /**
   * Clickable link on the monitor name: auto-links to `target` if HTTP/HTTPS
   * (default), a URL string overrides it, `false` disables it.
   */
  link?: string | false;
  hideLatencyChart?: boolean;
  /** Shows the monitor as degraded while its latest response took longer than this many milliseconds. Never alerts. */
  maxLatencyMs?: number;
  expectedCodes?: number[];
  timeout?: number;
  headers?: { [key: string]: string | number };
  body?: string;
  responseKeyword?: string;
  responseForbiddenKeyword?: string;
  /** A path like `$.a.b[0].c` into the JSON body; the value there must equal `responseJsonValue`. */
  responseJsonPath?: string;
  responseJsonValue?: string | number | boolean | null;
  /** Response headers that must be present with exactly these values. Names ignore case. */
  responseHeaderEquals?: Record<string, string>;
  checkProxy?: string;
  checkProxyFallback?: boolean;
  /**
   * One to five places to check from, in `checkProxy`'s formats, after the primary check and
   * any fallback fail. The failed primary and each place that answered vote, and the monitor is
   * down when more than half of the votes are down. A place that cannot be reached does not vote.
   */
  confirmVia?: string | string[];
  /** How many `confirmVia` places must answer before the vote counts. Defaults to one. */
  confirmQuorum?: number;
  pingProtocol?: 'tcp' | 'icmp';
  sslCheckEnabled?: boolean;
  sslCheckDaysBeforeExpiry?: number;
  sslIgnoreSelfSigned?: boolean;
  /**
   * Hide from the status page and public API. The monitor is still checked,
   * stored, and alerted. Only operators, members, and audiences whose page
   * group holds it see it.
   */
  private?: boolean;
  /** Monitor ids this one reaches its target through. While one of them is down, this one sends no alert of its own. */
  dependsOn?: string[];
  /** Check runs between reminders while the monitor stays down after its down alert, at least 30. Off when absent. */
  reminderEveryChecks?: number;
};

type HeartbeatCommon = {
  id: string;
  name: string;
  method: 'HEARTBEAT';
  graceSeconds: number;
  private?: boolean;
  dependsOn?: string[];
  /** Check runs between reminders while the job stays down after its down alert, at least 30. Off when absent. */
  reminderEveryChecks?: number;
  link?: string | false;
  tooltip?: string;
};

export type HeartbeatMonitor = HeartbeatCommon & HeartbeatSchedule;

export type Monitor = PullMonitor | HeartbeatMonitor;

export type MonitorTarget = PullMonitor;

export function isPublicMonitor(monitor: Pick<MonitorTarget, 'private'>): boolean {
  return monitor.private !== true;
}

export const HUB_LOCATIONS = [
  'wnam',
  'enam',
  'sam',
  'weur',
  'eeur',
  'apac',
  'apac-ne',
  'apac-se',
  'oc',
  'afr',
  'me',
] as const;

export type WorkerConfig = {
  /** Placement hint for a new hub only. An existing hub does not move. */
  hubLocation?: (typeof HUB_LOCATIONS)[number];
  monitors: Monitor[];
  notification?: NotificationConfig;
  callbacks?: {
    onStatusChange?: (
      env: unknown,
      monitor: Monitor,
      isUp: boolean,
      timeIncidentStart: number,
      timeNow: number,
      reason: string,
    ) => Promise<void>;
    onIncident?: (
      env: unknown,
      monitor: Monitor,
      timeIncidentStart: number,
      timeNow: number,
      reason: string,
    ) => Promise<void>;
  };
};

export type EmailAlert = {
  from: string;
  to: string;
  monitors?: string[];
  /** Include a heartbeat job's `/fail` message body in alerts to this address. Individual alerts always include reported exit codes. */
  includeFailureMessage?: boolean;
};

export type EmailAlertConfig = EmailAlert | EmailAlert[];

export type NotificationConfig = {
  summaryAfter?: number;
  webhook?: WebhookConfig;
  email?: EmailAlertConfig;
  timeZone?: string;
  gracePeriod?: number;
  skipNotificationIds?: string[];
  skipErrorChangeNotification?: boolean;
};

export const NOTIFICATION_TEMPLATES = [
  'slack',
  'discord',
  'telegram',
  'ntfy',
  'text',
  'teams',
  'googlechat',
  'matrix',
  'pushover',
  'gotify',
  'zulip',
  'resend',
  'mattermost',
  'rocketchat',
] as const;

export type NotificationTemplate = (typeof NOTIFICATION_TEMPLATES)[number];

/** A JSON object: every value that survives `JSON.parse` on an object payload. */
export type JsonObject = { [key: string]: JsonValue };

/** Any value representable as JSON: the contract for user-authored webhook payloads. */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

export type Webhook = {
  url: string;
  /** Use a pre-built template (see NOTIFICATION_TEMPLATES) */
  template?: NotificationTemplate;
  /** Extra string settings a template needs (e.g. resend from/to, pushover token/user) */
  options?: Record<string, string>;
  /** HTTP method (default: from the template, POST for custom payloads) */
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH';
  headers?: { [key: string]: string | number };
  /** Payload type without a template (default: 'json') */
  payloadType?: 'param' | 'json' | 'x-www-form-urlencoded';
  /** Payload with $MSG placeholder, used without a template. 'param' and 'x-www-form-urlencoded' need an object. */
  payload?: JsonValue;
  /** Request timeout in ms (default: 5000) */
  timeout?: number;
  /** IDs of the monitors whose alerts this webhook gets. Absent means every monitor; an empty list, none. */
  monitors?: string[];
  /** Include a heartbeat job's `/fail` message body in alerts to this webhook. Individual alerts always include reported exit codes. */
  includeFailureMessage?: boolean;
};

export type WebhookConfig = Webhook | Webhook[];

export type RuntimeConfig = {
  hubLocation?: WorkerConfig['hubLocation'];
  monitors: Monitor[];
  statusPage?: PageConfig;
  notification?: NotificationConfig;
};

export type HeartbeatRun = {
  /** Unix timestamp (seconds) */
  at: number;
  outcome: 'ok' | 'late' | 'fail' | 'miss';
  startedAt?: number;
  /** Seconds the run arrived past its deadline (due time plus grace). Only on `'late'` runs. */
  lateSec?: number;
};

/** Cap on the per-monitor run history kept in the heartbeat signal. */
export const HEARTBEAT_RUN_HISTORY = 90;

export type HeartbeatSignal = {
  // The due time cannot be recovered from the miss deadline after grace changes.
  lastMissDue?: number;
  lastSuccess?: number;
  lastFail?: number;
  lastStart?: number;
  message?: string;
  /** Nonzero exit code from an exit-code ping, cleared on success or `/fail`. */
  exitCode?: number;
  /** Recent run outcomes, oldest first, capped at HEARTBEAT_RUN_HISTORY. */
  runs?: HeartbeatRun[];
};

export type HeartbeatStatus = 'up' | 'late' | 'pending' | 'running' | 'down';

export type HeartbeatState = HeartbeatSignal & {
  status: HeartbeatStatus;
  deadline?: number;
  /** Deadline timestamps the cron detected as missed, oldest first, capped at HEARTBEAT_RUN_HISTORY. */
  misses?: number[];
};

/** A stretch of downtime. Each error change inside it starts a new segment. */
export type Incident = {
  acked_at?: number;
  acked_by?: string;
  /** Unix timestamps (seconds). One per error segment. */
  start: number[];
  /** Unix timestamp (seconds). Undefined while the incident is open. */
  end?: number;
  error: string[];
};

export type LatencySample = {
  loc: string;
  ping: number;
  /** Unix timestamp (seconds) */
  time: number;
};

/** One monitor as the hub knows it. Down means an open incident. */
export type MonitorView = {
  status: HeartbeatStatus | 'degraded';
  warning?: string;
  /** Unix timestamp (seconds) of the first check result. */
  startedAt?: number;
  /** Oldest first, kept 90 days after they end. */
  incidents: Incident[];
  latest?: LatencySample;
  heartbeat?: HeartbeatState;
};

export type StatusView = {
  /** Unix timestamp (seconds) of the last check run; 0 before the first. */
  lastUpdate: number;
  monitors: Record<string, MonitorView>;
};

/** What the status page reads from the hub in one call. */
export type HubView = StatusView & { maintenances: Maintenance[]; announcements: Announcement[] };

export interface SSLCertificateInfo {
  /** Unix timestamp (seconds) */
  expiryDate: number;
  daysUntilExpiry: number;
  issuer?: string;
  subject?: string;
}

export interface CheckSuccess {
  ok: true;
  latency: number;
  ssl?: SSLCertificateInfo;
  warning?: { text: string; expiryDate: number };
}

export interface CheckFailure {
  ok: false;
  error: string;
  latency?: number;
}

export type CheckResult = CheckSuccess | CheckFailure;

export interface CheckResultWithLocation {
  location: string;
  result: CheckResult;
  unreachable?: true;
}

/** What one check run can still spend. Every monitor in the run shares one. */
export interface RunBudget {
  /** Unix timestamp (ms) by which every check has ended. */
  deadline: number;
  /** Subrequests left for extra attempts: a fallback or a confirmation. Spent as each starts. */
  subrequests: number;
}

export interface VpcBinding {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  connect(address: string | { hostname: string; port: number }): Promise<{
    opened: Promise<unknown>;
    close(): Promise<void>;
  }>;
}

export interface CheckContext {
  /**
   * Worker bindings a checker may need. Kept structural and narrow so shared
   * does not depend on the worker's Env type.
   */
  env: { FLAREWATCH_PROXY_TOKEN?: string; VPC?: VpcBinding };
  budget: RunBudget;
  /** Optional index into a monitor's planned check places (check-now only). */
  via?: number;
}

export interface MonitorChecker {
  check(target: MonitorTarget): Promise<CheckResult>;
}
