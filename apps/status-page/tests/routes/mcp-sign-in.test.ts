import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { pageConfig } from '@flarewatch/config';
import { accessConfig } from '@flarewatch/config/access';
import { workerConfig } from '@flarewatch/config/worker';
import type { HubView } from '@flarewatch/shared';
import type { Identity } from '@/lib/auth/access';
import { passwordIdentity, startSession } from '@/lib/operator.server';
import { Route as RootMetadataRoute } from '@/routes/[.]well-known.oauth-protected-resource';
import { Route as McpMetadataRoute } from '@/routes/[.]well-known.oauth-protected-resource.mcp';
import { authMiddlewareServer } from '@/server/auth-middleware';
import { stubMonitorWorker } from '../helpers/bindings';
import { restoreAfterEach } from '../helpers/config';
import { memoryKv } from '../helpers/kv';
import { mcpCall, mcpContent, mcpFixture, mcpInitialize, mcpRpc, sendMcp, T } from '../helpers/mcp';
import { sendToRoute } from '../helpers/routes';
import { forgetViewAroundEachTest } from '../helpers/snapshots';

const RESOURCE = 'https://status.test/mcp';
const METADATA_URL = 'https://status.test/.well-known/oauth-protected-resource/mcp';
const operatorIdentity = await passwordIdentity('configured');

restoreAfterEach(workerConfig, ['monitors']);
restoreAfterEach(pageConfig, ['visibility', 'group', 'apiCorsOrigins', 'timezone']);
restoreAfterEach(accessConfig, ['providers', 'operators', 'members', 'audiences', 'mcp']);
forgetViewAroundEachTest();

function providerIdentity(
  overrides: Partial<Extract<Identity, { kind: 'provider' }>> = {},
): Identity {
  return {
    kind: 'provider',
    provider: 'pocket-id',
    name: 'Operator',
    email: 'op@example.com',
    emailVerified: true,
    groups: [],
    ...overrides,
  };
}

describe('/mcp session sign-in', () => {
  let kv: ReturnType<typeof memoryKv>;
  let browserToken: string;
  let view: HubView;

  beforeEach(async () => {
    kv = memoryKv();
    browserToken = await startSession(kv, null, operatorIdentity, 'browser');
    view = mcpFixture();
    accessConfig.providers = [
      { id: 'pocket-id', name: 'Pocket ID', issuer: 'https://id.test', clientId: 'fw' },
    ];
    accessConfig.operators = ['group:flarewatch-admins', 'op@example.com'];
    accessConfig.members = ['member@example.com'];
    accessConfig.audiences = {
      services: { members: ['audience@example.com'], groups: ['Services'] },
    };
    accessConfig.mcp = true;
    stubMonitorWorker(async () => Response.json(view), {
      FLAREWATCH_ADMIN_BASIC_AUTH: 'configured',
      FLAREWATCH_STATE: kv,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(['public', 'private'] as const)(
    'enforces every auth status and challenge on a %s page',
    async (visibility) => {
      pageConfig.visibility = visibility;

      // No bearer token (and Basic header counts as none).
      for (const headers of [undefined, { Authorization: `Basic ${btoa('ops:secret')}` }]) {
        const res = await mcpRpc('ping', undefined, headers ? { headers } : {});
        expect(res.status).toBe(401);
        expect(res.headers.get('WWW-Authenticate')).toBe(
          `Bearer resource_metadata="${METADATA_URL}"`,
        );
        expect(await res.json()).toMatchObject({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001 },
        });
      }

      // Unknown token.
      const invalidRes = await mcpRpc('ping', undefined, {
        headers: { Authorization: 'Bearer unknown-session-id' },
      });
      expect(invalidRes.status).toBe(401);
      expect(invalidRes.headers.get('WWW-Authenticate')).toBe(
        `Bearer error="invalid_token", resource_metadata="${METADATA_URL}"`,
      );
      expect(await invalidRes.json()).toMatchObject({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001 },
      });

      // Browser session ID used as a bearer token.
      const browserAsBearer = await mcpRpc('ping', undefined, {
        headers: { Authorization: `Bearer ${browserToken}` },
      });
      expect(browserAsBearer.status).toBe(401);
      expect(browserAsBearer.headers.get('WWW-Authenticate')).toBe(
        `Bearer error="invalid_token", resource_metadata="${METADATA_URL}"`,
      );

      // Signed in, but no access.ts rule matches.
      const strangerToken = await startSession(
        kv,
        null,
        providerIdentity({ name: 'Stranger', email: 'stranger@other.example' }),
        'mcp',
      );
      const deniedRes = await mcpRpc('ping', undefined, {
        headers: { Authorization: `bearer ${strangerToken}` },
      });
      expect(deniedRes.status).toBe(403);
      expect(deniedRes.headers.get('WWW-Authenticate')).toBeNull();
      expect(await deniedRes.json()).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'This account has no access to this status page' },
      });
    },
  );

  it('requires a token on initialize, tools/list, tools/call and GET', async () => {
    expect((await mcpInitialize()).status).toBe(401);
    expect((await mcpRpc('tools/list')).status).toBe(401);
    expect((await mcpCall('get_status')).status).toBe(401);
    const getRes = await sendMcp('', { method: 'GET', body: undefined });
    expect(getRes.status).toBe(401);
  });

  it('ignores a valid operator session cookie when no bearer token is sent', async () => {
    const res = await mcpRpc('ping', undefined, {
      headers: { Cookie: `flarewatch_admin_session=${browserToken}` },
    });
    expect(res.status).toBe(401);
  });

  it('keeps an MCP session ID from opening the status page or admin API as a cookie', async () => {
    pageConfig.visibility = 'private';
    const mcpToken = await startSession(kv, null, operatorIdentity, 'mcp');
    const cookie = `flarewatch_admin_session=${mcpToken}`;

    const pageNext = vi.fn(async () => new Response('ok'));
    const pageRes = (await authMiddlewareServer({
      request: new Request('https://status.test/', { headers: { Cookie: cookie } }),
      pathname: '/',
      next: pageNext,
    } as never)) as Response;
    expect(pageRes.status).toBe(302);
    expect(pageRes.headers.get('Location')).toBe('https://status.test/login');
    expect(pageNext).not.toHaveBeenCalled();

    const adminNext = vi.fn(async () => new Response('ok'));
    const adminRes = (await authMiddlewareServer({
      request: new Request('https://status.test/api/admin/maintenances', {
        headers: { Cookie: cookie },
      }),
      pathname: '/api/admin/maintenances',
      next: adminNext,
    } as never)) as Response;
    expect(adminRes.status).toBe(401);
    expect(adminNext).not.toHaveBeenCalled();
  });

  it('invalidates password MCP sessions when the admin secret changes', async () => {
    const mcpToken = await startSession(kv, null, operatorIdentity, 'mcp');
    const headers = { headers: { Authorization: `Bearer ${mcpToken}` } };

    expect((await mcpRpc('ping', undefined, headers)).status).toBe(200);

    stubMonitorWorker(async () => Response.json(view), {
      FLAREWATCH_ADMIN_BASIC_AUTH: 'rotated-secret',
      FLAREWATCH_STATE: kv,
    });
    const afterChange = await mcpRpc('ping', undefined, headers);
    expect(afterChange.status).toBe(401);
    expect(afterChange.headers.get('WWW-Authenticate')).toBe(
      `Bearer error="invalid_token", resource_metadata="${METADATA_URL}"`,
    );
  });

  it('gives a plain 403 once someone is removed from access.ts', async () => {
    const memberToken = await startSession(
      kv,
      null,
      providerIdentity({ name: 'Member', email: 'member@example.com' }),
      'mcp',
    );
    const headers = { headers: { Authorization: `Bearer ${memberToken}` } };

    expect((await mcpRpc('ping', undefined, headers)).status).toBe(200);

    accessConfig.members = [];
    const removed = await mcpRpc('ping', undefined, headers);
    expect(removed.status).toBe(403);
    expect(removed.headers.get('WWW-Authenticate')).toBeNull();
    expect(await removed.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32001, message: 'This account has no access to this status page' },
    });
  });

  it('gates /MCP/ identically to /mcp', async () => {
    pageConfig.visibility = 'private';
    expect((await mcpRpc('ping', undefined, {}, '/MCP/')).status).toBe(401);

    const token = await startSession(kv, null, operatorIdentity, 'mcp');
    const ok = await mcpRpc(
      'ping',
      undefined,
      { headers: { Authorization: `BEARER ${token}` } },
      '/MCP/',
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  it('allows OPTIONS preflight without a token and still blocks disallowed origins with a valid token', async () => {
    pageConfig.visibility = 'private';
    pageConfig.apiCorsOrigins = ['https://agent.test'];

    const preflight = await sendMcp('', {
      method: 'OPTIONS',
      headers: { Origin: 'https://agent.test' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('https://agent.test');

    const token = await startSession(kv, null, operatorIdentity, 'mcp');
    const badOrigin = await mcpRpc('ping', undefined, {
      headers: { Origin: 'https://evil.test', Authorization: `Bearer ${token}` },
    });
    expect(badOrigin.status).toBe(403);
  });

  it('serves role-scoped snapshots to operator, full member and audience without leaking hidden monitors', async () => {
    pageConfig.visibility = 'private';
    workerConfig.monitors.push({
      id: 'vault',
      name: 'SECRET_VAULT',
      method: 'GET',
      target: 'https://vault.test',
      private: true,
    });
    pageConfig.group = { Services: ['api', 'private'], SecretGroup: ['vault'] };
    view.monitors.vault = {
      status: 'down',
      startedAt: T - 1000,
      incidents: [{ start: [T - 10], error: ['SECRET_VAULT_ERROR'] }],
    };
    view.maintenances.push({
      id: 'vault-maint',
      title: 'SECRET_VAULT maintenance',
      body: 'SECRET_VAULT body',
      start: T * 1000,
      monitors: ['vault'],
      createdAt: T * 1000,
      updatedAt: T * 1000,
    });
    view.announcements.push({
      id: 'vault-ann',
      title: 'SECRET_VAULT notice',
      body: 'SECRET_VAULT notice body',
      monitors: ['vault'],
      createdAt: T * 1000,
      updatedAt: T * 1000,
    });

    const listIds = async (token: string) => {
      const { data } = await mcpContent(
        await mcpCall('list_monitors', {}, { headers: { Authorization: `Bearer ${token}` } }),
      );
      return (data as { monitors: { id: string }[] }).monitors.map((monitor) => monitor.id);
    };

    const opToken = await startSession(kv, null, providerIdentity(), 'mcp');
    expect(await listIds(opToken)).toContain('private');
    expect(await listIds(opToken)).toContain('vault');

    const memberToken = await startSession(
      kv,
      null,
      providerIdentity({ name: 'Member', email: 'member@example.com' }),
      'mcp',
    );
    expect(await listIds(memberToken)).toContain('private');
    expect(await listIds(memberToken)).toContain('vault');

    const audToken = await startSession(
      kv,
      null,
      providerIdentity({ name: 'Audience', email: 'audience@example.com' }),
      'mcp',
    );
    const audHeaders = { headers: { Authorization: `Bearer ${audToken}` } };
    const audIds = await listIds(audToken);
    expect(audIds).toContain('api');
    expect(audIds).toContain('private');
    expect(audIds).not.toContain('vault');

    for (const [tool, args] of [
      ['get_status', {}],
      ['list_monitors', {}],
      ['get_monitor', { id: 'api' }],
      ['get_monitor', { id: 'private' }],
      ['list_incidents', {}],
    ] as const) {
      const text = await (await mcpCall(tool, args, audHeaders)).text();
      expect(text).not.toContain('SECRET_VAULT');
      expect(text).not.toContain('SecretGroup');
      expect(text).not.toContain('vault');
    }

    const hidden = await mcpContent(await mcpCall('get_monitor', { id: 'vault' }, audHeaders));
    const unknown = await mcpContent(await mcpCall('get_monitor', { id: 'missing' }, audHeaders));
    expect(hidden).toEqual({ isError: true, data: { code: 404, error: 'Monitor not found' } });
    expect(hidden).toEqual(unknown);
  });

  it('serves protected resource metadata at both well-known paths on a private-only page and 404 when mcp is unset', async () => {
    pageConfig.visibility = 'private';

    for (const [route, path] of [
      [McpMetadataRoute, '/.well-known/oauth-protected-resource/mcp'],
      [RootMetadataRoute, '/.well-known/oauth-protected-resource'],
    ] as const) {
      const res = await sendToRoute(route, path);
      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(await res.json()).toEqual({
        resource: RESOURCE,
        authorization_servers: ['https://status.test'],
        bearer_methods_supported: ['header'],
      });
    }

    for (const value of [undefined, false] as const) {
      accessConfig.mcp = value;
      for (const [route, path] of [
        [McpMetadataRoute, '/.well-known/oauth-protected-resource/mcp'],
        [RootMetadataRoute, '/.well-known/oauth-protected-resource'],
      ] as const) {
        expect((await sendToRoute(route, path)).status).toBe(404);
      }
    }
  });
});
