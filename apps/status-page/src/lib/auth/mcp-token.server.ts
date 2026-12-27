import { accessConfig } from '@flarewatch/config/access';
import { readSession } from '@/lib/operator.server';
import { resolveRuntimeEnv } from '@/lib/runtime-env';
import { principalFor, type Principal } from './access';

const AUTH_ERROR_CODE = -32001;

/** Whether /mcp requires sign-in. */
export function isMcpSignInOn(): boolean {
  return accessConfig.mcp === true;
}

function mcpMetadataUrl(request: Request): string {
  return `${new URL(request.url).origin}/.well-known/oauth-protected-resource/mcp`;
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get('Authorization');
  if (!header) return null;
  const match = /^bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

function authError(
  headers: Record<string, string>,
  status: number,
  message: string,
  wwwAuthenticate?: string,
): Response {
  return Response.json(
    { jsonrpc: '2.0', id: null, error: { code: AUTH_ERROR_CODE, message } },
    {
      status,
      headers: wwwAuthenticate ? { ...headers, 'WWW-Authenticate': wwwAuthenticate } : headers,
    },
  );
}

function challengeResponse(
  request: Request,
  headers: Record<string, string>,
  message: string,
  oauthError?: 'invalid_token',
): Response {
  const parts = [
    ...(oauthError ? [`error="${oauthError}"`] : []),
    `resource_metadata="${mcpMetadataUrl(request)}"`,
  ];
  return authError(headers, 401, message, `Bearer ${parts.join(', ')}`);
}

/** Authenticates an /mcp request and returns either the signed-in principal or a refusal response. */
export async function authenticateMcp(
  request: Request,
  headers: Record<string, string>,
): Promise<Principal | Response> {
  const token = bearerToken(request);
  if (!token) {
    return challengeResponse(
      request,
      headers,
      'Sign in with a bearer token to use this MCP endpoint',
    );
  }

  const env = await resolveRuntimeEnv();
  const session = await readSession(env, 'mcp', token);
  if (!session) {
    return challengeResponse(
      request,
      headers,
      'Bearer token is invalid or expired; sign in again',
      'invalid_token',
    );
  }

  const principal = principalFor(accessConfig, session.identity);
  if (!principal) {
    return authError(headers, 403, 'This account has no access to this status page');
  }
  return principal;
}
