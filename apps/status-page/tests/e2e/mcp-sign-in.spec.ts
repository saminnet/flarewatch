import { expect } from '@playwright/test';
import { test } from './fixtures';
import {
  beginMcpSignIn,
  exchangeCodeForToken,
  listMcpMonitors,
  startCallbackListener,
} from './mcp-app';

test.skip(
  Boolean(process.env.PLAYWRIGHT_BASE_URL),
  'MCP sign-in browser tests need the local fake OIDC provider',
);

test('provider sign-in connects an MCP app and issues a token /mcp accepts', async ({
  page,
  request,
}) => {
  const listener = await startCallbackListener();
  try {
    const flow = await beginMcpSignIn(request, listener.redirectUri, '1e5');

    await page.goto(flow.authorizeUrl);
    await expect(page).toHaveURL(/\/login\?next=/);
    await page.getByRole('link', { name: 'Continue with Test ID' }).click();
    await page.getByRole('link', { name: 'operator@e2e.test' }).click();

    await expect(page).toHaveURL(/\/connect\?request=/);
    await expect(page.getByRole('heading', { name: 'Connect an app' })).toBeVisible();
    await page.getByRole('button', { name: 'Allow' }).click();

    const callback = await listener.received;
    expect(callback.searchParams.get('state')).toBe('1e5');
    const code = callback.searchParams.get('code');
    expect(code).toBeTruthy();

    const token = await exchangeCodeForToken(request, flow.tokenEndpoint, {
      clientId: flow.clientId,
      code: code!,
      verifier: flow.verifier,
      redirectUri: listener.redirectUri,
    });

    const monitors = await listMcpMonitors(request, token);
    expect(monitors).toContain('Example Domain');
    expect(monitors).toContain('Internal Billing API');

    const revoke = await request.post(flow.revocationEndpoint, { form: { token } });
    expect(revoke.status()).toBe(200);
    const afterRevoke = await request.post('/mcp', {
      headers: {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-11-25',
        Authorization: `Bearer ${token}`,
      },
      data: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    expect(afterRevoke.status()).toBe(401);
  } finally {
    await listener.close();
  }
});

test('denying on /connect returns access_denied with the original state', async ({
  page,
  request,
}) => {
  const listener = await startCallbackListener();
  try {
    const state = 'a b&c="d"';
    const flow = await beginMcpSignIn(request, listener.redirectUri, state);

    await page.goto(flow.authorizeUrl);
    await expect(page).toHaveURL(/\/login\?next=/);
    await page.getByRole('link', { name: 'Continue with Test ID' }).click();
    await page.getByRole('link', { name: 'member@e2e.test' }).click();

    await expect(page).toHaveURL(/\/connect\?request=/);
    await page.getByRole('button', { name: 'Deny' }).click();

    const callback = await listener.received;
    expect(callback.searchParams.get('error')).toBe('access_denied');
    expect(callback.searchParams.get('code')).toBeNull();
    expect(callback.searchParams.get('state')).toBe(state);
  } finally {
    await listener.close();
  }
});
