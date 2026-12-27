import type { JsonObject } from '@flarewatch/shared';
import { isMcpSignInOn } from './mcp-token.server';

const HEADERS = { 'Cache-Control': 'no-store' };

function metadataHandler(describe: (origin: string) => JsonObject) {
  return ({ request }: { request: Request }): Response => {
    if (!isMcpSignInOn()) {
      return Response.json({ error: 'Not found' }, { status: 404, headers: HEADERS });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return Response.json(
        { error: 'Method not allowed' },
        { status: 405, headers: { ...HEADERS, Allow: 'GET, HEAD' } },
      );
    }
    return Response.json(describe(new URL(request.url).origin), { headers: HEADERS });
  };
}

/** RFC 9728: where to sign in for /mcp. */
export const handleProtectedResourceMetadata = metadataHandler((origin) => ({
  resource: `${origin}/mcp`,
  authorization_servers: [origin],
  bearer_methods_supported: ['header'],
}));

/** RFC 8414: how that sign-in works. */
export const handleAuthorizationServerMetadata = metadataHandler((origin) => ({
  issuer: origin,
  authorization_endpoint: `${origin}/authorize`,
  token_endpoint: `${origin}/oauth/token`,
  registration_endpoint: `${origin}/oauth/register`,
  revocation_endpoint: `${origin}/oauth/revoke`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  revocation_endpoint_auth_methods_supported: ['none'],
}));
