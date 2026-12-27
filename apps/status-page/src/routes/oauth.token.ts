import { createFileRoute } from '@tanstack/react-router';
import { handleToken } from '@/lib/auth/mcp-sign-in.server';

export const Route = createFileRoute('/oauth/token')({
  server: { handlers: { ANY: handleToken } },
});
