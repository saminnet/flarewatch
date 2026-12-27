import { authMiddlewareServer } from '@/server/auth-middleware';

export type RouteHandler = (ctx: { request: Request }) => Response | Promise<Response>;

/** Runs a server route's handler behind the auth middleware, as a real request would. */
export async function sendToRoute(
  route: { options: unknown },
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const request = new Request(`https://status.test${path}`, init);
  const options = route.options as { server?: { handlers?: Record<string, RouteHandler> } };
  const handlers = options.server?.handlers;
  const handler = handlers?.[request.method] ?? handlers?.ANY;
  if (!handler) throw new Error(`Missing ${request.method} handler for ${path}`);
  const response = await authMiddlewareServer({
    request,
    pathname: new URL(request.url).pathname,
    next: async () => handler({ request }),
  } as never);
  if (!(response instanceof Response)) throw new Error('Expected HTTP response');
  return response;
}
