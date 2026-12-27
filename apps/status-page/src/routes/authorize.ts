import { createFileRoute } from '@tanstack/react-router';
import { handleAuthorize } from '@/lib/auth/mcp-sign-in.server';

export const Route = createFileRoute('/authorize')({
  server: { handlers: { ANY: handleAuthorize } },
});
