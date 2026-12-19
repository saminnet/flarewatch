# Monitors

Monitors live in `packages/config/src/worker.ts`. [`worker.example.ts`](../packages/config/src/worker.example.ts) has a commented example of each kind.

## Websites and APIs

```ts
{
  id: 'api',
  name: 'API',
  method: 'GET',
  target: 'https://example.com/health',
  expectedCodes: [200],
  responseKeyword: 'ok',
  timeout: 10000,
  maxLatencyMs: 2000,
}
```

A check fails on another status code, when `responseKeyword` is missing from the first 1 MiB of the response, when `responseForbiddenKeyword` is in it, or after `timeout` milliseconds, at most 60000. `expectedCodes` must list at least one code, and each must be a whole number from 100 to 599. Neither keyword can be empty. `headers` and `body` go with the request.

`maxLatencyMs` marks a slow site. Set it to a whole number of milliseconds, at least 1. When the last check took longer than that, the page shows the monitor as degraded until a check comes in at or under it. It sends no alert, opens no incident and doesn't change uptime. A slow check taken while a maintenance window covered the monitor shows as up, even after the window ends.

To check more than a keyword:

```ts
{
  id: 'api',
  name: 'API',
  method: 'GET',
  target: 'https://example.com/health',
  responseHeaderEquals: { 'Content-Type': 'application/json' },
  responseJsonPath: '$.checks[0].status',
  responseJsonValue: 'pass',
}
```

- `responseHeaderEquals` lists headers the response must have, with exactly these values. List at least one. Header names ignore case; values don't. Names must be valid HTTP header names, so no spaces or colons, and values must be strings.
- `responseJsonPath` points into a JSON response, and the value there must equal `responseJsonValue`: the same string, number, `true`, `false` or `null`. `"3"` doesn't equal `3`. Paths use dots for keys and brackets for list items: `$.a.b[0].c`. `$` is the whole response. Set both fields or neither.

The check fails when the response isn't JSON, is 1 MiB or larger, or has nothing at the path. The error names the header or path, never what the response held, because errors show on the status page.

A field FlareWatch doesn't know, such as a misspelt `expectedCode`, fails the config. The same goes for heartbeats.

The monitor name links to its target on the status page, without the query string. A target can't hold a username and password. Send them in `headers`. Set `link: false` to hide the URL, or `link: 'https://...'` to link somewhere else.

## Check intervals

Set `checkEveryMinutes` on a check monitor to an integer from 1 to 1440. One minute is the fastest supported interval and the default for checks other than domain expiry. The minute cron spreads checks across slots using a stable hash of each monitor's ID. A skipped monitor records no result and keeps its status and incidents. Heartbeats refuse this setting.

`reminderEveryChecks` still counts minute check runs, including runs that skip the monitor.

Set `downAfterChecks` to an integer from 1 to 10 to require consecutive failed checks before opening an incident. The default is 1. A skipped run does not count. A successful check resets the streak. Until the threshold, the monitor stays up. The incident starts at the first failure in the streak. An open incident keeps the usual flap rules.

## TCP ports

```ts
{ id: 'db', name: 'Database', method: 'TCP_PING', target: 'db.example.com:5432' }
```

The Worker opens a TCP connection to the host and port. A connection is all it checks, so `expectedCodes`, the keyword and JSON settings, `responseHeaderEquals` and `sslCheckEnabled` fail a `TCP_PING` monitor's config.

## DNS records

```ts
{ id: 'dns', name: 'DNS', method: 'DNS', target: 'example.com', dnsRecordType: 'A', dnsExpected: ['192.0.2.1'] }
```

DNS checks query Cloudflare's [DoH JSON endpoint](https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/). `dnsRecordType` accepts `A`, `AAAA`, `CNAME`, `MX`, `TXT`, `NS` and `CAA`, and defaults to `A`. Without `dnsExpected`, at least one record of that type must exist. With it, every listed value must match the answer's text exactly. This includes quotes in TXT records and priorities in MX records.

Set `dnsResolver` to another HTTPS endpoint with the same JSON API. A DNS status other than NOERROR fails the check with its name, such as NXDOMAIN. HTTP errors, malformed replies and replies over 1 MiB fail too. DNS monitors refuse proxies, confirmation, HTTP request settings and HTTP assertions.

## Domain expiry

```ts
{ id: 'domain', name: 'Domain registration', method: 'DOMAIN', target: 'example.com', domainExpiryDays: 30 }
```

Use a registrable domain, such as `example.com` or `example.co.uk`. FlareWatch reads the TLD's service from the [IANA RDAP bootstrap file](https://www.iana.org/assignments/rdap-dns) and checks its expiration event. The default interval is 1440 minutes, with the same stable slots as other checks. Override it with `checkEveryMinutes`.

`domainExpiryDays` defaults to 30 and accepts an integer from 1 to 365. Inside the window, the monitor shows as degraded and sends one warning per expiry date, as certificate warnings do. An expired domain fails. A missing RDAP service, failed lookup, missing expiration event or invalid reply also fails, with the cause in the error. Bootstrap and RDAP responses are capped at 1 MiB. FlareWatch uses only HTTPS services and redirects. A TLD with only an HTTP service fails the check.

Each lookup reserves two subrequests. Redirects spend spare requests and stop at the run deadline. DOMAIN monitors use the RDAP service directly and refuse proxies, HTTP request settings and HTTP assertions.

## Private monitors

`private: true` keeps a monitor off the public page and the public API. It is still checked, saved and alerted. When you sign in, you see it with a Private badge.

## Dependencies

`dependsOn: ['proxy']` tells FlareWatch the monitor reaches its target through another one. While that one is down, this one doesn't alert. See [Alerts](alerts.md#dependencies).

To stop one network path from raising an outage, use [`confirmVia`](#confirm-from-a-second-place) instead.

## Reminders

`reminderEveryChecks: 60` sends a reminder every 60 check runs while the monitor stays down after its down alert. Checks run every minute, so that's about once an hour. The lowest you can set is 30. Leave it out and the monitor sends no reminders.

```ts
{ id: 'api', name: 'API', method: 'GET', target: 'https://example.com/health', reminderEveryChecks: 60 }
```

Each reminder says how long the monitor has been down and which reminder it is: reminder 1, reminder 2 and so on. It goes to the same channels as the down alert. No reminder goes out during a maintenance window that covers the monitor, while a monitor in its `dependsOn` is down, or while a flapping monitor is back up and waiting out its 15 minutes. A reminder that no channel accepts isn't sent again, and the next one keeps its number. When the outage reopens, the count starts over from its new down alert. Heartbeats take `reminderEveryChecks` too.

## Groups

Group monitors on the page in `packages/config/src/public.ts`:

```ts
group: { Websites: ['site', 'docs'], APIs: ['api'] },
```

## Heartbeats

A heartbeat watches a job that reports in, like a backup, a cron script or a CI pipeline. It goes down when the ping doesn't arrive in time, or when the job reports a failure.

```ts
{
  id: 'nightly-backup',
  name: 'Nightly backup',
  method: 'HEARTBEAT',
  periodSeconds: 86400, // how often the job runs
  graceSeconds: 3600, // how late it may be
}
```

Each heartbeat has a ping URL, `https://<your-status-page>/ping/<id>/<token>`. Signed in as the operator, you can copy it from the monitor's page. The token comes from the `HEARTBEAT_SECRET` secret. To compute it yourself:

```bash
printf 'v1:%s' "nightly-backup" \
  | openssl dgst -sha256 -hmac "$HEARTBEAT_SECRET" -binary \
  | openssl base64 -A | tr '+/' '-_' | tr -d '=' | cut -c1-32
```

| Route                                  | Means                                     |
| -------------------------------------- | ----------------------------------------- |
| `GET\|POST\|HEAD /ping/<id>/<token>`   | The job finished.                         |
| `GET\|POST /ping/<id>/<token>/start`   | The job started.                          |
| `POST /ping/<id>/<token>/fail`         | The job failed. The body is the message.  |
| `GET\|POST /ping/<id>/<token>/<0-255>` | The job exited with this code. 0 is fine. |

A failure ping's message, its first 200 characters, shows on the monitor's card for a signed-in operator. In individual operator alerts, a nonzero exit code follows the reason, as in `Reason: Job reported failure: exit 1`. A `/fail` body is left out by default because existing jobs may post diagnostic output not meant for shared chats or inboxes; set `includeFailureMessage: true` on a webhook or email destination (see [Heartbeat failure messages](alerts.md#heartbeat-failure-messages)) to include it. When included, alerts collapse the message to one line, and an empty or whitespace-only body leaves the generic reason. Individual reminders follow the same rules. Grouped summaries omit exit codes and failure messages. The status page keeps the generic `Job reported failure`, and subscriber emails never include the exit code or message.

Ping only on success:

```bash
./backup.sh && curl -fsS "https://status.example.com/ping/nightly-backup/<token>"
```

Or send the exit code, so a failure shows at the next check instead of after the grace period:

```bash
./backup.sh; curl -fsS "https://status.example.com/ping/nightly-backup/<token>/$?"
```

With systemd:

```ini
[Service]
Type=oneshot
ExecStartPre=/usr/bin/curl -fsS https://status.example.com/ping/nightly-backup/<token>/start
ExecStart=/usr/local/bin/backup.sh
ExecStopPost=/usr/bin/curl -fsS "https://status.example.com/ping/nightly-backup/<token>/${EXIT_STATUS}"
```

Pings are limited to 30 a minute per monitor, which stops a looping script. Jobs that run every minute are fine. Cloudflare counts pings in each of its locations, and only roughly, so a burst can get a few more through.

### Cron schedules

Set `cron` instead of `periodSeconds` when a job runs on a calendar schedule rather than a fixed interval. Choose one or the other, not both.

```ts
{
  id: 'weekly-report',
  name: 'Weekly report',
  method: 'HEARTBEAT',
  cron: '0 3 * * 0', // Sundays at 03:00
  timezone: 'America/New_York', // optional IANA time zone; defaults to UTC
  graceSeconds: 3600, // allow an hour for the job to start and finish
}
```

`cron` is a five-field expression (minute, hour, day of month, month, day of week), separated by single spaces with none at either end, in [croner's syntax](https://croner.56k.guru/usage/pattern/). Beyond plain cron it accepts `L` for the last day of the month (`0 9 L * *`), `5#2` for the second Friday (`0 9 * * 5#2`), `5L` for the last Friday (`0 9 * * 5L`), `?` as a wildcard (`0 9 ? * 1`), and month and day names (`0 9 * JAN MON`).

Use an IANA name such as `America/New_York` for `timezone`. It defaults to `UTC`. Numeric offsets such as `-05:00` are not valid. Only cron schedules accept a time zone.

After each success, FlareWatch expects the next success at the first matching time. **Include the job's runtime in `graceSeconds`.** The report above is due on Sunday at 03:00 local time. If it starts on time, it must finish by 04:00. With zero grace, a ping even one second past the due time is late.

A `/start` ping gives the job at least the full grace period to finish. If the report starts at 03:15, its deadline moves to 04:15. An early start never shortens the deadline. The status page shows the schedule, time zone and grace. Each missed run appears once, even if you change the grace period during an outage.

When both day of month and day of week are restricted, either one matches (classic cron behavior), so `0 10 1 * 1` runs on the 1st of the month and on every Monday.

Times follow the wall clock in `timezone`. When clocks go forward, a job set for a skipped time is due at the first time after the jump; when clocks go back, it is due once. An expression with a wildcard, step, range or list in the minute or hour is due at every matching time that exists.

An invalid `cron` or `timezone` fails the config, with a message saying why.

## Other regions and private networks

By default the Worker runs each check itself. `checkProxy` runs it somewhere else:

- `globalping://<token>?magic=fra&ipVersion=4` runs it from [Globalping](https://www.jsdelivr.com/globalping) probes in that location. `TCP_PING` monitors can then set `pingProtocol: 'icmp'`. Keep the token out of git.
- `https://your-proxy.example.com/check` sends it to [flarewatch-proxy](https://github.com/saminnet/flarewatch-proxy), which you run where it can reach your private network. Set the `FLAREWATCH_PROXY_TOKEN` secret to the proxy's token.
- `vpc` runs it through the Worker's `VPC` binding. See [Check a private network through Workers VPC](#check-a-private-network-through-workers-vpc) below.

When the proxy fails, the check fails. Set `checkProxyFallback: true` to fall back to a direct check. This applies to `vpc` too: the fallback then runs from the Worker itself, over the public internet.

### Check a private network through Workers VPC

Set `checkProxy: 'vpc'`, or `confirmVia: 'vpc'`, to check a target the Worker reaches through a [Workers VPC](https://developers.cloudflare.com/workers-vpc/) network: HTTP through the binding's `fetch`, `TCP_PING` through its `connect`. The check runs in the Worker and follows the same rules as a direct one, including redirects, keywords, headers and JSON. Workers VPC is in beta and free on every Workers plan.

You add the binding yourself. The committed `services/worker/wrangler.toml` has none, so a fork without a tunnel deploys it unchanged. Put this block in that file, with your tunnel's UUID:

```toml
[[vpc_networks]]
binding = "VPC"
tunnel_id = "550e8400-e29b-41d4-a716-446655440000"
remote = true
```

The tunnel needs a running `cloudflared` that can reach your target, and routes for its private addresses. `remote = true` lets `wrangler dev` use the real network. Deploy, then point a monitor at a private address:

```ts
{
  id: 'redis',
  name: 'Redis',
  method: 'TCP_PING',
  target: '10.0.1.50:6379',
  checkProxy: 'vpc',
}
```

A monitor set to `vpc` on a Worker without the binding fails every check with an error that says to add it. With `checkProxyFallback: true`, it runs the direct check instead and records that result.

Releases change `wrangler.toml` too. When a release touches the file, GitHub can't sync your fork and offers a pull request instead. Merge from a clone as [Update your fork](deploy.md#update-your-fork) describes, keep your `[[vpc_networks]]` block, and take the release's side everywhere else.

For certificate expiry, set `sslCheckEnabled: true` and `sslCheckDaysBeforeExpiry: 14`. This needs Globalping or a proxy, because the Worker can't see the certificate. `sslCheckDaysBeforeExpiry` must be a whole number from 0 to 3650.

A valid certificate inside this window marks the monitor as degraded, with its expiry date. FlareWatch sends one warning per monitor and expiry date. When no alert channel accepts it, FlareWatch tries again after 60 check runs, about an hour. A covering maintenance window pauses the alert. Renewal clears the warning, and the renewed certificate sends its own warning when it enters the window. Warnings open no incident and do not affect uptime. An expired or invalid certificate still fails the check.

FlareWatch sends a threshold of zero to flarewatch-proxy. flarewatch-proxy fails a valid certificate in its last 24 hours because it counts whole days. Globalping uses the exact expiry time.

After upgrading, the next successful check closes an incident caused only by the old certificate threshold. The incident stays in your history. If you need to undo a change, [keep the upgraded hub and schema](deploy.md#rolling-back-early-alert-storage).

Not every place can run every check:

| Setting                | From the Worker             | VPC binding    | Globalping                   | External proxy |
| ---------------------- | --------------------------- | -------------- | ---------------------------- | -------------- |
| `method`               | HTTP, TCP_PING, DNS, DOMAIN | HTTP, TCP_PING | GET, HEAD, OPTIONS, TCP_PING | HTTP, TCP_PING |
| `body`                 | yes                         | yes            | no                           | yes            |
| `sslCheckEnabled`      | no                          | no             | yes                          | yes            |
| `pingProtocol: 'icmp'` | no                          | no             | yes                          | no             |
| `responseHeaderEquals` | yes                         | yes            | no                           | 2.0.0 or later |
| `responseJsonPath`     | yes                         | yes            | yes                          | 2.0.0 or later |

A monitor that asks a place for something it can't do fails on every check, with an error that names the setting, such as `sslCheckEnabled is not supported by a direct check`. This counts the fallback too: `sslCheckEnabled` with `checkProxyFallback: true` fails, because the fallback runs from the Worker. The unit tests run the same rules on your config, so the deploy stops before such a monitor goes live.

`responseHeaderEquals` and `responseJsonPath` need flarewatch-proxy 2.0.0 or later. The unit tests can't see which version you run. An older proxy fails these checks with `Proxy is too old for header and JSON checks: update to flarewatch-proxy 2.0.0`. With `checkProxyFallback: true`, the Worker then runs the check itself.

For an external proxy check, the response time on the status page comes from the proxy's probe of the target. In the monitor Worker's `Proxy call timing` log, `targetLatencyMs` is that reported latency. `proxyCallMs` measures the Worker calling the proxy, including the proxy's work and the time to read its reply. A slow proxy call does not necessarily mean a slow target.

### Confirm from a second place

`confirmVia` names one to five places to check from, in the same formats as `checkProxy`. When a check fails, FlareWatch runs every confirmer the run can afford in parallel. The primary check counts as one down vote. By default, at least one confirmer must answer, and the monitor is down when down votes exceed half of all votes. Set `confirmQuorum` to require more confirmers to answer before the vote counts. If too few answer, the monitor stays down with the primary error and the note `(no confirmation available)`. A down vote keeps the primary error and adds `(confirmed elsewhere)`. A change of note alone, such as a confirmer that comes and goes, opens no new incident segment and sends no error-change alert. The incident keeps the note it had. When the run cannot afford enough confirmers to reach `confirmQuorum`, it starts none of them and keeps the requests for other monitors. A passing primary check costs nothing extra. With `checkProxyFallback`, FlareWatch tries the Worker first. Confirmation runs only if that check fails too and the run has time and subrequests left.

```ts
{
  id: 'site',
  name: 'Website',
  method: 'GET',
  target: 'https://example.com',
  confirmVia: [
    'https://your-proxy.example.com/check',
    'globalping://<token>?magic=fra',
  ],
  confirmQuorum: 2,
}
```

You can also set `confirmVia` to one string, as before. Each place must be different from `checkProxy` and from the other confirmers. A place that cannot be reached does not vote. The table above applies to every confirmer. A proxy older than 2.0.0 cannot confirm a failed header or JSON check.

The free plan allows a check run 50 subrequests. An HTTP, TCP or DNS check reserves one, a DOMAIN check two, and a Globalping check two plus one per extra poll. The hub and each alert channel need their own. When the checks due in a minute need more than that, the ones that don't fit skip that minute, as a monitor outside its slot does: no result, and its status and incidents stay as they are. The run logs which ones it skipped. Its starting point moves each minute, so the same checks don't miss every time. CI fails a config whose checks due every minute need more on their own, counting the webhooks and email channels in the config but not the ones in `FLAREWATCH_WEBHOOKS` or `FLAREWATCH_ALERT_EMAILS`. A confirmation, a `checkProxyFallback` check or an extra Globalping poll runs only while the run has some to spare. FlareWatch holds back up to one request per alert channel (capped so secret channels cannot starve scheduled checks). See [when alerts go out](alerts.md#when-alerts-go-out) for early delivery and [summary alerts](alerts.md#summary-alerts) for what happens when requests run low.

A site in the same Cloudflare zone as the monitor Worker also needs a proxy. Cloudflare sends a Worker's requests for its own zone straight to the origin, so a direct check gets a 503 even when the site is up.
