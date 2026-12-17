import {
  type CheckContext,
  type CheckResultWithLocation,
  type Monitor,
  type MonitorTarget,
  type PullMethod,
  type RunBudget,
  DEFAULT_HTTP_TIMEOUT,
  TimeoutError,
  createLogger,
  failure,
  unreachable,
  withTimeout,
  confirmPlaces,
  networkMonitorIssue,
} from '@flarewatch/shared';
import { defaultCheckDeps, type CheckDeps } from './deps';
import { PREPAID_REQUESTS } from './globalping';
import { checkExternalProxy } from './proxy';
import { checkDns } from './dns';
import {
  CONFIRMATION_NOTES,
  withConfirmationNote,
  type ConfirmationNote,
} from './confirmation-note';
import { checkDomain, MAX_RDAP_REDIRECTS } from './domain';
import { MAX_HTTP_REDIRECTS } from './http';
import { checkVpc } from './vpc';
import { ROW_BYTES } from '../hub/sql';

const log = createLogger('Check');

/** Workers Free plan: subrequests per invocation. Each check, Globalping call and hub RPC is one. */
const SUBREQUEST_LIMIT = 50;
/** The edge-location lookup, the hub's record call and its alert confirmation. */
const RESERVED_SUBREQUESTS = 3;
/** Checks end this long after the run starts; the rest of the minute goes to the hub and alerts. */
const CHECK_WINDOW_MS = 55_000;
/** An extra attempt needs at least this much of the window left to be worth starting. */
const MIN_ATTEMPT_MS = 1_000;

const ALL_METHODS: readonly PullMethod[] = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'TCP_PING',
];

type Adapter = 'direct' | 'globalping' | 'proxy' | 'vpc';

interface Capabilities {
  label: string;
  /** The fewest subrequests one attempt costs. */
  subrequests: number;
  methods: readonly PullMethod[];
  body: boolean;
  sslCheck: boolean;
  icmp: boolean;
  responseHeaders: boolean;
  responseJson: boolean;
}

const CAPABILITIES: Record<Adapter, Capabilities> = {
  // A Worker's fetch never exposes the peer certificate, and connect() speaks only TCP.
  direct: {
    label: 'a direct check',
    subrequests: 1,
    methods: [...ALL_METHODS, 'DNS', 'DOMAIN'],
    body: true,
    sslCheck: false,
    icmp: false,
    responseHeaders: true,
    responseJson: true,
  },
  // Further polls spend the run's spare subrequests as they go.
  globalping: {
    label: 'Globalping',
    subrequests: PREPAID_REQUESTS,
    methods: ['GET', 'HEAD', 'OPTIONS', 'TCP_PING'],
    body: false,
    sslCheck: true,
    icmp: true,
    // A measurement reports the body but not the headers.
    responseHeaders: false,
    responseJson: true,
  },
  // A proxy older than 2.0.0 drops header and JSON fields and sends no contract 2.
  proxy: {
    label: 'an external proxy',
    subrequests: 1,
    methods: ALL_METHODS,
    body: true,
    sslCheck: true,
    icmp: false,
    responseHeaders: true,
    responseJson: true,
  },
  // Like a direct check, but through the tunnel: the binding's fetch exposes no certificate,
  // and its connect speaks TCP only.
  vpc: {
    label: 'the VPC binding',
    subrequests: 1,
    methods: ALL_METHODS,
    body: true,
    sslCheck: false,
    icmp: false,
    responseHeaders: true,
    responseJson: true,
  },
};

type Attempt =
  | { adapter: 'direct'; via?: 'checkProxyFallback' }
  | { adapter: 'vpc'; via: 'checkProxy' | 'confirmVia' }
  | { adapter: 'globalping' | 'proxy'; url: string; via: 'checkProxy' | 'confirmVia' };

function locate(url: string, via: 'checkProxy' | 'confirmVia'): Attempt {
  if (url === 'vpc') return { adapter: 'vpc', via };
  return { adapter: url.startsWith('globalping://') ? 'globalping' : 'proxy', url, via };
}

/**
 * Where to check, in order. The fallback runs only when the primary failed. The confirmers run
 * together, only after every attempt before them failed.
 */
function plan(target: MonitorTarget) {
  const chain: [Attempt, ...Attempt[]] = [
    target.checkProxy ? locate(target.checkProxy, 'checkProxy') : { adapter: 'direct' },
  ];
  if (target.checkProxy && target.checkProxyFallback) {
    chain.push({ adapter: 'direct', via: 'checkProxyFallback' });
  }
  const confirmers = confirmPlaces(target.confirmVia).map((place) => locate(place, 'confirmVia'));
  return { chain, confirmers };
}

/** A TCP_PING only connects, wherever it runs: no status, body, headers or certificate to check. */
const HTTP_ONLY = [
  'expectedCodes',
  'responseKeyword',
  'responseForbiddenKeyword',
  'responseJsonPath',
  'responseHeaderEquals',
  'sslCheckEnabled',
] as const;

function methodRefusal(target: MonitorTarget): string | undefined {
  if (target.method !== 'TCP_PING') return undefined;
  const field = HTTP_ONLY.find((name) => target[name] !== undefined && target[name] !== false);
  return field && `${field} is not supported by TCP_PING`;
}

function refusal(target: MonitorTarget, attempt: Attempt): string | undefined {
  const can = CAPABILITIES[attempt.adapter];
  const demands: [string, boolean, boolean][] = [
    [`method ${target.method}`, true, can.methods.includes(target.method)],
    ['body', target.body !== undefined, can.body],
    ['sslCheckEnabled', target.sslCheckEnabled === true, can.sslCheck],
    ["pingProtocol 'icmp'", target.pingProtocol === 'icmp', can.icmp],
    ['responseHeaderEquals', target.responseHeaderEquals !== undefined, can.responseHeaders],
    ['responseJsonPath', target.responseJsonPath !== undefined, can.responseJson],
  ];
  const unmet = demands.find(([, asked, supported]) => asked && !supported);
  if (!unmet) return undefined;
  return `${attempt.via ? `${attempt.via}: ` : ''}${unmet[0]} is not supported by ${can.label}`;
}

export function probeHeadroom(target: MonitorTarget) {
  const { chain, confirmers } = plan(target);
  const extra = (attempt: Attempt): number => {
    switch (attempt.adapter) {
      case 'globalping':
        return Infinity;
      case 'proxy':
        return 0;
      case 'direct':
      case 'vpc':
        switch (target.method) {
          case 'TCP_PING':
          case 'DNS':
            return 0;
          case 'DOMAIN':
            return MAX_RDAP_REDIRECTS;
          default:
            return MAX_HTTP_REDIRECTS;
        }
    }
  };
  return {
    requests:
      extra(chain[0]) +
      [...chain.slice(1), ...confirmers].reduce(
        (sum, attempt) => sum + CAPABILITIES[attempt.adapter].subrequests + extra(attempt),
        0,
      ),
    connections: Math.max(1, confirmers.length),
  };
}

/** What this monitor asks of a place that cannot honour it. Empty when every attempt can run. */
export function planIssues(target: MonitorTarget): string[] {
  const { chain, confirmers } = plan(target);
  return [
    networkMonitorIssue(target) ?? undefined,
    methodRefusal(target),
    ...[...chain, ...confirmers].map((attempt) => refusal(target, attempt)),
  ].filter((issue) => issue !== undefined);
}

export function checkInterval(monitor: MonitorTarget): number {
  return monitor.checkEveryMinutes ?? (monitor.method === 'DOMAIN' ? 1440 : 1);
}

function primaryCost(monitor: Monitor): number {
  if (monitor.method === 'HEARTBEAT') return 0;
  return monitor.method === 'DOMAIN' ? 2 : CAPABILITIES[plan(monitor).chain[0].adapter].subrequests;
}

/** Subrequests a run has for its checks once the hub and each webhook have theirs. */
function checkRoom(webhooks: number): number {
  return SUBREQUEST_LIMIT - RESERVED_SUBREQUESTS - webhooks;
}

/**
 * Cap pre-check alert reservations so secret channels cannot starve scheduled checks to zero.
 */
export function plannedAlertChannels(
  due: readonly Monitor[],
  channels: number,
  spentSubrequests = 0,
): number {
  const available = Math.max(0, checkRoom(0) - spentSubrequests);
  const dueCost = due.reduce((sum, monitor) => sum + primaryCost(monitor), 0);
  const minCheckFloor = Math.min(dueCost, Math.floor(available / 2));
  return Math.min(channels, Math.max(0, available - minCheckFloor));
}

/**
 * The due checks a run can afford. The list starts at a point that moves each minute,
 * so a run that is short of requests skips different checks each time.
 */
export function affordableChecks<T extends Monitor>(
  due: readonly T[],
  webhooks: number,
  spentSubrequests: number,
  minute: number,
): T[] {
  let left = checkRoom(webhooks) - spentSubrequests;
  const checks: T[] = [];
  for (let i = 0; i < due.length; i++) {
    const monitor = due[(minute + i) % due.length]!;
    const cost = primaryCost(monitor);
    if (cost > left) continue;
    left -= cost;
    checks.push(monitor);
  }
  return checks;
}

export function capacityIssue(monitors: readonly Monitor[], webhooks: number): string | undefined {
  const cost = monitors
    .filter((monitor) => monitor.method !== 'HEARTBEAT' && checkInterval(monitor) === 1)
    .reduce((sum, monitor) => sum + primaryCost(monitor), 0);
  const room = checkRoom(webhooks);
  return cost > room
    ? `the checks due every minute need ${cost} subrequests, but a run has ${room} for checks`
    : undefined;
}

/** A sample's bytes besides its JSON id: a 5-digit latency and a 64-character location, each character escaped to 6 bytes. */
const SAMPLE_BYTES = 400;
/** Each run's key in the hour: a quoted 10-digit time and its braces. */
const RUN_BYTES = 16;
const encoder = new TextEncoder();

export function latencyRowIssue(monitors: readonly Monitor[]): string | undefined {
  let bytes = 60 * RUN_BYTES;
  for (const monitor of monitors) {
    if (monitor.method === 'HEARTBEAT') continue;
    // The first run can record in the same hour as the scheduled ones.
    const samples = Math.ceil(60 / checkInterval(monitor)) + 1;
    bytes += samples * (encoder.encode(JSON.stringify(monitor.id)).byteLength + SAMPLE_BYTES);
  }
  return bytes > ROW_BYTES
    ? `an hour of latency samples can take ${bytes} bytes, but the hub's row holds ${ROW_BYTES}: shorten the monitor ids`
    : undefined;
}

function sumPrimaries(monitors: readonly Monitor[]): number {
  return monitors.reduce((sum, monitor) => sum + primaryCost(monitor), 0);
}

/**
 * The budget for one check run starting now: its deadline and the subrequests left for extras.
 * Up to `channels` requests are held back for alerts (capped by `plannedAlertChannels`).
 */
export function runBudget(
  monitors: readonly Monitor[],
  channels: number,
  now = Date.now(),
  windowMs = CHECK_WINDOW_MS,
): RunBudget {
  return {
    deadline: now + windowMs,
    subrequests: Math.max(0, checkRoom(channels) - sumPrimaries(monitors)),
  };
}

function afford(budget: RunBudget, attempt: Attempt): boolean {
  const cost = CAPABILITIES[attempt.adapter].subrequests;
  if (budget.deadline - Date.now() < MIN_ATTEMPT_MS || budget.subrequests < cost) return false;
  budget.subrequests -= cost;
  return true;
}

async function run(
  target: MonitorTarget,
  attempt: Attempt,
  ctx: CheckContext,
  deps: CheckDeps,
): Promise<CheckResultWithLocation> {
  if (attempt.adapter === 'globalping') {
    return deps.globalPing.check(target, attempt.url, ctx.budget);
  }
  if (attempt.adapter === 'proxy') {
    return checkExternalProxy(target, attempt.url, ctx.env, deps.fetcher);
  }
  if (attempt.adapter === 'vpc') {
    return checkVpc(target, ctx.env.VPC, deps.getEdgeLocation, ctx.budget);
  }
  const [location, result] = await Promise.all([
    deps.getEdgeLocation(),
    target.method === 'DNS'
      ? checkDns(target, deps.fetcher)
      : target.method === 'DOMAIN'
        ? checkDomain(target, ctx.budget, deps.fetcher)
        : target.method === 'TCP_PING'
          ? deps.tcp.check(target)
          : deps.http.check(target, ctx.budget),
  ]);
  return { location, result };
}

/** One attempt, its timeout cut to what is left of the run, and stopped at the deadline. */
async function attempt(
  target: MonitorTarget,
  next: Attempt,
  ctx: CheckContext,
  deps: CheckDeps,
): Promise<CheckResultWithLocation> {
  const remaining = Math.max(0, ctx.budget.deadline - Date.now());
  const timeout = Math.min(target.timeout ?? DEFAULT_HTTP_TIMEOUT, remaining);
  try {
    return await withTimeout(run({ ...target, timeout }, next, ctx, deps), remaining);
  } catch (error) {
    if (!(error instanceof TimeoutError)) throw error;
    return unreachable(
      failure('Check stopped at the end of the check run', remaining),
      await deps.getEdgeLocation(),
    );
  }
}

/** The unreachable flag serves the vote and stays out of what the hub records. */
function recorded({ location, result }: CheckResultWithLocation): CheckResultWithLocation {
  return { location, result };
}

export function places(target: MonitorTarget): Attempt[] {
  const { chain, confirmers } = plan(target);
  return [...chain, ...confirmers];
}

/**
 * Checks a monitor where its config says, then falls back or confirms elsewhere when that fails
 * and the run can afford it. When `ctx.via` is set, runs only that configured place.
 * Never throws, and never runs past `ctx.budget.deadline`.
 */
export async function checkMonitor(
  target: MonitorTarget,
  ctx: CheckContext,
  deps: CheckDeps = defaultCheckDeps,
): Promise<CheckResultWithLocation> {
  try {
    const [issue] = planIssues(target);
    if (issue) return { location: await deps.getEdgeLocation(), result: failure(issue) };

    if (ctx.via !== undefined) {
      const chosen = places(target)[ctx.via];
      if (!chosen)
        return { location: await deps.getEdgeLocation(), result: failure('Invalid via index') };
      return recorded(await attempt(target, chosen, ctx, deps));
    }

    const {
      chain: [first, ...fallbacks],
      confirmers,
    } = plan(target);
    let checked = await attempt(target, first, ctx, deps);
    for (const next of fallbacks) {
      if (checked.result.ok) break;
      if (!afford(ctx.budget, next)) {
        log.info('No budget left for another attempt', { monitor: target.id });
        break;
      }
      checked = await attempt(target, next, ctx, deps);
    }
    if (checked.result.ok || confirmers.length === 0) return recorded(checked);

    const quorum = target.confirmQuorum ?? 1;
    // Cheapest first, so a tight budget reaches the quorum with proxies before it buys Globalping.
    const cost = (next: Attempt) => CAPABILITIES[next.adapter].subrequests;
    let started = [...confirmers]
      .sort((a, b) => cost(a) - cost(b))
      .filter((next) => afford(ctx.budget, next));
    if (started.length < quorum) {
      for (const next of started) ctx.budget.subrequests += CAPABILITIES[next.adapter].subrequests;
      started = [];
    }
    const results = await Promise.all(started.map((next) => attempt(target, next, ctx, deps)));
    const answered = results.filter((result) => !result.unreachable);
    const down = answered.filter((result) => !result.result.ok);
    let note: ConfirmationNote;
    if (answered.length < quorum) {
      note = CONFIRMATION_NOTES.unconfirmed;
    } else if (1 + down.length > (1 + answered.length) / 2) {
      note = CONFIRMATION_NOTES.confirmed;
    } else {
      return recorded(answered.find((result) => result.result.ok) ?? checked);
    }
    const error = withConfirmationNote(checked.result.error, note);
    return { location: checked.location, result: { ...checked.result, error } };
  } catch (error) {
    log.error('Check failed', { monitor: target.id, error: String(error) });
    return {
      location: await deps.getEdgeLocation(),
      result: failure(`Check failed: ${String(error)}`),
    };
  }
}
