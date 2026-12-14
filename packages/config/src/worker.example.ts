/**
 * Copy this to worker.ts and customize.
 */

import type { WorkerConfig } from '@flarewatch/shared';

export const workerConfig: WorkerConfig = {
  // hubLocation: 'weur', // Placement hint for a new hub only. Existing hubs do not move.
  monitors: [
    // Monitor name links: HTTP/HTTPS targets auto-link by default. Use
    // `link: false` to disable, or `link: 'url'` to override.

    // Safe demo monitors (no secrets required)
    {
      id: 'demo_example',
      name: 'Example Domain (demo)',
      method: 'GET',
      target: 'https://example.com',
      expectedCodes: [200],
      responseKeyword: 'Example Domain',
      timeout: 10000,
    },

    {
      id: 'demo_cloudflare_trace',
      name: 'Cloudflare Trace (demo)',
      method: 'GET',
      target: 'https://cloudflare.com/cdn-cgi/trace',
      expectedCodes: [200],
      responseKeyword: 'colo=',
      timeout: 10000,
    },

    {
      id: 'demo_cloudflare_status',
      name: 'Cloudflare Status API (demo)',
      method: 'GET',
      target: 'https://www.cloudflarestatus.com/api/v2/status.json',
      expectedCodes: [200],
      responseKeyword: '"status"',
      timeout: 10000,
    },

    // GlobalPing checks (distributed probes worldwide)
    // Requires a token from https://www.jsdelivr.com/globalping
    // Treat the token as a secret and do not commit it to git.
    // Format: globalping://TOKEN?magic=LOCATION&ipVersion=4
    //
    // {
    //   id: 'global-check',
    //   name: 'Global Check',
    //   method: 'GET',
    //   target: 'https://example.com',
    //   checkProxy: 'globalping://YOUR_GLOBALPING_TOKEN?magic=fra&ipVersion=4',
    // },

    // Check again from your own flarewatch-proxy before an outage opens
    // {
    //   id: 'site',
    //   name: 'Website',
    //   method: 'GET',
    //   target: 'https://example.com',
    //   confirmVia: ['https://your-proxy.example.com/check', 'globalping://TOKEN?magic=fra'],
    //   confirmQuorum: 2,
    // },

    // TCP port check (runs from the Worker; a proxy is only needed for private networks)
    // {
    //   id: 'database',
    //   name: 'Database',
    //   method: 'TCP_PING',
    //   target: 'db.internal:5432',
    //   checkProxy: 'https://your-proxy.example.com/check',
    //   checkProxyFallback: true, // Optional: try a direct check if the proxy fails
    //   link: 'https://status.example.com/database', // Custom link for non-HTTP targets
    // },

    // Internal service (disable public link)
    // {
    //   id: 'internal-api',
    //   name: 'Internal API',
    //   method: 'GET',
    //   target: 'https://api.internal.example.com/health',
    //   link: false, // Don't expose internal URL to status page visitors
    // },

    // Behind another monitor: no alert of its own while 'internal-api' is down,
    // and the API's alert lists it under "Also down"
    // {
    //   id: 'reports',
    //   name: 'Reports',
    //   method: 'GET',
    //   target: 'https://reports.internal.example.com/health',
    //   dependsOn: ['internal-api'],
    // },

    // Private monitor (checked and alerted like any other, but hidden from
    // the public page and public API; visible once you sign in)
    // {
    //   id: 'private-database',
    //   name: 'Database (private)',
    //   method: 'TCP_PING',
    //   target: 'db.internal.example.com:5432',
    //   private: true,
    //   checkProxy: 'https://your-proxy.example.com/check',
    // },

    // Scheduled job heartbeat (ping route and token are configured separately)
    // {
    //   id: 'nightly-backup',
    //   name: 'Nightly backup',
    //   method: 'HEARTBEAT',
    //   periodSeconds: 86400,
    //   graceSeconds: 3600,
    // },

    // Cron-scheduled heartbeat (5-field cron expression; timezone defaults to UTC)
    // {
    //   id: 'weekly-report',
    //   name: 'Weekly report',
    //   method: 'HEARTBEAT',
    //   cron: '0 3 * * 0',
    //   timezone: 'America/New_York',
    //   graceSeconds: 86400,
    // },

    // Header and JSON assertions, latency degradation, custom interval, streak and reminders
    // {
    //   id: 'api-health',
    //   name: 'API Health',
    //   method: 'GET',
    //   target: 'https://api.example.com/health',
    //   responseHeaderEquals: { 'Content-Type': 'application/json' },
    //   responseJsonPath: '$.checks[0].status',
    //   responseJsonValue: 'pass',
    //   maxLatencyMs: 2000,
    //   checkEveryMinutes: 5,
    //   downAfterChecks: 2,
    //   reminderEveryChecks: 60,
    // },

    // DNS record check (over DNS-over-HTTPS)
    // {
    //   id: 'dns',
    //   name: 'DNS',
    //   method: 'DNS',
    //   target: 'example.com',
    //   dnsRecordType: 'A',
    //   dnsExpected: ['192.0.2.1'],
    // },

    // Domain registration expiry check (over RDAP, once a day by default)
    // {
    //   id: 'domain',
    //   name: 'Domain registration',
    //   method: 'DOMAIN',
    //   target: 'example.com',
    //   domainExpiryDays: 30,
    // },

    // Private network check through Workers VPC (add [[vpc_networks]] in services/worker/wrangler.toml)
    // {
    //   id: 'redis',
    //   name: 'Redis',
    //   method: 'TCP_PING',
    //   target: '10.0.1.50:6379',
    //   checkProxy: 'vpc',
    // },

    // SSL certificate monitoring (requires a check proxy)
    // {
    //   id: 'ssl-check',
    //   name: 'SSL Certificate',
    //   method: 'GET',
    //   target: 'https://example.com',
    //   sslCheckEnabled: true,
    //   sslCheckDaysBeforeExpiry: 14,
    //   checkProxy: 'https://your-proxy.example.com/check', // No checkProxyFallback: the Worker can't see the certificate
    // },
  ],

  // Notifications (optional)
  // Never commit real webhook URLs/tokens into a public repo. Put them in the
  // FLAREWATCH_WEBHOOKS secret instead: see docs/alerts.md.
  //
  // notification: {
  //   // Single webhook (templates)
  //   webhook: {
  //     url: 'https://api.telegram.org/bot<TOKEN>/sendMessage?chat_id=<CHAT_ID>',
  //     template: 'telegram', // 'slack', 'discord', 'telegram', 'ntfy', or 'text'
  //     // includeFailureMessage: true, // Include heartbeat /fail messages in individual alerts
  //   },
  //
  //   // Multiple webhooks
  //   // webhook: [
  //   //   { url: 'https://hooks.slack.com/services/...', template: 'slack' },
  //   //   { url: 'https://discord.com/api/webhooks/...', template: 'discord' },
  //   //   // ntfy: on the public ntfy.sh server the topic name is the only secret,
  //   //   // so use a long random topic. Self-hosted servers with auth work too:
  //   //   // add an Authorization header via `headers`.
  //   //   { url: 'https://ntfy.sh/<long-random-topic>', template: 'ntfy' },
  //   // ],
  //
  //   // Custom webhook with $MSG placeholder
  //   // webhook: {
  //   //   url: 'https://example.com/webhook',
  //   //   payloadType: 'json',
  //   //   payload: { message: '$MSG', channel: '#alerts' },
  //   // },
  //
  //   timeZone: 'UTC',
  //   gracePeriod: 3, // Minutes before sending notification (avoid flapping)
  //   summaryAfter: 5, // Combine 5 or more alerts routed to one webhook into a summary message
  // },

  // Callbacks (optional, for advanced use)
  // callbacks: {
  //   onStatusChange: async (env, monitor, isUp, timeIncidentStart, timeNow, reason) => {
  //     console.log({ env, monitor: monitor.id, isUp, timeIncidentStart, timeNow, reason });
  //   },
  //   onIncident: async (env, monitor, timeIncidentStart, timeNow, reason) => {
  //     console.log({ env, monitor: monitor.id, timeIncidentStart, timeNow, reason });
  //   },
  // },
};
