import { accessConfig } from '@flarewatch/config/access';
import { isJsonObject, readJsonUpTo, readTextUpTo, timingSafeEqual } from '@flarewatch/shared';
import {
  clientIp,
  endSession,
  isIdentity,
  isSignInConfigured,
  overSignInLimit,
  resolveIdentity,
  sessionTtlSeconds,
  startSession,
} from '@/lib/operator.server';
import { requireStateKv, resolveRuntimeEnv } from '@/lib/runtime-env';
import { principalFor, type Identity } from './access';
import { codeChallenge, randomToken } from './flow';
import {
  asksForMcp,
  decodeMcpRequest,
  encodeMcpRequest,
  isCodeChallenge,
  isCodeVerifier,
  isLoopbackRedirectUri,
  MCP_CLIENT_ID,
  parseMcpRequest,
} from './mcp-request';
import { isMcpSignInOn } from './mcp-token.server';
import { continuePage } from './sign-in.server';

const CODE_PREFIX = 'mcp_code:';
/** KV's minimum TTL is 60 seconds. */
const CODE_TTL_SECONDS = 60;
const MAX_BODY_BYTES = 16 * 1024;

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

type McpCodeGrant = {
  identity: Identity;
  redirectUri: string;
  challenge: string;
};

type RouteContext = { request: Request };

function jsonResponse(body: unknown, status = 200, extra?: Record<string, string>): Response {
  return Response.json(body, { status, headers: { ...NO_STORE, ...extra } });
}

function textResponse(body: string, status: number, extra?: Record<string, string>): Response {
  return new Response(body, { status, headers: { ...NO_STORE, ...extra } });
}

function redirectResponse(location: string): Response {
  return new Response(null, { status: 302, headers: { ...NO_STORE, Location: location } });
}

function redirectToLogin(url: URL, next: string): Response {
  const login = new URL('/login', url.origin);
  login.searchParams.set('next', next);
  return redirectResponse(login.href);
}

async function readForm(request: Request): Promise<URLSearchParams | null> {
  const contentType = request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'application/x-www-form-urlencoded') return null;
  const text = await readTextUpTo(request, MAX_BODY_BYTES + 1);
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return null;
  return new URLSearchParams(text);
}

function isMcpCodeGrant(value: unknown): value is McpCodeGrant {
  return (
    isJsonObject(value) &&
    isIdentity(value.identity) &&
    isLoopbackRedirectUri(value.redirectUri) &&
    isCodeChallenge(value.challenge)
  );
}

async function signedInIdentity(env: Cloudflare.Env, request: Request): Promise<Identity | null> {
  const identity = await resolveIdentity(env, request);
  if (!identity || !principalFor(accessConfig, identity)) return null;
  return identity;
}

/** Takes POST alone. A route without a handler for a method renders an empty page for it. */
function postEndpoint(handle: (request: Request) => Promise<Response>) {
  return async ({ request }: RouteContext): Promise<Response> => {
    if (!isMcpSignInOn()) return jsonResponse({ error: 'Not found' }, 404);
    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed' }, 405, { Allow: 'POST' });
    }
    return handle(request);
  };
}

/**
 * Hands every local app the same fixed client ID and stores nothing. VS Code also
 * lists web addresses, so those are left out of the answer instead of refused.
 */
export const handleRegister = postEndpoint(async (request) => {
  const body = await readJsonUpTo(request, MAX_BODY_BYTES).catch(() => null);
  if (!isJsonObject(body)) return jsonResponse({ error: 'invalid_client_metadata' }, 400);

  const asked = body.redirect_uris;
  const uris = Array.isArray(asked) ? asked.filter(isLoopbackRedirectUri) : [];
  if (uris.length === 0) {
    return jsonResponse({ error: 'invalid_redirect_uri' }, 400);
  }
  return jsonResponse(
    {
      client_id: MCP_CLIENT_ID,
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      response_types: ['code'],
    },
    201,
  );
});

export async function handleAuthorize({ request }: RouteContext): Promise<Response> {
  if (!isMcpSignInOn()) return textResponse('Not found', 404);
  const env = await resolveRuntimeEnv();
  if (!isSignInConfigured(env)) return textResponse('Not found', 404);

  if (request.method === 'GET') return handleAuthorizeGet(env, request);
  if (request.method === 'POST') return handleAuthorizePost(env, request);
  return textResponse('Method not allowed', 405, { Allow: 'GET, POST' });
}

async function handleAuthorizeGet(env: Cloudflare.Env, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const mcpRequest = parseMcpRequest(url.searchParams, url.origin);
  if (!mcpRequest) return textResponse('This sign-in link is not valid.', 400);

  const connectPath = `/connect?request=${encodeMcpRequest(mcpRequest)}`;
  if (!(await signedInIdentity(env, request))) {
    return redirectToLogin(url, connectPath);
  }
  return redirectResponse(`${url.origin}${connectPath}`);
}

async function handleAuthorizePost(env: Cloudflare.Env, request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (request.headers.get('Origin') !== url.origin) {
    return textResponse('Invalid origin', 403);
  }

  const form = await readForm(request);
  const mcpRequest = decodeMcpRequest(form?.get('request') ?? '');
  if (!form || !mcpRequest) return textResponse('This sign-in link is not valid.', 400);

  const identity = await signedInIdentity(env, request);
  if (!identity) {
    return redirectToLogin(url, `/connect?request=${encodeMcpRequest(mcpRequest)}`);
  }

  const back = new URL(mcpRequest.redirectUri);
  if (mcpRequest.state !== null) back.searchParams.set('state', mcpRequest.state);

  if (form.get('decision') === 'allow') {
    if (await overSignInLimit(env, request)) {
      return textResponse('Too many attempts. Try again later.', 429);
    }
    const kv = await requireStateKv();
    const code = randomToken();
    const grant: McpCodeGrant = {
      identity,
      redirectUri: mcpRequest.redirectUri,
      challenge: mcpRequest.challenge,
    };
    await kv.put(`${CODE_PREFIX}${code}`, JSON.stringify(grant), {
      expirationTtl: CODE_TTL_SECONDS,
    });
    back.searchParams.set('code', code);
  } else {
    back.searchParams.set('error', 'access_denied');
  }

  return continuePage(back.href);
}

/** Deletes the code before anything else is checked, so a failed attempt cannot be retried. */
async function takeCode(kv: KVNamespace, code: string): Promise<McpCodeGrant | null> {
  const key = `${CODE_PREFIX}${code}`;
  try {
    const raw = await kv.get(key);
    if (!raw) return null;
    await kv.delete(key);
    const grant: unknown = JSON.parse(raw);
    return isMcpCodeGrant(grant) ? grant : null;
  } catch {
    return null;
  }
}

async function redeemCode(kv: KVNamespace, form: URLSearchParams): Promise<Identity | null> {
  const grant = await takeCode(kv, form.get('code') ?? '');
  if (!grant || form.get('redirect_uri') !== grant.redirectUri) return null;
  const verifier = form.get('code_verifier');
  if (!isCodeVerifier(verifier)) return null;
  return timingSafeEqual(await codeChallenge(verifier), grant.challenge) ? grant.identity : null;
}

export const handleToken = postEndpoint(async (request) => {
  const form = await readForm(request);
  if (!form) return jsonResponse({ error: 'invalid_request' }, 400);
  if (form.get('grant_type') !== 'authorization_code') {
    return jsonResponse({ error: 'unsupported_grant_type' }, 400);
  }
  if (form.get('client_id') !== MCP_CLIENT_ID) {
    return jsonResponse({ error: 'invalid_client' }, 400);
  }
  if (!asksForMcp(form, new URL(request.url).origin)) {
    return jsonResponse({ error: 'invalid_target' }, 400);
  }

  const kv = await requireStateKv();
  const identity = await redeemCode(kv, form);
  if (!identity) return jsonResponse({ error: 'invalid_grant' }, 400);
  return jsonResponse({
    access_token: await startSession(kv, clientIp(request), identity, 'mcp'),
    token_type: 'Bearer',
    expires_in: sessionTtlSeconds('mcp'),
  });
});

export const handleRevoke = postEndpoint(async (request) => {
  const token = (await readForm(request))?.get('token');
  if (!token) return jsonResponse({ error: 'invalid_request' }, 400);
  await endSession(await resolveRuntimeEnv(), 'mcp', token);
  return new Response(null, { status: 200, headers: NO_STORE });
});
