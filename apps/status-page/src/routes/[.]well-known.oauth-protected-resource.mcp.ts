import { createFileRoute } from '@tanstack/react-router';
import { handleProtectedResourceMetadata } from '@/lib/auth/mcp-metadata.server';

export const Route = createFileRoute('/.well-known/oauth-protected-resource/mcp')({
  server: { handlers: { ANY: handleProtectedResourceMetadata } },
});
