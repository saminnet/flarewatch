import type { RequestServerOptions, RequestServerResult } from '@tanstack/react-start';
import { jsonError } from '@/lib/admin-http';
import { verifyBasicAuthHeader } from '@/lib/auth-secret';
import { resolveRuntimeEnv } from '@/lib/runtime-env';
import { isSignInConfigured, overSignInLimit, resolveViewer } from '@/lib/operator.server';
import { getConfig, isPrivateOnly } from '@/lib/config';
import { cspNonce } from './csp-nonce';

/** On a private-only page, what a visitor may still reach. Data server fns check for themselves. */
function isOpenToVisitors(pathname: string): boolean {
  return (
    pathname.startsWith('/subscribe/') ||
    pathname === '/subscribe' ||
    pathname === '/login' ||
    pathname.startsWith('/auth/') ||
    pathname.startsWith('/_serverfn/') ||
    pathname === '/authorize' ||
    pathname.startsWith('/oauth/') ||
    pathname.startsWith('/.well-known/')
  );
}

function isWriteMethod(method: string): boolean {
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
}

function hasInvalidOrigin(request: Request): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) return false;
  return origin !== new URL(request.url).origin;
}

function contentSecurityPolicy(nonce: string, framable: boolean, turnstile: boolean): string {
  // Vite's dev server injects inline scripts for HMR and React refresh.
  const devScripts = import.meta.env.DEV ? " 'unsafe-inline' 'unsafe-eval'" : '';
  const challenge = turnstile ? ' https://challenges.cloudflare.com' : '';
  return [
    "default-src 'self'",
    `script-src 'self'${challenge} 'nonce-${nonce}'${devScripts}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    `connect-src 'self'${challenge}`,
    ...(turnstile ? ['frame-src https://challenges.cloudflare.com'] : []),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    ...(framable ? [] : ["frame-ancestors 'none'"]),
  ].join('; ');
}

type MiddlewareResult = Response | RequestServerResult<any, any, any>;

export async function authMiddlewareServer(
  opts: RequestServerOptions<any, any>,
): Promise<MiddlewareResult> {
  // Ping endpoints carry their own HMAC token, verified by the monitoring
  // worker over the service binding. Basic Auth would break curl and systemd
  // reporters, so they are exempt here.
  if (opts.pathname.toLowerCase().startsWith('/ping/')) {
    return opts.next();
  }

  const result = await authorize(opts);
  const response = result instanceof Response ? result : result.response;
  const pathname = opts.pathname.toLowerCase();
  const env = await resolveRuntimeEnv();
  // Only the embed belongs in another site's frame; a framed sign-in or admin page invites clickjacking.
  if (response.headers.get('Content-Type') !== 'image/svg+xml') {
    response.headers.set(
      'Content-Security-Policy',
      contentSecurityPolicy(
        cspNonce(opts.request),
        pathname.startsWith('/embed/'),
        Boolean(env.TURNSTILE_SECRET),
      ),
    );
  }
  // What a signed-in person or an admin script sees must never be stored by a shared cache.
  if (pathname.startsWith('/api/admin') || (await resolveViewer(env, opts.request)) !== 'visitor') {
    response.headers.set('Cache-Control', 'private, no-store');
  }
  return result;
}

async function authorize(opts: RequestServerOptions<any, any>): Promise<MiddlewareResult> {
  const { request, next } = opts;
  // The router matches routes in any letter case and with a trailing slash, so every gate here must too.
  const pathname = opts.pathname.toLowerCase().replace(/\/+$/, '');
  if (pathname === '/mcp') return next();
  const env = await resolveRuntimeEnv();

  if (pathname.startsWith('/api/admin')) {
    if (!isSignInConfigured(env)) {
      if (import.meta.env.DEV) {
        return next();
      }
      return new Response('Admin access not configured', { status: 403 });
    }

    // CSRF hardening for cookie-based sessions on admin APIs.
    if (
      pathname.startsWith('/api/admin/') &&
      isWriteMethod(request.method) &&
      hasInvalidOrigin(request)
    ) {
      return jsonError('Invalid origin', 403);
    }

    if (pathname === '/api/admin/session') {
      return next();
    }

    // A check-now call is an outbound check, maybe a paid Globalping one, so it
    // counts for every caller, signed in or not. Once: the Basic branch skips it.
    const countsEveryCall = pathname === '/api/admin/check';
    if (countsEveryCall && (await overSignInLimit(env, request))) {
      return jsonError('Too many attempts', 429);
    }

    if ((await resolveViewer(env, request)) === 'operator') {
      return next();
    }

    // Scripts authenticate with the Basic header. Checked only here: PBKDF2
    // verification is too costly to run on every page request.
    const adminCreds = env.FLAREWATCH_ADMIN_BASIC_AUTH;
    const authorization = request.headers.get('Authorization');
    if (adminCreds && authorization) {
      if (!countsEveryCall && (await overSignInLimit(env, request))) {
        return jsonError('Too many attempts', 429);
      }
      if (await verifyBasicAuthHeader(adminCreds, authorization)) return next();
    }

    return jsonError('Not authenticated', 401);
  }

  if (
    !isOpenToVisitors(pathname) &&
    isPrivateOnly(getConfig()) &&
    (await resolveViewer(env, request)) === 'visitor'
  ) {
    return pathname.startsWith('/api/')
      ? jsonError('Not found', 404)
      : // Not Response.redirect: its headers are immutable, and the caller adds some.
        new Response(null, {
          status: 302,
          headers: { Location: new URL('/login', request.url).href },
        });
  }

  return next();
}
