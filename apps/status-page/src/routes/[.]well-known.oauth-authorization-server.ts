import { createFileRoute } from '@tanstack/react-router';
import { handleAuthorizationServerMetadata } from '@/lib/auth/mcp-metadata.server';

export const Route = createFileRoute('/.well-known/oauth-authorization-server')({
  server: { handlers: { ANY: handleAuthorizationServerMetadata } },
});
