import { createFileRoute } from '@tanstack/react-router';
import { handleRegister } from '@/lib/auth/mcp-sign-in.server';

export const Route = createFileRoute('/oauth/register')({
  server: { handlers: { ANY: handleRegister } },
});
