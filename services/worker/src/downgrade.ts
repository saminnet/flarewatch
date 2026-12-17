import { getHub, type Env } from './env';

// Wrangler requires the bound Durable Object class on the temporary entry point too.
export { MonitorHub } from './hub/monitor-hub';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/prepare-downgrade')
      return new Response(null, { status: 404 });
    await getHub(env).prepareReservationDowngrade();
    return new Response(null, { status: 204 });
  },
};
