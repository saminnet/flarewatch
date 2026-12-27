import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { pageConfig } from '@flarewatch/config';
import { accessConfig } from '@flarewatch/config/access';
import { workerConfig } from '@flarewatch/config/worker';
import { isJsonObject } from '@flarewatch/shared';
import { base64Url, codeChallenge } from '@/lib/auth/flow';
import { decodeMcpRequest, encodeMcpRequest } from '@/lib/auth/mcp-request';
import { passwordIdentity, readSession, startSession } from '@/lib/operator.server';
import { Route as AuthServerMetadataRoute } from '@/routes/[.]well-known.oauth-authorization-server';
import { Route as AuthorizeRoute } from '@/routes/authorize';
import { Route as RegisterRoute } from '@/routes/oauth.register';
import { Route as RevokeRoute } from '@/routes/oauth.revoke';
import { Route as TokenRoute } from '@/routes/oauth.token';
import { stubMonitorWorker } from '../helpers/bindings';
import { restoreAfterEach } from '../helpers/config';
import { memoryKv } from '../helpers/kv';
import { mcpFixture, mcpRpc } from '../helpers/mcp';
import { sendToRoute } from '../helpers/routes';
import { forgetViewAroundEachTest } from '../helpers/snapshots';

const ORIGIN = 'https://status.test';
const REDIRECT_URI = 'http://127.0.0.1:43210/callback';
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = await codeChallenge(VERIFIER);
const operatorIdentity = await passwordIdentity('configured');

restoreAfterEach(workerConfig, ['monitors']);
restoreAfterEach(pageConfig, ['visibility', 'group', 'apiCorsOrigins', 'timezone']);
restoreAfterEach(accessConfig, ['providers', 'operators', 'members', 'audiences', 'mcp']);
forgetViewAroundEachTest();

function authorizeQuery(overrides: Record<string, string | null> = {}): string {
  const params = new URLSearchParams({
    client_id: 'mcp',
    response_type: 'code',
    redirect_uri: REDIRECT_URI,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    state: '1e5',
  });
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) params.delete(key);
    else params.set(key, value);
  }
  return params.toString();
}

function refreshTarget(html: string): URL {
  const match = /content="0;url=([^"]+)"/.exec(html);
  if (!match?.[1]) throw new Error(`No refresh target in: ${html}`);
  const decoded = match[1].replace(/&#(\d+);/g, (_, code: string) =>
    String.fromCharCode(Number(code)),
  );
  return new URL(decoded);
}

describe('/mcp OAuth sign-in flow', () => {
  let kv: ReturnType<typeof memoryKv>;
  let browserSessionId: string;
  let allowLimit: boolean;

  beforeEach(async () => {
    kv = memoryKv();
    browserSessionId = await startSession(kv, null, operatorIdentity, 'browser');
    kv.put.mockClear();
    kv.delete.mockClear();
    allowLimit = true;
    const view = mcpFixture();
    pageConfig.visibility = 'private';
    accessConfig.mcp = true;
    stubMonitorWorker(async () => Response.json(view), {
      FLAREWATCH_ADMIN_BASIC_AUTH: 'configured',
      FLAREWATCH_STATE: kv,
      LOGIN_RATE_LIMIT: {
        limit: async () => ({ success: allowLimit }),
      } as RateLimit,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('serves authorization server metadata with no-store', async () => {
    const res = await sendToRoute(
      AuthServerMetadataRoute,
      '/.well-known/oauth-authorization-server',
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/authorize`,
      token_endpoint: `${ORIGIN}/oauth/token`,
      registration_endpoint: `${ORIGIN}/oauth/register`,
      revocation_endpoint: `${ORIGIN}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
    });
  });

  it('registers loopback apps with the fixed client ID and stores nothing', async () => {
    const register = (redirectUris: string[], extra = {}) =>
      sendToRoute(RegisterRoute, '/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: redirectUris, ...extra }),
      });

    const web = 'https://vscode.dev/redirect';
    const ok = await register([web, REDIRECT_URI, 'http://localhost:8080/cb']);
    expect(ok.status).toBe(201);
    expect(ok.headers.get('Cache-Control')).toBe('no-store');
    expect(await ok.json()).toMatchObject({
      client_id: 'mcp',
      redirect_uris: [REDIRECT_URI, 'http://localhost:8080/cb'],
      token_endpoint_auth_method: 'none',
    });

    const webOnly = await register([web]);
    expect(webOnly.status).toBe(400);
    expect(await webOnly.json()).toEqual({ error: 'invalid_redirect_uri' });

    const oversized = await register([REDIRECT_URI], { pad: 'x'.repeat(16 * 1024) });
    expect(oversized.status).toBe(400);
    expect(kv.put).not.toHaveBeenCalled();
    expect(kv.delete).not.toHaveBeenCalled();
  });

  it('refuses invalid GET /authorize queries with a plain 400 and never redirects', async () => {
    const badCases: Record<string, string | null>[] = [
      { redirect_uri: 'https://evil.example/cb' },
      { code_challenge: null },
      { code_challenge_method: 'plain' },
      { resource: 'https://other.test/mcp' },
      { client_id: 'other' },
    ];
    for (const overrides of badCases) {
      const res = await sendToRoute(AuthorizeRoute, `/authorize?${authorizeQuery(overrides)}`, {
        headers: { Cookie: `flarewatch_admin_session=${browserSessionId}` },
      });
      expect(res.status).toBe(400);
      expect(res.headers.get('Location')).toBeNull();
      expect(res.headers.get('Cache-Control')).toContain('no-store');
    }
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('sends signed-out visitors to /login with next and signed-in users to /connect', async () => {
    const query = authorizeQuery({ state: 'a b&c="d"' });

    const signedOut = await sendToRoute(AuthorizeRoute, `/Authorize/?${query}`);
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get('Cache-Control')).toBe('no-store');
    const loginUrl = new URL(signedOut.headers.get('Location') ?? '');
    expect(loginUrl.pathname).toBe('/login');
    const next = loginUrl.searchParams.get('next') ?? '';
    expect(next.startsWith('/connect?request=')).toBe(true);
    const encoded = new URL(`${ORIGIN}${next}`).searchParams.get('request') ?? '';
    expect(decodeMcpRequest(encoded)).toEqual({
      redirectUri: REDIRECT_URI,
      challenge: CHALLENGE,
      state: 'a b&c="d"',
    });

    const signedIn = await sendToRoute(AuthorizeRoute, `/authorize?${query}`, {
      headers: { Cookie: `flarewatch_admin_session=${browserSessionId}` },
    });
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.get('Location')).toBe(`${ORIGIN}${next}`);
  });

  it('returns 404 on /authorize when no sign-in is configured', async () => {
    stubMonitorWorker(async () => Response.json(mcpFixture()), { FLAREWATCH_STATE: kv });
    accessConfig.providers = [];

    const res = await sendToRoute(AuthorizeRoute, `/authorize?${authorizeQuery()}`);
    expect(res.status).toBe(404);
  });

  it('blocks foreign origin, missing origin, forged request and signed-out POST /authorize without writing KV', async () => {
    const validRequest = encodeMcpRequest({
      redirectUri: REDIRECT_URI,
      challenge: CHALLENGE,
      state: '1e5',
    });
    const post = (body: URLSearchParams, headers: Record<string, string>) =>
      sendToRoute(AuthorizeRoute, '/authorize', { method: 'POST', headers, body });

    // Foreign Origin.
    expect(
      (
        await post(new URLSearchParams({ request: validRequest, decision: 'allow' }), {
          Origin: 'https://evil.example',
          Cookie: `flarewatch_admin_session=${browserSessionId}`,
        })
      ).status,
    ).toBe(403);

    // Missing Origin.
    expect(
      (
        await post(new URLSearchParams({ request: validRequest, decision: 'allow' }), {
          Cookie: `flarewatch_admin_session=${browserSessionId}`,
        })
      ).status,
    ).toBe(403);

    // Hand-made request with disallowed redirect URIs or bad challenge.
    for (const payload of [
      { redirectUri: 'https://evil.example/cb', challenge: CHALLENGE, state: null },
      { redirectUri: REDIRECT_URI, challenge: 'plain', state: null },
    ]) {
      const forged = base64Url(new TextEncoder().encode(JSON.stringify(payload)));
      expect(
        (
          await post(new URLSearchParams({ request: forged, decision: 'allow' }), {
            Origin: ORIGIN,
            Cookie: `flarewatch_admin_session=${browserSessionId}`,
          })
        ).status,
      ).toBe(400);
    }

    // Signed out.
    const signedOut = await post(
      new URLSearchParams({ request: validRequest, decision: 'allow' }),
      { Origin: ORIGIN },
    );
    expect(signedOut.status).toBe(302);
    expect(new URL(signedOut.headers.get('Location') ?? '').pathname).toBe('/login');

    // Rate limited.
    allowLimit = false;
    const limited = await post(new URLSearchParams({ request: validRequest, decision: 'allow' }), {
      Origin: ORIGIN,
      Cookie: `flarewatch_admin_session=${browserSessionId}`,
    });
    expect(limited.status).toBe(429);

    expect(kv.put).not.toHaveBeenCalled();
  });

  it.each(['1e5', 'a b&c="d"'])('preserves state %s on Deny without writing KV', async (state) => {
    const encoded = encodeMcpRequest({
      redirectUri: REDIRECT_URI,
      challenge: CHALLENGE,
      state,
    });
    const res = await sendToRoute(AuthorizeRoute, '/authorize', {
      method: 'POST',
      headers: {
        Origin: ORIGIN,
        Cookie: `flarewatch_admin_session=${browserSessionId}`,
      },
      body: new URLSearchParams({ request: encoded, decision: 'deny' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    const target = refreshTarget(await res.text());
    expect(`${target.origin}${target.pathname}`).toBe(REDIRECT_URI);
    expect(target.searchParams.get('error')).toBe('access_denied');
    expect(target.searchParams.get('code')).toBeNull();
    expect(target.searchParams.get('state')).toBe(state);
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('completes the full exchange into a token /mcp accepts, then revokes it without touching browser sessions', async () => {
    for (const state of ['1e5', 'a b&c="d"']) {
      const getRes = await sendToRoute(AuthorizeRoute, `/authorize?${authorizeQuery({ state })}`, {
        headers: { Cookie: `flarewatch_admin_session=${browserSessionId}` },
      });
      const encoded = new URL(getRes.headers.get('Location') ?? '').searchParams.get('request')!;

      const allowRes = await sendToRoute(AuthorizeRoute, '/authorize', {
        method: 'POST',
        headers: {
          Origin: ORIGIN,
          Cookie: `flarewatch_admin_session=${browserSessionId}`,
        },
        body: new URLSearchParams({ request: encoded, decision: 'allow' }),
      });
      expect(allowRes.status).toBe(200);
      expect(allowRes.headers.get('Cache-Control')).toContain('no-store');
      const target = refreshTarget(await allowRes.text());
      expect(target.searchParams.get('state')).toBe(state);
      const code = target.searchParams.get('code')!;
      expect(code).toBeTruthy();
      expect(kv.put).toHaveBeenCalledWith(`mcp_code:${code}`, expect.any(String), {
        expirationTtl: 60,
      });

      const tokenRes = await sendToRoute(TokenRoute, '/oauth/token', {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'mcp',
          code,
          code_verifier: VERIFIER,
          redirect_uri: REDIRECT_URI,
        }),
      });
      expect(tokenRes.status).toBe(200);
      expect(tokenRes.headers.get('Cache-Control')).toBe('no-store');
      const tokenBody: unknown = await tokenRes.json();
      expect(isJsonObject(tokenBody)).toBe(true);
      if (!isJsonObject(tokenBody) || typeof tokenBody.access_token !== 'string') {
        throw new Error('Expected token response object');
      }
      expect(Object.keys(tokenBody).sort()).toEqual(['access_token', 'expires_in', 'token_type']);
      expect(tokenBody.token_type).toBe('Bearer');
      expect(tokenBody.expires_in).toBe(7_776_000);
      expect(tokenBody.access_token.length).toBeGreaterThan(0);
      const accessToken = tokenBody.access_token;

      // /mcp accepts the issued token.
      const ping = await mcpRpc('ping', undefined, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      expect(ping.status).toBe(200);
      expect(await ping.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} });

      // Revoking a browser session ID leaves it working.
      const revokeBrowser = await sendToRoute(RevokeRoute, '/oauth/revoke', {
        method: 'POST',
        body: new URLSearchParams({ token: browserSessionId }),
      });
      expect(revokeBrowser.status).toBe(200);
      await expect(
        readSession(
          { FLAREWATCH_ADMIN_BASIC_AUTH: 'configured', FLAREWATCH_STATE: kv },
          'browser',
          browserSessionId,
        ),
      ).resolves.not.toBeNull();

      // Revoking the MCP token ends access at /mcp.
      const revokeMcp = await sendToRoute(RevokeRoute, '/oauth/revoke', {
        method: 'POST',
        body: new URLSearchParams({ token: accessToken }),
      });
      expect(revokeMcp.status).toBe(200);
      expect(revokeMcp.headers.get('Cache-Control')).toBe('no-store');
      const afterRevoke = await mcpRpc('ping', undefined, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      expect(afterRevoke.status).toBe(401);
    }
  });

  describe('POST /oauth/token', () => {
    async function issueCode(challenge = CHALLENGE): Promise<string> {
      const request = encodeMcpRequest({
        redirectUri: REDIRECT_URI,
        challenge,
        state: null,
      });
      const res = await sendToRoute(AuthorizeRoute, '/authorize', {
        method: 'POST',
        headers: { Origin: ORIGIN, Cookie: `flarewatch_admin_session=${browserSessionId}` },
        body: new URLSearchParams({ request, decision: 'allow' }),
      });
      kv.put.mockClear();
      kv.delete.mockClear();
      return refreshTarget(await res.text()).searchParams.get('code')!;
    }

    async function exchange(code: string, overrides: Record<string, string> = {}) {
      const res = await sendToRoute(TokenRoute, '/oauth/token', {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'mcp',
          code,
          code_verifier: VERIFIER,
          redirect_uri: REDIRECT_URI,
          ...overrides,
        }),
      });
      const body: unknown = await res.json();
      return { status: res.status, body };
    }

    const INVALID_GRANT = { status: 400, body: { error: 'invalid_grant' } };

    it.each([
      ['verifier', { code_verifier: 'w'.repeat(43) }],
      ['return address', { redirect_uri: 'http://127.0.0.1:9999/other' }],
    ])('spends the code on a wrong %s and starts no session', async (_, wrong) => {
      const code = await issueCode();
      expect(await exchange(code, wrong)).toEqual(INVALID_GRANT);
      expect(await exchange(code)).toEqual(INVALID_GRANT);
      expect(kv.put).not.toHaveBeenCalled();
    });

    it('never takes an empty verifier, even for a challenge made from one', async () => {
      const code = await issueCode(await codeChallenge(''));
      expect(await exchange(code, { code_verifier: '' })).toEqual(INVALID_GRANT);
      expect(kv.put).not.toHaveBeenCalled();
    });

    it.each([
      ['invalid_client', { client_id: 'other' }],
      ['invalid_target', { resource: 'https://other.test/mcp' }],
    ])('answers %s without spending the code', async (error, wrong) => {
      const code = await issueCode();
      expect(await exchange(code, wrong)).toEqual({ status: 400, body: { error } });
      expect((await exchange(code)).status).toBe(200);
    });

    it('takes a code once', async () => {
      const code = await issueCode();
      expect((await exchange(code)).status).toBe(200);
      kv.put.mockClear();
      expect(await exchange(code)).toEqual(INVALID_GRANT);
      expect(kv.put).not.toHaveBeenCalled();
    });

    it('refuses a stored code that is not one of ours', async () => {
      await kv.put('mcp_code:odd', JSON.stringify({ identity: { kind: 'password' } }));
      kv.put.mockClear();
      expect(await exchange('odd')).toEqual(INVALID_GRANT);
      expect(kv.put).not.toHaveBeenCalled();
    });

    it('lets a stranger neither write to KV nor delete from it', async () => {
      kv.put.mockClear();
      expect(await exchange('expired-or-made-up')).toEqual(INVALID_GRANT);
      expect((await exchange('x'.repeat(17 * 1024))).status).toBe(400);
      const revoke = await sendToRoute(RevokeRoute, '/oauth/revoke', {
        method: 'POST',
        body: new URLSearchParams({ token: 'made-up' }),
      });
      expect(revoke.status).toBe(200);
      expect(kv.put).not.toHaveBeenCalled();
      expect(kv.delete).not.toHaveBeenCalled();
    });
  });

  it('refuses a revocation it cannot read, and methods an endpoint does not take', async () => {
    const json = await sendToRoute(RevokeRoute, '/oauth/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'x' }),
    });
    expect(json.status).toBe(400);
    for (const [route, path] of [
      [RegisterRoute, '/oauth/register'],
      [TokenRoute, '/oauth/token'],
      [RevokeRoute, '/oauth/revoke'],
    ] as const) {
      const get = await sendToRoute(route, path);
      expect([get.status, get.headers.get('Allow')]).toEqual([405, 'POST']);
    }
    const posted = await sendToRoute(
      AuthServerMetadataRoute,
      '/.well-known/oauth-authorization-server',
      { method: 'POST' },
    );
    expect(posted.status).toBe(405);
  });

  it('answers 404 on every new endpoint when mcp is unset', async () => {
    accessConfig.mcp = undefined;
    for (const [route, path] of [
      [AuthServerMetadataRoute, '/.well-known/oauth-authorization-server'],
      [AuthorizeRoute, `/authorize?${authorizeQuery()}`],
      [RegisterRoute, '/oauth/register'],
      [TokenRoute, '/oauth/token'],
      [RevokeRoute, '/oauth/revoke'],
    ] as const) {
      for (const method of ['GET', 'POST']) {
        expect((await sendToRoute(route, path, { method })).status, `${method} ${path}`).toBe(404);
      }
    }
  });
});
