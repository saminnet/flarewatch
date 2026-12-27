import { createFileRoute } from '@tanstack/react-router';
import { handleRevoke } from '@/lib/auth/mcp-sign-in.server';

export const Route = createFileRoute('/oauth/revoke')({
  server: { handlers: { ANY: handleRevoke } },
});
