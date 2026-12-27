import { getRequest } from '@tanstack/react-start/server';
import { isJsonObject, isNonEmptyString, type AccessConfig } from '@flarewatch/shared';
import { accessConfig } from '@flarewatch/config/access';
import { principalFor, type Identity, type Principal } from './auth/access';
import { AUTH } from './constants';
import { resolveRuntimeEnv } from './runtime-env';

export type Viewer = 'operator' | 'member' | 'visitor';

type SessionData = {
  createdAt: number;
  ip: string | null;
  identity: Identity;
};

/** A browser holds its session ID in a cookie, an MCP app in its Authorization header. */
export type SessionKind = 'browser' | 'mcp';

const SESSIONS = {
  browser: { prefix: AUTH.SESSION_KEY_PREFIX, ttlSeconds: AUTH.SESSION_TTL_SECONDS },
  mcp: { prefix: AUTH.MCP_SESSION_KEY_PREFIX, ttlSeconds: AUTH.MCP_SESSION_TTL_SECONDS },
} as const satisfies Record<SessionKind, { prefix: string; ttlSeconds: number }>;

const sessions = new WeakMap<Request, Promise<SessionData | null>>();

export function isSignInConfigured(
  env: Cloudflare.Env,
  access: AccessConfig = accessConfig,
): boolean {
  return Boolean(env.FLAREWATCH_ADMIN_BASIC_AUTH) || (access.providers?.length ?? 0) > 0;
}

export function sessionTtlSeconds(kind: SessionKind): number {
  return SESSIONS[kind].ttlSeconds;
}

function sessionKey(kind: SessionKind, sessionId: string): string {
  return `${SESSIONS[kind].prefix}${sessionId}`;
}

export function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('Cookie') ?? '').split(';')) {
    const [rawKey, ...rawValueParts] = part.split('=');
    if (rawKey?.trim() === name && rawValueParts.length > 0) return rawValueParts.join('=').trim();
  }
  return null;
}

export function sessionIdFrom(request: Request): string | null {
  const value = readCookie(request, AUTH.COOKIE_NAME);
  if (value === null) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The password sign-in, tied to the admin secret it was checked against. */
export async function passwordIdentity(
  adminSecret: string,
): Promise<Extract<Identity, { kind: 'password' }>> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(adminSecret));
  return { kind: 'password', secret: btoa(String.fromCharCode(...new Uint8Array(digest))) };
}

export function isIdentity(value: unknown): value is Identity {
  if (!isJsonObject(value)) return false;
  if (value.kind === 'password') return typeof value.secret === 'string';
  return (
    value.kind === 'provider' &&
    isNonEmptyString(value.provider) &&
    typeof value.name === 'string' &&
    (value.email === undefined || typeof value.email === 'string') &&
    typeof value.emailVerified === 'boolean' &&
    Array.isArray(value.groups) &&
    value.groups.every((group) => typeof group === 'string') &&
    (value.githubLogin === undefined || typeof value.githubLogin === 'string')
  );
}

function isSessionData(value: unknown): value is SessionData {
  if (!isJsonObject(value)) return false;
  return (
    typeof value.createdAt === 'number' &&
    (value.ip === null || typeof value.ip === 'string') &&
    isIdentity(value.identity)
  );
}

export async function readSession(
  env: Cloudflare.Env,
  kind: SessionKind,
  sessionId: string | null,
): Promise<SessionData | null> {
  const kv = env.FLAREWATCH_STATE;
  if (!kv || !sessionId) return null;
  try {
    const raw = await kv.get(sessionKey(kind, sessionId));
    const session: unknown = raw ? JSON.parse(raw) : null;
    if (!isSessionData(session)) return null;
    const { identity } = session;
    if (identity.kind !== 'password') return session;
    const adminSecret = env.FLAREWATCH_ADMIN_BASIC_AUTH;
    const current = adminSecret ? await passwordIdentity(adminSecret) : null;
    return current?.secret === identity.secret ? session : null;
  } catch {
    return null;
  }
}

/** Memoized per request, so the middleware and every server fn in one SSR pass share one KV read. */
function resolveSession(env: Cloudflare.Env, request: Request): Promise<SessionData | null> {
  let session = sessions.get(request);
  if (!session) {
    session = readSession(env, 'browser', sessionIdFrom(request));
    sessions.set(request, session);
  }
  return session;
}

export async function resolveIdentity(
  env: Cloudflare.Env,
  request: Request,
): Promise<Identity | null> {
  return (await resolveSession(env, request))?.identity ?? null;
}

/**
 * Who sent this request, from the session cookie alone. The role comes from
 * the current access config, not from the session, so removing someone from
 * the config locks them out on their next request. Dev without sign-in
 * configured treats everyone as the operator.
 */
export async function resolvePrincipal(
  env: Cloudflare.Env,
  request: Request,
  access: AccessConfig = accessConfig,
): Promise<Principal | null> {
  if (!isSignInConfigured(env, access)) return import.meta.env.DEV ? { role: 'operator' } : null;
  const identity = await resolveIdentity(env, request);
  return identity && principalFor(access, identity);
}

export async function resolveViewer(env: Cloudflare.Env, request: Request): Promise<Viewer> {
  return (await resolvePrincipal(env, request))?.role ?? 'visitor';
}

export async function getPrincipal(): Promise<Principal | null> {
  return resolvePrincipal(await resolveRuntimeEnv(), getRequest());
}

export async function getViewer(): Promise<Viewer> {
  return (await getPrincipal())?.role ?? 'visitor';
}

export async function requireOperator(): Promise<void> {
  if ((await getViewer()) !== 'operator') throw new Error('Not authenticated');
}

export async function requireMember(): Promise<Extract<Principal, { role: 'member' }>> {
  const principal = await getPrincipal();
  if (principal?.role !== 'member') throw new Error('Not authenticated');
  return principal;
}

export async function signedInAs(
  env: Cloudflare.Env,
  request: Request,
): Promise<{ name: string | null; since: number } | null> {
  const session = await resolveSession(env, request);
  if (!session) return null;
  const { identity, createdAt } = session;
  return { name: identity.kind === 'provider' ? identity.name : null, since: createdAt };
}

export async function operatorName(request: Request): Promise<string> {
  return (await signedInAs(await resolveRuntimeEnv(), request))?.name || 'operator';
}

export function clearedSessionCookie(request: Request): string {
  const url = new URL(request.url);
  const secure = url.protocol === 'https:';
  const parts = [`${AUTH.COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/** SameSite=Strict: no other site can send a request that carries it. */
export function sessionCookie(request: Request, sessionId: string): string {
  const url = new URL(request.url);
  const secure = url.protocol === 'https:';
  const parts = [
    `${AUTH.COOKIE_NAME}=${encodeURIComponent(sessionId)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${AUTH.SESSION_TTL_SECONDS}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/** Set by Cloudflare's edge on every request from the internet; the client cannot choose it. */
export function clientIp(request: Request): string | null {
  return request.headers.get('CF-Connecting-IP');
}

/**
 * Password attempts per IP, on the LOGIN_RATE_LIMIT binding: failed attempts
 * write nothing. Throws without the binding, so guessing is never unlimited.
 */
export async function overSignInLimit(env: Cloudflare.Env, request: Request): Promise<boolean> {
  const limiter = env.LOGIN_RATE_LIMIT;
  if (!limiter) throw new Error('LOGIN_RATE_LIMIT binding not found');
  // Without an IP, every such request shares one bucket instead of skipping the limit.
  const key = clientIp(request) ?? 'unknown';
  return !(await limiter.limit({ key })).success;
}

export async function startSession(
  kv: KVNamespace,
  ip: string | null,
  identity: Identity,
  kind: SessionKind = 'browser',
): Promise<string> {
  const sessionId = crypto.randomUUID();
  const session: SessionData = { createdAt: Date.now(), ip, identity };
  await kv.put(sessionKey(kind, sessionId), JSON.stringify(session), {
    expirationTtl: sessionTtlSeconds(kind),
  });
  return sessionId;
}

/** Deletes only a live session: a made-up ID must not spend the daily KV delete quota. */
export async function endSession(
  env: Cloudflare.Env,
  kind: SessionKind,
  sessionId: string | null,
): Promise<void> {
  if (sessionId && (await readSession(env, kind, sessionId))) {
    await env.FLAREWATCH_STATE?.delete(sessionKey(kind, sessionId));
  }
}
