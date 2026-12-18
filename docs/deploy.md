# Deploy

FlareWatch deploys from GitHub Actions into your own Cloudflare account. The first deploy takes about ten minutes.

## 1. Fork the repo

Fork [saminnet/flarewatch](https://github.com/saminnet/flarewatch). Your fork deploys from your GitHub account, with your secrets.

GitHub turns workflows off in a new fork. Open the fork's **Actions** tab and click **I understand my workflows, go ahead and enable them**. Nothing deploys until you do.

With the GitHub CLI:

```bash
gh repo fork saminnet/flarewatch --clone --default-branch-only
```

Then turn on workflows in the **Actions** tab.

## 2. Create a Cloudflare API token

In the Cloudflare dashboard, open **My Profile > API Tokens > Create Token > Custom token**. Scope it to the one account you deploy into and give it these permissions:

| Resource | Permission         | Level |
| -------- | ------------------ | ----- |
| Account  | Workers Scripts    | Edit  |
| Account  | Workers KV Storage | Edit  |
| Account  | Account Settings   | Read  |
| User     | User Details       | Read  |
| User     | Memberships        | Read  |

The **Edit Cloudflare Workers** template works too, scoped to your account. It grants a few extra Workers permissions.

Your account ID is under **Workers & Pages > Account details**.

## 3. Add secrets to your fork

In your fork, open **Settings > Secrets and variables > Actions**. Only the first two are required. The rest turn on optional features.

| Secret                        | What it's for                                                                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `CLOUDFLARE_ACCOUNT_ID`       | Required. Your account ID.                                                                                                                                                     |
| `CLOUDFLARE_API_TOKEN`        | Required. The token from step 2.                                                                                                                                               |
| `FLAREWATCH_ADMIN_BASIC_AUTH` | Signing in to your status page with a password.                                                                                                                                |
| `FLAREWATCH_AUTH_SECRET`      | [Signing in with a provider](status-page.md#sign-in-with-a-provider). At least 32 characters: `openssl rand -base64 32`.                                                       |
| `FLAREWATCH_OIDC_SECRETS`     | Your providers' client secrets, as JSON: `{"github": "..."}`.                                                                                                                  |
| `RESEND_API_KEY`              | [Email subscribers](status-page.md#email-subscribers). A Resend key for the default provider. Cloudflare Email Service needs no Resend key.                                    |
| `SUBSCRIBER_SECRET`           | Subscriber confirmation and unsubscribe links. At least 32 random characters: `openssl rand -base64 32`.                                                                       |
| `TURNSTILE_SECRET`            | Optional verification for the subscriber form. Set `TURNSTILE_SITE_KEY` in the status page's Wrangler vars too.                                                                |
| `HEARTBEAT_SECRET`            | [Heartbeat](monitors.md#heartbeats) ping URLs. At least 32 characters: `openssl rand -base64 32`.                                                                              |
| `FLAREWATCH_PROXY_TOKEN`      | A [check proxy](monitors.md#other-regions-and-private-networks).                                                                                                               |
| `FLAREWATCH_WEBHOOKS`         | [Alert webhooks](alerts.md) you keep out of git, as JSON.                                                                                                                      |
| `FLAREWATCH_ALERT_EMAILS`     | [Cloudflare Email alerts](alerts.md#cloudflare-email) you keep out of git, as JSON (also needs the `ALERT_EMAIL` `[[send_email]]` binding in `services/worker/wrangler.toml`). |

With the GitHub CLI, each command prompts for the value:

```bash
gh secret set CLOUDFLARE_ACCOUNT_ID --repo <you>/flarewatch
gh secret set CLOUDFLARE_API_TOKEN --repo <you>/flarewatch
```

Make the password secret from a username and password, and paste the whole output as the value:

```bash
vp run auth:secret -- <username> '<password>'
```

Each deploy copies the optional secrets onto the Workers. Removing one from GitHub doesn't remove it from the Worker. Delete it there by hand:

```bash
vp exec --filter status-page -- wrangler secret delete FLAREWATCH_ADMIN_BASIC_AUTH
```

## 4. Edit the config

- `packages/config/src/worker.ts`: [monitors](monitors.md) and [alerts](alerts.md).
- `packages/config/src/public.ts`: [page settings](status-page.md#page-settings).

The repo ships demo monitors, so a first deploy shows a working page. Replace them before you rely on the alerts.

### Cloudflare subscriber mail

For the second subscriber provider, set `pageConfig.subscribers.provider: 'cloudflare'` in `packages/config/src/public.ts`. Add this optional block to `services/worker/wrangler.toml`:

```toml
[[send_email]]
name = "SUBSCRIBER_EMAIL"
```

In JSON, use `"send_email": [{ "name": "SUBSCRIBER_EMAIL" }]`. Leave the block out for the default Free-plan deployment. Set `PUBLIC_ORIGIN` and the `SUBSCRIBER_SECRET` secret. Onboard the sending domain to Email Service and use a verified sender address.

Arbitrary recipients require Workers Paid: 3,000 emails per month are included, then $0.35 per 1,000. On Workers Free, Email Service sends only to verified destination addresses in your account, so public subscriber mail requires Workers Paid. See [Cloudflare pricing](https://developers.cloudflare.com/email-service/platform/pricing/).

The binding accepts plain message objects, without the legacy `cloudflare:email` class. Limits are 50 addresses across to/cc/bcc, 5 MiB per message, 16 KB of custom headers total and 2,048 bytes per header value. FlareWatch sends one message per recipient and records progress after each success. Cloudflare has no batch endpoint or idempotency key. A crash between send and progress write can double-send one message. Retries resume at the saved index without Resend's 23-hour ambiguity cutoff. The daily cap and backoff apply to both providers.

Cloudflare throws `Error` objects with codes. `E_RATE_LIMIT_EXCEEDED` retries with backoff, and `E_DAILY_LIMIT_EXCEEDED` waits until the next UTC day. `E_SENDER_NOT_VERIFIED` and `E_SENDER_DOMAIN_NOT_AVAILABLE` log permanent failures and drop the affected event, so fix the domain before enabling signup. See [subscriber setup](status-page.md#cloudflare-email-service) and the [Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/).

## 5. Push to main

The workflow runs the checks and tests. Follow it in the **Actions** tab, or with `gh run watch --repo <you>/flarewatch`. It then creates or reuses a KV namespace called `flarewatch-state` for sign-in sessions and deploys the monitor Worker, then the status page. The run summary shows the page URL, usually `https://flarewatch.<your-subdomain>.workers.dev`.

Secrets are uploaded right after each deploy, so sign-in can take a few seconds to work on the very first one.

## Custom domain

Uncomment the route in `apps/status-page/wrangler.jsonc` and set your domain. The API token then also needs **Zone > Workers Routes > Edit** for that zone. You can also attach the domain in the dashboard instead.

## Cost

FlareWatch can run on the Workers Free plan if your checks and traffic fit these limits:

| Limit                               | What uses it                                                       |
| ----------------------------------- | ------------------------------------------------------------------ |
| 100,000 Worker requests/day         | Page views, API calls and heartbeat pings.                         |
| 100,000 Durable Object requests/day | Check runs, alert writes, page and API reads, and pings.           |
| 5 million rows read/day             | Check runs, incident and alert processing, and uncached hub reads. |
| 100,000 rows written/day            | Check runs, incidents, alert outcomes, pings and edits.            |
| 1,000 KV writes/day                 | Sign-ins.                                                          |
| 5 cron triggers per account         | FlareWatch uses one.                                               |

The minute cron schedules 1,440 runs a day, not 1,440 hub requests. A run with eligible failures can make extra hub writes to start alerts early. Runs with callbacks reserve one extra subrequest to confirm queued changes. Row use depends on your monitors, outages and traffic. Check your Worker and Durable Object usage in the Cloudflare dashboard.

A visitor view stays cached for up to 20 seconds in memory and, on a custom domain, in each Cloudflare location. A view fetched before the main page's next refresh window expires by the start of that window. If the next run is late, a view fetched after the window opens can still stay cached for 20 seconds. Public response-time charts use a separate 30-second cache. Signed-in monitor status reads bypass the visitor cache. On `workers.dev`, only the memory cache helps.

Each server read of a cached visitor view checks the hub for operator edits. That costs one Durable Object request and a round trip, even on a hit. For example, 10,000 such reads use 10% of the daily free request limit. A matching revision needs no SQL reads or snapshot transfer. Concurrent reads in one isolate share the request. Link hovers and client navigation with fresh data add no request.

If the check fails or an older hub sends no revision, the page can reuse the visitor view only until its original deadline. An edit in another location can stay hidden until then.

See Cloudflare's [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/).

## Timing in Worker logs

In the monitor Worker's `Complete` log, compare `probeBatchMs` with `hubRecordRpcMs` to see whether the run spent its time on checks or the final hub call. When present, `firstFailedProbeToEarlyAttemptMs` measures time to the first early operator attempt, not to delivery. `deliveryWindowMs` covers the final operator sends.

The status page samples `Visitor snapshot timing` logs. The source tells you whether the read came from memory, the location cache, or the hub, or fell back after a failure. `runAgeMs` is measured from the recorded run's start, not from when its results became visible.

## Hub location

Cloudflare creates the hub near whatever first talks to it, and it stays there. If that was a check run in Singapore, a visitor view check from Europe waits on a hub round trip.

To pick the region, set `hubLocation` in `packages/config/src/worker.ts` before your first deploy, for example `hubLocation: 'weur'` for western Europe. Choose the region closest to most of your visitors. Cloudflare treats it as a hint, not a promise. It has no effect on a hub that already exists. Leave it out to let Cloudflare choose.

The values are `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `apac-ne`, `apac-se`, `oc`, `afr` and `me`.

## Update your fork

New releases land in [saminnet/flarewatch](https://github.com/saminnet/flarewatch). Read the [changelog](../CHANGELOG.md) for breaking changes before you update.

Most updates happen on GitHub. Open your fork, select **Sync fork**, then **Update branch**. With the GitHub CLI, `gh repo sync <you>/flarewatch` does the same.

Your config lives in `packages/config`, and releases change those files too. When a release changes the same part of a file as you did, GitHub can't sync and offers a pull request instead. Merge from a clone of your fork:

```bash
git remote add upstream https://github.com/saminnet/flarewatch.git
git fetch upstream
git switch main
git merge upstream/main
```

Git lists each file in conflict. In `worker.ts`, `public.ts` and `access.ts`, keep your monitors and settings, and make any config change the changelog asks for. In `services/worker/wrangler.toml`, keep your `[[vpc_networks]]` block, `[[send_email]]` block and `PUBLIC_ORIGIN` if you set them. In `apps/status-page/wrangler.jsonc`, take the release's version and put your [custom domain](#custom-domain) back if you set one. Take the release's side everywhere else. Commit the merge, then push to `main`.

Don't pick the option in the **Sync fork** menu that discards your commits, and don't run `gh repo sync --force`. Both throw away your config. Your secrets are safe either way: they live in the repo settings, not in git.

A push to `main` starts the deploy, as in step 5. If a sync on GitHub didn't start it, run **CI and Deploy** from the **Actions** tab, or `gh workflow run "CI and Deploy" --repo <you>/flarewatch`.

## Rolling back early alert storage

Upgrades are automatic. To undo a change, keep the current hub code and schema if you can. Don't roll the Worker back to 3.7.0. It can't read early alert reservations, even in separate rows.

Only use this procedure for a build that already reads `early:` rows but can't read inline markers. Try it on a copy first.

1. Pause scheduled and manual checks. Block other writers and let in-flight calls finish. Turning off cron does not stop subscriber alarms. Let the mail queue drain before deploying the temporary build. Match outstanding deliveries against receiver logs. If you can't account for a send, stop and keep the current version. Waiting for markers to expire isn't proof of delivery.
2. For the temporary build, set `main = "src/downgrade.ts"` and `crons = []` in `services/worker/wrangler.toml`. Keep the same Worker name and hub binding. Keep public routes, previews and `workers.dev` off. Deploy only the monitor Worker. Normal requests won't work during maintenance.
3. From a trusted Worker with the private service binding, call `await env.MONITOR_WORKER.fetch('https://internal/prepare-downgrade', { method: 'POST' })` once. Only this call checks incident history. It refuses unfinished checks, pending callbacks, queued subscriber mail and unconfirmed down alerts or expiry warnings. It moves replay markers to separate rows and verifies the export in one transaction.
4. Require a 204 response. If the call fails or you can't rule out new writes, stop and restore the current build. Otherwise deploy the separate-row reader before you resume checks. Restore the normal entry point and schedule. Leave migrations 20 and 21 in place.

### Conflicting early reservations

If you skip the export, an older Worker can leave a second copy of a reservation. The current hub removes identical copies. If the copies differ, it stops recording checks rather than guessing which alert was sent.

Pause checks and keep both copies. Compare the `early:` row and its entry in the `markers` column of `last_update` against the run logs and the receiver's delivery records. A timestamp alone can't tell you which copy to keep. Test the repair on a database copy first. Remove only the copy you can prove is stale, then verify the incident and delivery state before resuming. If the evidence is incomplete, leave both copies intact and keep checks paused.

## Upgrading from 1.x

3.0 can't read 1.x data. Update to 2.3.1 first and follow [its upgrade steps](https://github.com/saminnet/flarewatch/blob/v2.3.1/docs/deploy.md#upgrading-from-1x), which copy your history across. Then update to the latest release. The 3.0.0 entry in the [changelog](../CHANGELOG.md) has the git commands. If you skip that step, the deploy stops and says so.

## Uninstall

```bash
vp exec --filter worker -- wrangler delete flarewatch-worker
vp exec --filter status-page -- wrangler delete flarewatch
vp exec --filter worker -- wrangler kv namespace delete --namespace-id "<flarewatch-state-id>"
```

`wrangler kv namespace list` shows its ID. Uptime history lives in the monitor Worker's Durable Object. Afterwards, check the Durable Objects page in the Cloudflare dashboard and delete the namespace there if it's still listed.
