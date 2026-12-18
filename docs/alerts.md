# Alerts

FlareWatch sends a message when a monitor goes down and again when it comes back up. Set the channels in `notification.webhook` in `packages/config/src/worker.ts`. Each entry needs a `url`. Give it a `template` and FlareWatch writes the message for you, or write the payload yourself as in [Anything else](#anything-else).

```ts
notification: {
  webhook: [
    { url: 'https://hooks.slack.com/services/...', template: 'slack' },
    {
      url: 'https://api.pushover.net/1/messages.json',
      template: 'pushover',
      options: { token: 'app-token', user: 'user-key' },
    },
  ],
},
```

Webhook URLs usually contain a secret, and a fork of a public repo is public too. To keep them out of git, put them in the `FLAREWATCH_WEBHOOKS` [GitHub secret](deploy.md#3-add-secrets-to-your-fork) instead, as JSON in the same shape:

```json
[{ "url": "https://hooks.slack.com/services/...", "template": "slack" }]
```

Each deploy copies the secret to the monitor Worker. It alerts these webhooks as well as the ones in `worker.ts`. Tokens in `headers` or `options` can go in the secret too. The Worker skips a broken entry and logs why. The others still alert. If an entry has a `timeout` out of range, the Worker uses the default timeout. The entry still alerts. The same goes for a field the Worker doesn't know: the Worker logs it, ignores it and still alerts the entry. The Worker removes a monitor ID in `monitors` that isn't in your config and logs how many it removed. If none of the listed IDs remain, the entry gets no alerts.

A monitor in an active [maintenance window](status-page.md#maintenance) sends no down alert. If it's still down when the window ends, it alerts then. An outage that alerted before the window still sends its recovery.

## Routing

By default every channel gets every monitor's alerts. Give a channel `monitors` to send it only those monitors' alerts:

```ts
webhook: [
  { url: 'https://hooks.slack.com/services/...', template: 'slack' },
  { url: 'https://ntfy.sh/db-team-topic', template: 'ntfy', monitors: ['db', 'backup'] },
],
```

Here Slack gets everything and ntfy gets only `db` and `backup`. An empty list sends a channel nothing. The config check rejects an ID that isn't one of your monitors. A monitor that no channel takes doesn't alert at all. `skipNotificationIds` wins over `monitors`: a skipped monitor sends nothing, even to a channel that lists it.

## Heartbeat failure messages

When a [heartbeat monitor](monitors.md#heartbeats) reports a nonzero exit code, individual webhook and email alerts show `Job reported failure: exit <code>`. When a job posts a message body to `/fail`, destinations show the generic `Job reported failure` by default because existing jobs may send diagnostic output not meant for shared chats or inboxes.

Set `includeFailureMessage: true` on a webhook or email destination (including entries in `FLAREWATCH_WEBHOOKS` and `FLAREWATCH_ALERT_EMAILS`) to include `/fail` message bodies for that destination:

```ts
notification: {
  webhook: [
    { url: 'https://hooks.slack.com/services/...', template: 'slack' },
    { url: 'https://ntfy.sh/ops-private-topic', template: 'ntfy', includeFailureMessage: true },
  ],
  email: {
    from: 'alerts@example.com',
    to: 'ops@example.com',
    includeFailureMessage: true,
  },
}
```

In this example, Slack keeps the generic `Job reported failure`, while ntfy and the email address receive `Job reported failure: <message>`, collapsed to one line.

Grouped summaries omit heartbeat exit codes and failure messages, even for destinations that opt in.

## When alerts go out

On a scheduled run, FlareWatch can save an eligible failure and start its alert before unrelated checks finish. For example, a failed API health check can alert while a slow DNS check is still running. The check must have finished, including any fallback and confirmation. Routing, maintenance, `downAfterChecks` and grace periods still apply.

Monitors with `dependsOn` and the monitors they depend on wait for the full run. Heartbeats, recoveries and expiry warnings also wait for the full run. The first run triggered by the status page and runs with `notification.summaryAfter` set do not send early.

An early batch needs spare [subrequests](monitors.md#confirm-from-a-second-place) for the hub write and all its operator routes. FlareWatch protects room for the remaining probes and final alerts, and limits early writes to two batches per run. It holds a batch for final delivery if it cannot release it to every route together. A running check that can still use Globalping also blocks early delivery until it finishes.

Up to four operator destinations can send at once per run, fewer while probes need connections. Sends to the same destination run one at a time. Webhooks share a destination when their normalized origin and path match, even if their query strings differ. Email addresses match without regard to case. Within an early batch, alerts follow monitor config order. At each destination, early batches follow the order the hub saved them, ahead of alerts from the final write. There is no shared delivery order across destinations or runs. A triggered run that is short on requests sends in channel config order, skipping sends that no longer fit its deadline.

## Summary alerts

Set `notification.summaryAfter` to an integer from 2 to 50 to combine a busy run's alerts. FlareWatch waits for all checks to finish, then counts alerts after routing them to each webhook or email channel. At or above the threshold, that channel gets one message listing its alerts. Below the threshold, it gets individual messages if the run has room. With or without `summaryAfter`, the final delivery can group overflow alerts into one summary for a channel if a request is still available.

Summaries group down, recovered, still down, reminders and expiry warnings. Webhook summaries use the template's existing message or reason text, with no new payload fields. The title names FlareWatch and the alert count. The target field is empty and the duration is zero.

A summary costs one subrequest per channel. If the channel accepts it, every listed alert counts as delivered. If it refuses the summary, for example because it is over the channel's message limit, the [usual retry rules](#retries-and-deferred-alerts) apply to each alert.

## Dependencies

Some monitors reach their target through something else, like a reverse proxy, a VPN or one server that runs several apps. When that goes down, every monitor behind it fails too. Put it in `dependsOn` and you get one alert, not one per monitor:

```ts
{ id: 'proxy', name: 'Reverse proxy', method: 'GET', target: 'https://proxy.example.com/health' },
{ id: 'app', name: 'App', method: 'GET', target: 'https://app.example.com', dependsOn: ['proxy'] },
{ id: 'wiki', name: 'Wiki', method: 'GET', target: 'https://wiki.example.com', dependsOn: ['proxy'] },
```

- While the proxy is down, App and Wiki don't alert. The proxy's alert ends with `Also down: App, Wiki`, naming the ones already down when it goes out. A long list ends with "and N more".
- A monitor with `dependsOn` waits one extra check, about a minute, before its first alert. So an app that fails a minute before its proxy is still covered.
- When the proxy is back, anything still down behind it alerts on its own.
- A monitor that already sent a down alert still sends its recovery, even while the proxy is down.
- The status page and History show every monitor as it is. Only alerts change.
- This holds across channels. A channel whose `monitors` lists App but not the proxy gets nothing while the proxy is down, because App's alert is held back and the proxy's goes to other channels. Add the proxy to that channel's `monitors` too.

Dependencies can have their own dependencies, and heartbeats can use `dependsOn` too. The config check rejects unknown ids and loops.

A monitor that fails again within 15 minutes of recovering reopens the same outage, so a flapping target doesn't fill History. It sends a new down alert once it has been down for the whole grace period again. A reopened outage ends only after the monitor has stayed up for 15 minutes. Its recovery alert goes out then, and the outage counts as ending when the monitor came back up.

## Retries and deferred alerts

If no channel accepts a down alert, FlareWatch tries again on later runs while the outage is still eligible. It stops after 10 failed attempts. A run that cannot attempt the alert within its request limit or deadline does not count as a try. A refused expiry warning waits 60 check runs, about an hour, before another attempt, and only retries while the certificate or domain stays inside its window.

If a run stops before confirming a down alert or expiry warning, another run can take over after 20 minutes. If the monitor has recovered by then, FlareWatch sends one recovery instead of saying the monitor is down. It uses the original start and end times. This message takes the place of the missing down alert and shares its retry limit.

A receiver can accept a request just before the run stops. Each webhook entry gets its own `Idempotency-Key` unless you supply one. Matrix retries reuse the transaction ID. Receivers that ignore the key can act twice. Reordering entries or regrouping alerts into a summary can change the key and repeat a notification. Email bindings cannot deduplicate operator alerts.

If Resend reports that a down alert's key belongs to a different message (`409 invalid_idempotent_request`), FlareWatch retries once if the run has time and a spare request. The retry gets a new key. After an interruption, the same message gets the same retry key. You can get both emails if Resend accepted the first one. FlareWatch never counts a conflict as acceptance or replaces a key you supply.

FlareWatch confirms operator alerts before it calls your callbacks. It queues status and error changes in order and confirms them after the calls finish. A crash can replay earlier calls in the batch, so make callbacks safe to repeat. Routine checks of a monitor that's still down call `onIncident` without queuing a retry. FlareWatch logs a thrown callback error and continues.

Ordinary recoveries, error changes and [reminders](monitors.md#reminders) do not retry after an attempt. A recovery or error change that the run could not attempt can wait for a later run. So can the recovery of an outage that ends while its down alert is still going out. FlareWatch drops a waiting recovery if the monitor goes down again first, stops alerting, or loses all its channels. An outage sends at most 5 error changes, and 5 more each time it reopens. An error change that no channel accepts doesn't count toward the 5.

Acknowledging an open incident stops its reminders. Its recovery alert names the responder, using the signed-in provider's name or `operator` for a password sign-in. Every notification template includes this name.

Except for the interrupted delivery above, a recovery alert only follows a down alert that went out. If you remove every channel while a monitor is down, its recovery goes unannounced.

## Cloudflare Email

Send operator alerts directly through Cloudflare Email Service, with no third-party provider. On the Workers Free plan, sending to verified destination addresses in your Cloudflare account is free.

1. Onboard your sending domain to Cloudflare Email Service and verify each recipient address under **Email Routing > Destination Addresses**.
2. Add this binding to `services/worker/wrangler.toml`:

```toml
[[send_email]]
name = "ALERT_EMAIL"
```

3. Set `notification.email` in `packages/config/src/worker.ts`:

```ts
notification: {
  email: {
    from: 'alerts@example.com',
    to: 'you@example.com',
    // monitors: ['api', 'db'], // optional, same routing rules as webhooks
    // includeFailureMessage: true, // optional, include heartbeat /fail message bodies
  },
},
```

To keep addresses out of a public fork, put them in the `FLAREWATCH_ALERT_EMAILS` [GitHub secret](deploy.md#3-add-secrets-to-your-fork) as JSON instead:

```json
[{ "from": "alerts@example.com", "to": "you@example.com" }]
```

Pass a list of entries to alert multiple addresses or route different monitors to each one. Each entry sends one message per alert (or one summary when `summaryAfter` triggers) and counts as one alert channel in the check run's subrequest budget.

## Channels

| Template                   | URL                                                                                                | Also needs                                                               |
| -------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `slack`                    | Incoming webhook URL                                                                               |                                                                          |
| `discord`                  | Webhook URL                                                                                        |                                                                          |
| `telegram`                 | `https://api.telegram.org/bot<token>/sendMessage?chat_id=<chat-id>`                                |                                                                          |
| `ntfy`                     | Topic URL, like `https://ntfy.sh/<long-random-topic>`                                              | An `Authorization` header on private servers                             |
| `teams`                    | Incoming webhook URL of a channel                                                                  |                                                                          |
| `googlechat`               | Incoming webhook URL of a space                                                                    |                                                                          |
| `matrix`                   | `https://<homeserver>/_matrix/client/v3/rooms/<room-id>/send/m.room.message/?access_token=<token>` |                                                                          |
| `pushover`                 | `https://api.pushover.net/1/messages.json`                                                         | `options.token`, `options.user`                                          |
| `gotify`                   | `https://<gotify-host>/message?token=<app-token>`                                                  |                                                                          |
| `zulip`                    | `https://<bot-email>:<bot-api-key>@<zulip-host>/api/v1/messages`                                   | `options.to`, `options.topic`                                            |
| `resend` (email)           | `https://api.resend.com/emails`                                                                    | `Authorization: Bearer <key>` in `headers`, `options.from`, `options.to` |
| `mattermost`, `rocketchat` | Incoming webhook URL                                                                               |                                                                          |
| `text`                     | Any URL that takes a plain text body                                                               |                                                                          |

## Anything else

Leave out `template` and write the payload yourself. `$MSG` is replaced with the message. This reaches Signal, WhatsApp or SMS through a gateway such as CallMeBot or Twilio.

```ts
{
  url: 'https://example.com/webhook',
  payloadType: 'json',
  payload: { text: '$MSG', channel: '#alerts' },
}
```

`payloadType` can also be `'param'` (query string) or `'x-www-form-urlencoded'`. Both send the fields of `payload`, so it must be an object.

## Settings

| Setting                       | Does                                                                                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `gracePeriod`                 | Minutes a check monitor stays down before the alert goes out. Heartbeats use their own `graceSeconds`.                |
| `timeZone`                    | Time zone for times in messages, an IANA name such as `Europe/Helsinki`. Defaults to UTC.                             |
| `skipNotificationIds`         | Monitor IDs that never alert.                                                                                         |
| `skipErrorChangeNotification` | Don't alert again when a down monitor's error changes.                                                                |
| `reminderEveryChecks`         | Set on a monitor, not here. Check runs between reminders while it stays down. See [Reminders](monitors.md#reminders). |
