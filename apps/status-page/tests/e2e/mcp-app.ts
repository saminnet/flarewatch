import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, type APIRequestContext } from '@playwright/test';
import { isJsonObject } from '@flarewatch/shared';

export interface CallbackListener {
  redirectUri: string;
  received: Promise<URL>;
  close: () => Promise<void>;
}

/** A local HTTP listener standing in for an MCP app on this computer. */
export async function startCallbackListener(): Promise<CallbackListener> {
  let resolveReceived: (url: URL) => void = () => {};
  const received = new Promise<URL>((resolve) => {
    resolveReceived = resolve;
  });

  const server = createServer((req, res) => {
    const addr = server.address() as AddressInfo;
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${addr.port}`);
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Connected');
    if (url.pathname === '/callback') resolveReceived(url);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    received,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

export async function beginMcpSignIn(
  request: APIRequestContext,
  redirectUri: string,
  state: string,
) {
  const unauthed = await request.post('/mcp', {
    headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '2025-11-25' },
    data: { jsonrpc: '2.0', id: 1, method: 'ping' },
  });
  expect(unauthed.status()).toBe(401);

  const resourceMetaRes = await request.get('/.well-known/oauth-protected-resource/mcp');
  expect(resourceMetaRes.status()).toBe(200);
  const resourceMeta = (await resourceMetaRes.json()) as {
    resource: string;
    authorization_servers: string[];
  };

  const authMetaRes = await request.get('/.well-known/oauth-authorization-server');
  expect(authMetaRes.status()).toBe(200);
  const authMeta = (await authMetaRes.json()) as {
    authorization_endpoint: string;
    token_endpoint: string;
    registration_endpoint: string;
    revocation_endpoint: string;
  };

  const regRes = await request.post(authMeta.registration_endpoint, {
    data: { redirect_uris: [redirectUri] },
  });
  expect(regRes.status()).toBe(201);
  const { client_id: clientId } = (await regRes.json()) as { client_id: string };

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authorizeUrl = new URL(authMeta.authorization_endpoint);
  authorizeUrl.searchParams.set('client_id', clientId);
  authorizeUrl.searchParams.set('response_type', 'code');
  authorizeUrl.searchParams.set('redirect_uri', redirectUri);
  authorizeUrl.searchParams.set('code_challenge', challenge);
  authorizeUrl.searchParams.set('code_challenge_method', 'S256');
  authorizeUrl.searchParams.set('state', state);
  authorizeUrl.searchParams.set('resource', resourceMeta.resource);

  return {
    authorizeUrl: authorizeUrl.href,
    tokenEndpoint: authMeta.token_endpoint,
    revocationEndpoint: authMeta.revocation_endpoint,
    clientId,
    verifier,
  };
}

export async function exchangeCodeForToken(
  request: APIRequestContext,
  tokenEndpoint: string,
  params: { clientId: string; code: string; verifier: string; redirectUri: string },
): Promise<string> {
  const res = await request.post(tokenEndpoint, {
    form: {
      grant_type: 'authorization_code',
      client_id: params.clientId,
      code: params.code,
      code_verifier: params.verifier,
      redirect_uri: params.redirectUri,
    },
  });
  expect(res.status()).toBe(200);
  const body: unknown = await res.json();
  if (!isJsonObject(body) || typeof body.access_token !== 'string') {
    throw new Error('Expected token response object');
  }
  expect(Object.keys(body).sort()).toEqual(['access_token', 'expires_in', 'token_type']);
  expect(body.token_type).toBe('Bearer');
  expect(body.expires_in).toBe(7_776_000);
  expect(body.access_token.length).toBeGreaterThan(0);
  return body.access_token;
}

export async function listMcpMonitors(request: APIRequestContext, token: string): Promise<string> {
  const res = await request.post('/mcp', {
    headers: {
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': '2025-11-25',
      Authorization: `Bearer ${token}`,
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_monitors', arguments: {} },
    },
  });
  expect(res.status()).toBe(200);
  return res.text();
}
