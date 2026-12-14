import type {
  CheckFailure,
  CheckResultWithLocation,
  CheckSuccess,
  JsonObject,
  MonitorTarget,
  SSLCertificateInfo,
} from './types';

export const DEFAULT_HTTP_TIMEOUT = 10000;
export const DEFAULT_SSL_EXPIRY_THRESHOLD_DAYS = 30;
/** The zone a cron schedule runs in when it names none. */
export const DEFAULT_TIMEZONE = 'UTC';

/**
 * Narrow a `JSON.parse` result to an object so its properties can be read directly. Only sound for
 * values that really came from JSON; runtime bindings and class instances are not JSON objects.
 */
export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** RFC 9110 token characters. */
export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/**
 * HeadersInit is string-valued, so configured numeric header values are converted.
 * Names are checked here because newer workerd builds accept an empty name.
 */
export function toHeaders(headers?: { [key: string]: string | number }): Headers {
  const entries = Object.entries(headers ?? {});
  const bad = entries.find(([name]) => !HEADER_NAME.test(name));
  if (bad) throw new TypeError(`Invalid header name: "${bad[0]}"`);
  return new Headers(entries.map(([key, value]) => [key, String(value)]));
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

export type DatePattern =
  | 'MMMM yyyy'
  | 'MMM yyyy'
  | 'MMM d, yyyy'
  | 'HH:mm'
  | 'z'
  | 'MMM d, yyyy HH:mm z'
  | 'MMM d, HH:mm'
  | 'HH:mm z'
  | 'MMM d, HH:mm z'
  | 'iso';

/** Numeric zone parts only: build the text here so SSR never uses localized strings. */
export function formatDateTime(date: Date, pattern: DatePattern, timezone = 'UTC'): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((item) => item.type === type)?.value);
  const year = part('year');
  const month = part('month');
  const day = part('day');
  const hour = part('hour');
  const minute = part('minute');
  const second = part('second');
  const offset = Math.round(
    (Date.UTC(year, month - 1, day, hour, minute, second) -
      Math.floor(date.getTime() / 1000) * 1000) /
      60_000,
  );
  const pad = (value: number) => String(value).padStart(2, '0');
  const offsetHours = Math.floor(Math.abs(offset) / 60);
  const offsetMinutes = Math.abs(offset) % 60;
  const zone =
    offset === 0
      ? 'UTC'
      : `UTC${offset > 0 ? '+' : '-'}${offsetHours}${offsetMinutes ? ':' + pad(offsetMinutes) : ''}`;
  const isoZone =
    offset === 0 ? 'Z' : `${offset > 0 ? '+' : '-'}${pad(offsetHours)}:${pad(offsetMinutes)}`;
  const fullMonth = MONTHS[month - 1];
  const shortMonth = fullMonth?.slice(0, 3);
  const time = `${pad(hour)}:${pad(minute)}`;
  const short = `${shortMonth} ${day}, ${time}`;
  return {
    'MMMM yyyy': `${fullMonth} ${year}`,
    'MMM yyyy': `${shortMonth} ${year}`,
    'MMM d, yyyy': `${shortMonth} ${day}, ${year}`,
    'HH:mm': time,
    z: zone,
    'MMM d, yyyy HH:mm z': `${shortMonth} ${day}, ${year} ${time} ${zone}`,
    'MMM d, HH:mm': short,
    'HH:mm z': `${time} ${zone}`,
    'MMM d, HH:mm z': `${short} ${zone}`,
    iso: `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}T${time}:${pad(second)}${isoZone}`,
  }[pattern];
}

/** "Sep 16, 07:02 UTC": notifications default to UTC, pages can pass their zone. */
export function formatUtcShort(seconds: number, timezone?: string): string {
  return formatDateTime(new Date(seconds * 1000), 'MMM d, HH:mm z', timezone);
}

export function formatIsoTime(seconds: number, timezone?: string): string {
  return formatDateTime(new Date(seconds * 1000), 'iso', timezone);
}

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A check's error as the page shows it. The runtime's "internal error" carries a reference for its own logs. */
export function publicErrorMessage(message: string): string {
  return message.startsWith('internal error') ? 'Connection failed' : message;
}

export function isTimeoutError(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes('timeout') || lower.includes('timed out') || lower.includes('abort');
}

export interface FetchOptions extends Omit<RequestInit, 'signal' | 'body'> {
  timeout?: number;
  body?: BodyInit | null | undefined;
}

/** The HTTP seam every checker and notifier takes, so tests substitute a real function. */
export type Fetcher = (url: string, options?: FetchOptions) => Promise<Response>;

/** fetch() with a timeout (default 10s); throws the runtime's abort exception when the signal fires. */
export async function fetchWithTimeout(url: string, options: FetchOptions = {}): Promise<Response> {
  const { timeout = DEFAULT_HTTP_TIMEOUT, body, ...rest } = options;

  const requestInit: RequestInit = { ...rest, signal: AbortSignal.timeout(timeout) };

  // Only set body if explicitly provided (undefined !== omitted in fetch API)
  if (body !== undefined) {
    requestInit.body = body;
  }

  return fetch(url, requestInit);
}

export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`Operation timed out after ${ms}ms`);
    this.name = 'TimeoutError';
  }
}

export async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout>;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new TimeoutError(ms)), ms);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timeoutId!);
  }
}

/** A body is read this far and no further: a monitored site must not be able to exhaust the Worker's memory. */
export const MAX_BODY_BYTES = 1024 * 1024;

const JSON_PATH = /^\$(?:\.[^.[\]]+|\[\d+\])*$/;

/** The keys of a `$.a.b[0].c` path, or null when the path is not in that syntax. */
export function jsonPathKeys(path: string): (string | number)[] | null {
  if (!JSON_PATH.test(path)) return null;
  return [...path.matchAll(/\.([^.[\]]+)|\[(\d+)\]/g)].map(
    ([, key, index]) => key ?? Number(index),
  );
}

/** The value at these keys, or undefined when one is missing. Never reads inherited properties. */
function valueAt(document: unknown, keys: (string | number)[]): unknown {
  let value = document;
  for (const key of keys) {
    if (typeof key === 'number') {
      if (!Array.isArray(value)) return undefined;
      const items: unknown[] = value;
      value = items[key];
    } else {
      if (!isJsonObject(value) || !Object.hasOwn(value, key)) return undefined;
      value = value[key];
    }
  }
  return value;
}

/** A Request or a Response. */
type WithBody = Pick<Body, 'body'>;

/** Stops at maxBytes and cancels the rest, for a body whose size we do not control. */
export async function readTextUpTo(message: WithBody, maxBytes: number): Promise<string> {
  const reader = message.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  while (bytes < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value.subarray(0, maxBytes - bytes);
    bytes += chunk.byteLength;
    text += decoder.decode(chunk, { stream: true });
  }
  await reader.cancel().catch(() => {});
  return text + decoder.decode();
}

/** JSON from a sender whose body size we do not control. Throws past maxBytes. */
export async function readJsonUpTo(message: WithBody, maxBytes: number): Promise<unknown> {
  const text = await readTextUpTo(message, maxBytes + 1);
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new Error(`response is over ${maxBytes} bytes`);
  }
  return JSON.parse(text);
}

/** What a check saw: a Response, or a status and body that a remote probe reported. */
export interface HttpReply {
  status: number;
  headers?: Headers;
  /** A stream is read up to the body cap; a string is taken as it is. */
  body: WithBody['body'] | string;
}

/** The first way the reply fails the monitor's assertions, or null. Never quotes the response. */
export async function validateHttpResponse(
  monitor: MonitorTarget,
  reply: HttpReply,
): Promise<string | null> {
  const { expectedCodes, responseKeyword, responseForbiddenKeyword, responseJsonPath } = monitor;
  const { status } = reply;

  if (expectedCodes) {
    if (!expectedCodes.includes(status)) {
      return `Expected status ${expectedCodes.join('|')}, got ${status}`;
    }
  } else if (status < 200 || status > 299) {
    return `Expected 2xx status, got ${status}`;
  }

  for (const [name, expected] of Object.entries(monitor.responseHeaderEquals ?? {})) {
    const actual = reply.headers?.get(name);
    if (actual == null) return `Header "${name}" not found in response`;
    if (actual !== expected) return `Header "${name}" does not have the expected value`;
  }

  // Status and headers first: they avoid reading the body.
  if (!responseKeyword && !responseForbiddenKeyword && responseJsonPath === undefined) return null;
  const body =
    typeof reply.body === 'string'
      ? reply.body
      : await readTextUpTo({ body: reply.body }, MAX_BODY_BYTES);

  if (responseKeyword && !body.includes(responseKeyword)) {
    return `Required keyword "${responseKeyword}" not found in response`;
  }

  if (responseForbiddenKeyword && body.includes(responseForbiddenKeyword)) {
    return `Forbidden keyword "${responseForbiddenKeyword}" found in response`;
  }

  if (responseJsonPath !== undefined) {
    // A body that fills the cap may have been cut short, and a cut body is not the JSON sent.
    if (new TextEncoder().encode(body).byteLength >= MAX_BODY_BYTES) {
      return `Response is too large to check ${responseJsonPath}`;
    }
    const keys = jsonPathKeys(responseJsonPath);
    if (!keys) return `responseJsonPath ${responseJsonPath} is not a $.a.b[0] path`;
    let document: unknown;
    try {
      document = JSON.parse(body);
    } catch {
      return 'Response is not valid JSON';
    }
    const value = valueAt(document, keys);
    if (value === undefined) return `JSON path ${responseJsonPath} not found in response`;
    if (value !== monitor.responseJsonValue) {
      return `JSON value at ${responseJsonPath} is not ${JSON.stringify(monitor.responseJsonValue)}`;
    }
  }

  return null;
}

interface TcpTarget {
  hostname: string;
  port: number;
}

export function parseTcpTarget(target: string): TcpTarget {
  const url = new URL(`tcp://${target}`);
  if (!url.hostname) {
    throw new Error('Invalid TCP target hostname');
  }

  if (!url.port) {
    throw new Error('TCP target must include a port (hostname:port)');
  }

  const port = Number(url.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid TCP port: ${url.port}`);
  }

  return {
    hostname: url.hostname,
    port,
  };
}

export function success(latency: number, ssl?: SSLCertificateInfo): CheckSuccess {
  if (ssl) {
    return { ok: true, latency, ssl };
  }
  return { ok: true, latency };
}

export function failure(error: string, latency?: number): CheckFailure {
  if (latency !== undefined) {
    return { ok: false, error, latency };
  }
  return { ok: false, error };
}

/** The place could not check at all, so it does not vote in `confirmVia`. */
export function unreachable(result: CheckFailure, location = 'ERROR'): CheckResultWithLocation {
  return { location, unreachable: true, result };
}

type LogLevel = 'info' | 'warn' | 'error';

export function createLogger(component: string) {
  const log = (level: LogLevel, message: string, data?: JsonObject) => {
    // `data` spreads first so a caller can add fields but never overwrite the envelope.
    const entry = {
      ...data,
      level,
      message,
      timestamp: new Date().toISOString(),
      component,
    };
    const output = JSON.stringify(entry);

    switch (level) {
      case 'info':
        console.info(output);
        break;
      case 'warn':
        console.warn(output);
        break;
      case 'error':
        console.error(output);
        break;
    }
  };

  return {
    info: (message: string, data?: JsonObject) => log('info', message, data),
    warn: (message: string, data?: JsonObject) => log('warn', message, data),
    error: (message: string, data?: JsonObject) => log('error', message, data),
  };
}

/** Consumes the same work regardless of match, so timing cannot leak the strings. */
export function timingSafeEqual(a: string, b: string): boolean {
  const aBytes = new TextEncoder().encode(a);
  const bBytes = new TextEncoder().encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);

  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

/** https, or plain http on a loopback address, where nothing crosses the network. */
export function isSecureUrl(value: string): boolean {
  const url = URL.parse(value);
  if (url?.protocol === 'https:') return true;
  return url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}
