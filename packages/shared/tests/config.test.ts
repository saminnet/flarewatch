import { describe, expect, it } from 'vite-plus/test';
import { configIssues, parseSecretAlertEmails, parseSecretWebhooks } from '../src/config';
import type { JsonValue, PullMonitor, RuntimeConfig, Webhook } from '../src/types';

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

function createRuntimeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    monitors: [
      {
        id: 'api',
        name: 'API',
        method: 'GET',
        target: 'https://api.example.com/health',
      },
    ],
    ...overrides,
  };
}

/** Any monitor field, of any type, plus a misspelt one. */
type MonitorOverrides = { [K in keyof PullMonitor | 'expectdCodes']?: JsonValue | undefined };

function createConfigWithMonitor(monitor: MonitorOverrides) {
  return {
    monitors: [
      {
        id: 'api',
        name: 'API',
        method: 'GET',
        target: 'https://api.example.com/health',
        ...monitor,
      },
    ],
  };
}

const isValid = (value: unknown) => configIssues(value).length === 0;
const SPACES = 'cron fields must be separated by single spaces';

describe('config validation', () => {
  it.each(['UTC', 'Europe/Stockholm', 'Australia/Darwin', 'America/Los_Angeles'])(
    'accepts page timezone %s',
    (timezone) => {
      expect(configIssues(createRuntimeConfig({ statusPage: { timezone } }))).toEqual([]);
    },
  );
  it.each(['Europe/Stockholmm', '', 'GMT+2'])(
    'rejects unknown page timezone %s and names its value',
    (timezone) => {
      expect(configIssues(createRuntimeConfig({ statusPage: { timezone } }))).toEqual([
        'statusPage.timezone: Unknown page timezone: ' + timezone,
      ]);
    },
  );
  it('accepts every hub location hint and rejects invalid hub locations', () => {
    for (const hubLocation of [
      'wnam',
      'enam',
      'sam',
      'weur',
      'eeur',
      'apac',
      'apac-ne',
      'apac-se',
      'oc',
      'afr',
      'me',
    ]) {
      expect(configIssues({ monitors: [], hubLocation })).toEqual([]);
    }
    for (const hubLocation of ['SIN', 'eu', '', null, 1, {}]) {
      expect(configIssues({ monitors: [], hubLocation }).join()).toContain('hubLocation');
    }
  });
  it.each([[], [''], [1], '192.0.2.1', [null]].map((dnsExpected) => ({ dnsExpected })))(
    'rejects DNS expected values %j',
    ({ dnsExpected }) => {
      expect(
        configIssues(
          createConfigWithMonitor({ method: 'DNS', target: 'example.com', dnsExpected }),
        ),
      ).not.toEqual([]);
    },
  );

  it.each(['DNS', 'DOMAIN'])('rejects the remaining forbidden fields on %s', (method) => {
    const fields = {
      checkProxyFallback: false,
      headers: { Accept: 'text/plain' },
      body: '',
      sslCheckDaysBeforeExpiry: 0,
      sslIgnoreSelfSigned: false,
      pingProtocol: 'tcp',
      ...(method === 'DOMAIN' && {
        checkProxy: 'https://proxy.example',
        confirmVia: 'https://confirm.example',
        expectedCodes: [200],
        responseKeyword: 'ok',
        responseForbiddenKeyword: 'bad',
        responseHeaderEquals: { Server: 'x' },
        sslCheckEnabled: true,
      }),
    };
    for (const [field, value] of Object.entries(fields)) {
      expect(
        configIssues(
          createConfigWithMonitor({ method, target: 'example.com', [field]: value }),
        ).join(),
      ).toContain(`${field} is not supported by ${method}`);
    }
    if (method === 'DOMAIN') {
      expect(
        configIssues(
          createConfigWithMonitor({
            method,
            target: 'example.com',
            responseJsonPath: '$.ok',
            responseJsonValue: true,
          }),
        ).join(),
      ).toContain('responseJsonPath is not supported by DOMAIN');
      expect(
        configIssues(
          createConfigWithMonitor({ method, target: 'example.com', responseJsonValue: true }),
        ).join(),
      ).toContain('responseJsonValue is not supported by DOMAIN');
    }
  });
  it('accepts only domain expiry integers from 1 to 365', () => {
    const config = (domainExpiryDays: number) =>
      createConfigWithMonitor({ method: 'DOMAIN', target: 'example.com', domainExpiryDays });
    for (const days of [1, 30, 365]) expect(configIssues(config(days))).toEqual([]);
    for (const days of [-1, 0, 1.5, 366, Infinity, NaN])
      expect(configIssues(config(days)).join()).toContain(
        'domainExpiryDays must be an integer from 1 to 365',
      );
  });
  it('accepts summaryAfter from two to fifty and leaves it off when absent', () => {
    for (const summaryAfter of [2, 50])
      expect(configIssues({ monitors: [], notification: { summaryAfter } })).toEqual([]);
    for (const summaryAfter of [1, 51, 2.5])
      expect(configIssues({ monitors: [], notification: { summaryAfter } }).join()).toContain(
        'summaryAfter',
      );
  });
  it('accepts domain expiry settings and rejects invalid domain targets or windows', () => {
    expect(
      configIssues(
        createConfigWithMonitor({
          method: 'DOMAIN',
          target: 'example.co.uk',
          domainExpiryDays: 30,
        }),
      ),
    ).toEqual([]);
    for (const target of ['https://example.com', 'localhost', '-bad.com', 'example.com/path'])
      expect(configIssues(createConfigWithMonitor({ method: 'DOMAIN', target })).join()).toContain(
        'target',
      );
    expect(
      configIssues(
        createConfigWithMonitor({ method: 'DOMAIN', target: 'example.com', domainExpiryDays: -1 }),
      ).join(),
    ).toContain('domainExpiryDays');
  });
  it('validates DNS targets, record types, resolver URLs and HTTP field refusals', () => {
    for (const dnsRecordType of ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'CAA'])
      expect(
        configIssues(
          createConfigWithMonitor({ method: 'DNS', target: 'example.com', dnsRecordType }),
        ),
      ).toEqual([]);
    for (const field of [
      'checkProxy',
      'confirmVia',
      'expectedCodes',
      'responseKeyword',
      'responseForbiddenKeyword',
      'responseJsonPath',
      'responseJsonValue',
      'responseHeaderEquals',
      'sslCheckEnabled',
    ]) {
      expect(
        configIssues(
          createConfigWithMonitor({
            method: 'DNS',
            target: 'example.com',
            [field]:
              field === 'expectedCodes'
                ? [200]
                : field === 'responseHeaderEquals'
                  ? { Server: 'x' }
                  : field === 'sslCheckEnabled'
                    ? true
                    : field === 'responseJsonPath'
                      ? '$.ok'
                      : 'https://example.com',
          }),
        ).join(),
      ).toContain(field);
    }
    for (const overrides of [
      { target: 'https://example.com' },
      { dnsResolver: 'http://resolver.example/dns' },
      { dnsRecordType: 'PTR' },
    ])
      expect(
        configIssues(
          createConfigWithMonitor({ method: 'DNS', target: 'example.com', ...overrides }),
        ).length,
      ).toBeGreaterThan(0);
  });
  it('bounds downAfterChecks and refuses it on heartbeats', () => {
    for (const downAfterChecks of [1, 10])
      expect(configIssues(createConfigWithMonitor({ downAfterChecks }))).toEqual([]);
    for (const downAfterChecks of [0, 11, 1.5])
      expect(configIssues(createConfigWithMonitor({ downAfterChecks })).join()).toContain(
        'downAfterChecks',
      );
    expect(
      configIssues({
        monitors: [
          {
            id: 'job',
            name: 'Job',
            method: 'HEARTBEAT',
            periodSeconds: 60,
            graceSeconds: 0,
            downAfterChecks: 2,
          },
        ],
      }).join(),
    ).toContain('downAfterChecks');
  });
  it('bounds checkEveryMinutes and refuses it on heartbeats', () => {
    for (const checkEveryMinutes of [1, 1440]) {
      expect(configIssues(createConfigWithMonitor({ checkEveryMinutes }))).toEqual([]);
    }
    for (const checkEveryMinutes of [0, 1441, 1.5]) {
      expect(configIssues(createConfigWithMonitor({ checkEveryMinutes })).join()).toContain(
        'checkEveryMinutes',
      );
    }
    expect(
      configIssues({
        monitors: [
          {
            id: 'job',
            name: 'Job',
            method: 'HEARTBEAT',
            periodSeconds: 60,
            graceSeconds: 0,
            checkEveryMinutes: 1,
          },
        ],
      }).join(),
    ).toContain('checkEveryMinutes');
  });

  it('accepts every status page field', () => {
    const config = createRuntimeConfig({
      statusPage: {
        title: 'Status',
        visibility: 'private',
        links: [{ label: 'Home', link: 'https://example.com', highlight: true }],
        group: { APIs: ['api'] },
        favicon: '/favicon.png',
        logo: 'https://example.com/logo.svg',
        apiCorsOrigins: ['https://status.example.com'],
      },
    });

    expect(configIssues(config)).toEqual([]);
  });

  it('names an unknown status page field', () => {
    const issues = configIssues({ monitors: [], statusPage: { titel: 'x' } });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('titel');
  });

  it('rejects the removed theme, customCss, themeVars and poweredByUrl fields', () => {
    const issues = configIssues({
      monitors: [],
      statusPage: {
        theme: 'ocean',
        customCss: 'body { margin: 0; }',
        themeVars: '--ring: #fff;',
        poweredByUrl: 'https://example.com',
      },
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('theme');
    expect(issues[0]).toContain('customCss');
    expect(issues[0]).toContain('themeVars');
    expect(issues[0]).toContain('poweredByUrl');
  });

  it('rejects an SVG data image and accepts a PNG one', () => {
    const issues = configIssues(
      createRuntimeConfig({ statusPage: { favicon: 'data:image/svg+xml;base64,AAAA' } }),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('favicon');
    expect(
      configIssues(createRuntimeConfig({ statusPage: { logo: 'data:image/png;base64,AAAA' } })),
    ).toEqual([]);
  });

  it('accepts an https or path logo and rejects an http one, which the page cannot load', () => {
    const issues = configIssues(
      createRuntimeConfig({ statusPage: { logo: 'http://example.com/logo.png' } }),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain('logo');
    for (const logo of ['https://example.com/logo.png', '/logo.png']) {
      expect(configIssues(createRuntimeConfig({ statusPage: { logo } }))).toEqual([]);
    }
  });

  it('accepts string webhook options and rejects numeric values', () => {
    const config = createRuntimeConfig({
      notification: {
        webhook: {
          url: 'https://hooks.example.com/webhook',
          template: 'pushover',
          options: { token: 'app-token', user: 'user-key' },
        },
      },
    });

    expect(isValid(config)).toBe(true);
    expect(
      isValid({
        ...config,
        notification: {
          webhook: {
            url: 'https://hooks.example.com/webhook',
            template: 'pushover',
            options: { token: 123 },
          },
        },
      }),
    ).toBe(false);
  });

  it('rejects param and form webhook payloads that are not objects', () => {
    const configWithWebhookPayload = (
      payloadType: 'param' | 'json' | 'x-www-form-urlencoded',
      payload: JsonValue,
    ) =>
      createRuntimeConfig({
        notification: {
          webhook: { url: 'https://hooks.example.com', payloadType, payload },
        },
      });

    expect(isValid(configWithWebhookPayload('param', '$MSG'))).toBe(false);
    expect(isValid(configWithWebhookPayload('x-www-form-urlencoded', ['a', 'b']))).toBe(false);
    expect(isValid(configWithWebhookPayload('param', { msg: '$MSG' }))).toBe(true);
    expect(isValid(configWithWebhookPayload('json', 'plain text'))).toBe(true);
  });

  it('rejects a param or form webhook without a payload unless a template builds it', () => {
    const configWithWebhook = (webhook: Partial<Webhook>) =>
      createRuntimeConfig({
        notification: { webhook: { url: 'https://hooks.example.com', ...webhook } },
      });

    expect(isValid(configWithWebhook({ payloadType: 'param' }))).toBe(false);
    expect(
      isValid(configWithWebhook({ payloadType: 'x-www-form-urlencoded', payload: null })),
    ).toBe(false);
    expect(isValid(configWithWebhook({ payloadType: 'x-www-form-urlencoded' }))).toBe(false);
    expect(isValid(configWithWebhook({ payloadType: 'param', template: 'slack' }))).toBe(true);
    expect(
      isValid(configWithWebhook({ payloadType: 'x-www-form-urlencoded', payload: { m: '$MSG' } })),
    ).toBe(true);
  });

  it.each(HTTP_METHODS)('accepts %s with http and https URL targets', (method) => {
    for (const target of ['https://example.com/health', 'http://example.com/health']) {
      expect(isValid(createConfigWithMonitor({ method, target }))).toBe(true);
    }
  });

  it.each([
    [{ confirmVia: [] }, 'confirmVia must have 1 to 5 places'],
    [{ id: '' }, 'id must be a non-empty string'],
    [{ id: '__proto__' }, 'id cannot be __proto__'],
    [{ name: '' }, 'name must be a non-empty string'],
    [{ method: 42 }, 'method must be a string'],
    [{ target: undefined }, 'target must be a string'],
    [{ maxLatencyMs: 0 }, 'maxLatencyMs must be a positive integer'],
    [{ maxLatencyMs: -100 }, 'maxLatencyMs must be a positive integer'],
    [{ maxLatencyMs: 1.5 }, 'maxLatencyMs must be a positive integer'],
    [{ maxLatencyMs: '500' }, 'maxLatencyMs must be a positive integer'],
  ])('rejects a malformed monitor %j and names the rule', (overrides, rule) => {
    const config = createConfigWithMonitor(overrides);

    expect(configIssues(config).join('\n')).toContain(rule);
  });

  it.each(HTTP_METHODS)('rejects %s with a non-http(s) target', (method) => {
    const config = createConfigWithMonitor({ method, target: 'example.com:443' });

    expect(configIssues(config)).toContain(
      `monitor "api": ${method} target must be an http(s) URL`,
    );
  });

  it('rejects a target with a username and password', () => {
    const config = createConfigWithMonitor({ target: 'https://user:secret@example.com/' });

    expect(configIssues(config)).toEqual([
      'monitor "api": GET target must not hold a username or password, send them in headers',
    ]);
  });

  it.each([true, null, {}, ['a']])('names headers for the header value %j', (value) => {
    const config = createConfigWithMonitor({ headers: { 'X-Test': value } });

    expect(configIssues(config)).toEqual([
      'monitor "api": headers must map names to strings or numbers',
    ]);
  });

  it('rejects TCP_PING without a port', () => {
    const config = createConfigWithMonitor({ method: 'TCP_PING', target: 'example.com' });

    expect(configIssues(config)).toContain(
      'monitor "api": TCP_PING target must be host:port (e.g. "example.com:443")',
    );
  });

  it('rejects an unknown method', () => {
    const config = createConfigWithMonitor({ method: 'TRACE', target: 'https://example.com' });

    expect(configIssues(config)).toContain('monitor "api": unknown method "TRACE"');
  });

  it.each(['get', 'tcp_ping', 'heartbeat'])('rejects the lowercase method %s', (method) => {
    const config = createConfigWithMonitor({ method, target: 'https://example.com' });

    expect(configIssues(config)).toContain(
      `monitor "api": method must be uppercase: "${method.toUpperCase()}"`,
    );
  });

  it('accepts a boolean private flag, rejects others', () => {
    const monitor = createRuntimeConfig().monitors[0]!;

    expect(isValid({ monitors: [{ ...monitor, private: true }] })).toBe(true);
    expect(isValid({ monitors: [{ ...monitor, private: 'yes' }] })).toBe(false);
  });

  it('accepts a HEARTBEAT monitor at the inclusive limits', () => {
    const config = {
      monitors: [
        {
          id: 'backup_01-prod',
          name: 'Backup',
          method: 'HEARTBEAT',
          periodSeconds: 2_678_400,
          graceSeconds: 604_800,
        },
      ],
    };

    expect(isValid(config)).toBe(true);
  });

  it.each([
    [{ periodSeconds: 59 }, 'periodSeconds'],
    [{ periodSeconds: 2_678_401 }, 'periodSeconds'],
    [{ periodSeconds: 60.5 }, 'periodSeconds'],
    [{ graceSeconds: -1 }, 'graceSeconds'],
    [{ graceSeconds: 604_801 }, 'graceSeconds'],
    [{ graceSeconds: 0.5 }, 'graceSeconds'],
    [{ id: 'backup/01' }, 'HEARTBEAT id'],
    [{ id: 'a'.repeat(65) }, 'HEARTBEAT id'],
    [{ id: '__proto__' }, 'id cannot be __proto__'],
    [{ target: 'https://example.com' }, 'must not define target'],
    [{ checkProxy: 'https://proxy.example.com' }, 'must not define checkProxy'],
    [{ maxLatencyMs: 500 }, 'must not define maxLatencyMs'],
  ])('rejects an invalid HEARTBEAT monitor %j', (overrides, rule) => {
    const monitor = {
      id: 'backup',
      name: 'Backup',
      method: 'HEARTBEAT',
      periodSeconds: 60,
      graceSeconds: 0,
      ...overrides,
    };

    expect(configIssues({ monitors: [monitor] }).join('\n')).toContain(rule);
  });

  it('accepts a HEARTBEAT monitor on a cron schedule', () => {
    const monitor = {
      id: 'backup',
      name: 'Backup',
      method: 'HEARTBEAT',
      cron: '0 10 * * 3',
      timezone: 'America/Los_Angeles',
      graceSeconds: 86_400,
    };

    expect(configIssues({ monitors: [monitor] })).toEqual([]);
  });

  it('accepts a cron HEARTBEAT monitor without a timezone', () => {
    const monitor = {
      id: 'backup',
      name: 'Backup',
      method: 'HEARTBEAT',
      cron: '0 10 * * 3',
      graceSeconds: 0,
    };

    expect(configIssues({ monitors: [monitor] })).toEqual([]);
  });

  it.each([
    [{ cron: '0 10 * * 3' }, 'HEARTBEAT needs exactly one of periodSeconds or cron'],
    [{ periodSeconds: undefined }, 'HEARTBEAT needs exactly one of periodSeconds or cron'],
    [{ periodSeconds: undefined, cron: '0 0 10 * * 3' }, 'cron must have 5 fields'],
    [{ periodSeconds: undefined, cron: '0 0 30 2 *' }, 'cron never fires'],
    [{ periodSeconds: undefined, cron: '61 * * * *' }, 'cron is not a valid expression'],
    [
      { periodSeconds: undefined, cron: '0 10 * * 3', timezone: 'Mars/Base' },
      'timezone is not a valid IANA zone',
    ],
    [
      { periodSeconds: undefined, cron: '0 10 * * 3', timezone: '-05:00' },
      'timezone is not a valid IANA zone',
    ],
    [
      { periodSeconds: undefined, cron: '0 10 * * 3', timezone: '+02' },
      'timezone is not a valid IANA zone',
    ],
    [{ timezone: 'UTC' }, 'timezone needs cron'],
    [{ periodSeconds: undefined, cron: '0 10 * *' }, 'cron must have 5 fields'],
    [{ periodSeconds: undefined, cron: '' }, 'cron must have 5 fields'],
    [{ periodSeconds: undefined, cron: '@daily' }, 'cron must have 5 fields'],
    [
      { periodSeconds: undefined, cron: '0 10 * * 3', timezone: '' },
      'timezone is not a valid IANA zone',
    ],
    [{ periodSeconds: undefined, cron: ' 0 10 * * 3' }, SPACES],
    [{ periodSeconds: undefined, cron: '0 10 * * 3 ' }, SPACES],
    [{ periodSeconds: undefined, cron: '0  10 * * 3' }, SPACES],
    [{ periodSeconds: undefined, cron: '0\t10 * * 3' }, SPACES],
    [{ periodSeconds: undefined, cron: '0 10 * *\n3' }, SPACES],
  ])('rejects the HEARTBEAT schedule %j', (overrides, message) => {
    const monitor = {
      id: 'backup',
      name: 'Backup',
      method: 'HEARTBEAT',
      periodSeconds: 60,
      graceSeconds: 0,
      ...overrides,
    };

    expect(configIssues({ monitors: [monitor] })).toEqual([`monitor "backup": ${message}`]);
  });

  it('accepts every HEARTBEAT field', () => {
    const config = createRuntimeConfig({
      monitors: [
        ...createRuntimeConfig().monitors,
        {
          id: 'backup',
          name: 'Backup',
          method: 'HEARTBEAT',
          periodSeconds: 3600,
          graceSeconds: 300,
          private: true,
          dependsOn: ['api'],
          reminderEveryChecks: 30,
          link: 'https://backup.example.com',
          tooltip: 'Nightly database dump',
        },
      ],
    });

    expect(configIssues(config)).toEqual([]);
  });

  it('names a misspelt HEARTBEAT field', () => {
    const monitor = {
      id: 'backup',
      name: 'Backup',
      method: 'HEARTBEAT',
      periodSeconds: 3600,
      graceSeconds: 300,
      reminderEveryCheck: 30,
    };

    expect(configIssues({ monitors: [monitor] })).toEqual([
      'monitor "backup": unknown field "reminderEveryCheck"',
    ]);
  });

  it('rejects duplicate monitor ids', () => {
    const monitor = {
      id: 'duplicate',
      name: 'Duplicate',
      method: 'HEARTBEAT',
      periodSeconds: 60,
      graceSeconds: 0,
    };

    expect(configIssues({ monitors: [monitor, { ...monitor }] })).toContain(
      'monitor "duplicate": id must be unique',
    );
  });

  it('accepts every documented monitor field', () => {
    const config = createConfigWithMonitor({
      tooltip: 'Our API',
      hideLatencyChart: true,
      expectedCodes: [200, 204],
      timeout: 5000,
      headers: { Authorization: 'Bearer x', 'X-Retry': 2 },
      body: '{}',
      method: 'POST',
      responseKeyword: 'ok',
      responseForbiddenKeyword: 'error',
      responseJsonPath: '$.data[0].status',
      responseJsonValue: null,
      responseHeaderEquals: { 'Cache-Control': 'no-store' },
      checkProxy: 'https://proxy.example.com/check',
      checkProxyFallback: true,
      confirmVia: 'globalping://TOKEN?magic=fra',
      sslCheckEnabled: true,
      sslCheckDaysBeforeExpiry: 14,
      sslIgnoreSelfSigned: false,
      link: false,
      private: true,
    });

    expect(configIssues(config)).toEqual([]);
  });

  it('accepts confirmVia lists and a quorum', () => {
    expect(
      configIssues(
        createConfigWithMonitor({
          confirmVia: ['https://one.example/check', 'globalping://TOKEN?magic=fra'],
          confirmQuorum: 2,
        }),
      ),
    ).toEqual([]);
  });

  it.each([
    [{ confirmVia: [] }, 'confirmVia must have 1 to 5 places'],
    [
      { confirmVia: ['https://one.example/check', 'https://one.example/check'] },
      'confirmVia must not contain duplicates',
    ],
    [
      { checkProxy: 'https://one.example/check', confirmVia: ['https://one.example/check'] },
      'confirmVia must be another place than checkProxy',
    ],
    [
      { confirmVia: Array.from({ length: 6 }, (_, index) => `https://${index}.example/check`) },
      'confirmVia must have 1 to 5 places',
    ],
    [
      { confirmVia: ['https://one.example/check'], confirmQuorum: 2 },
      'confirmQuorum must not exceed the number of confirmVia places',
    ],
    [{ confirmQuorum: 1 }, 'confirmQuorum requires confirmVia'],
  ])('rejects invalid confirmer config %j', (overrides, message) => {
    expect(configIssues(createConfigWithMonitor(overrides)).join('\n')).toContain(message);
  });

  it.each([
    [{ expectdCodes: [200] }, 'unknown field "expectdCodes"'],
    [{ expectedCodes: [200, 'x'] }, 'expectedCodes must be an integer from 100 to 599'],
    [{ expectedCodes: [] }, 'expectedCodes must list at least one status code'],
    [{ responseKeyword: '' }, 'responseKeyword must be a non-empty string'],
    [{ responseForbiddenKeyword: '' }, 'responseForbiddenKeyword must be a non-empty string'],
    [{ responseHeaderEquals: {} }, 'responseHeaderEquals must name at least one header'],
    [{ responseHeaderEquals: { '': 'x' } }, 'responseHeaderEquals: bad header name'],
    [{ responseJsonPath: 'status', responseJsonValue: 'ok' }, 'responseJsonPath must be a path'],
    [{ responseJsonPath: '$.status' }, 'responseJsonPath and responseJsonValue go together'],
    [{ responseJsonValue: 'ok' }, 'responseJsonPath and responseJsonValue go together'],
    [
      { responseJsonPath: '$.a', responseJsonValue: { ok: true } },
      'responseJsonValue must be a string, number, boolean or null',
    ],
    [{ responseHeaderEquals: { 'Bad Name': 'x' } }, 'responseHeaderEquals: bad header name'],
    [{ responseHeaderEquals: { 'X-A': 1 } }, 'responseHeaderEquals values must be strings'],
    [
      { checkProxy: 'worker://local' },
      "checkProxy must be an http(s) URL, globalping://<token> or 'vpc'",
    ],
    [
      { checkProxy: 'globalping://' },
      "checkProxy must be an http(s) URL, globalping://<token> or 'vpc'",
    ],
    [{ checkProxy: 'vpc ' }, "checkProxy must be an http(s) URL, globalping://<token> or 'vpc'"],
    [{ pingProtocol: 'udp' }, "pingProtocol must be 'tcp' or 'icmp'"],
    [
      { confirmVia: 'worker://local' },
      "confirmVia must be an http(s) URL, globalping://<token> or 'vpc'",
    ],
    [
      { checkProxy: 'globalping://T?magic=fra', confirmVia: 'globalping://T?magic=fra' },
      'confirmVia must be another place than checkProxy',
    ],
    [{ checkProxy: 'vpc', confirmVia: 'vpc' }, 'confirmVia must be another place than checkProxy'],
  ])('rejects the monitor field %j and names the rule', (overrides, rule) => {
    expect(configIssues(createConfigWithMonitor(overrides)).join('\n')).toContain(rule);
  });

  it.each([
    { expectedCodes: [200] },
    { responseKeyword: 'x' },
    { responseForbiddenKeyword: 'x' },
    { responseHeaderEquals: { 'X-A': '' } },
    { checkProxy: 'vpc' },
    { confirmVia: 'vpc' },
  ])('accepts the shortest useful value %j', (overrides) => {
    expect(configIssues(createConfigWithMonitor(overrides))).toEqual([]);
  });

  it('never quotes a check location, which can hold a token', () => {
    const issues = configIssues(createConfigWithMonitor({ checkProxy: 'globalping:/TOKEN-1234' }));
    expect(issues).not.toEqual([]);
    expect(issues.join('\n')).not.toContain('TOKEN-1234');
  });

  describe('dependsOn', () => {
    const pull = (id: string, dependsOn?: unknown) => ({
      id,
      name: id,
      method: 'GET',
      target: `https://${id}.example.com`,
      ...(dependsOn !== undefined && { dependsOn }),
    });

    it('accepts a chain of dependencies, heartbeats included', () => {
      const job = {
        id: 'job',
        name: 'Job',
        method: 'HEARTBEAT',
        periodSeconds: 60,
        graceSeconds: 0,
        dependsOn: ['app'],
      };

      expect(configIssues({ monitors: [pull('gateway'), pull('app', ['gateway']), job] })).toEqual(
        [],
      );
    });

    it.each([
      [
        'a string',
        [pull('app', 'gateway'), pull('gateway')],
        'monitor "app": dependsOn must be a list of monitor ids',
      ],
      [
        'an unknown id',
        [pull('app', ['missing'])],
        'monitor "app": dependsOn: no monitor has id "missing"',
      ],
      ['itself', [pull('app', ['app'])], 'monitor "app": dependsOn cannot list the monitor itself'],
      [
        'a duplicate',
        [pull('app', ['gateway', 'gateway']), pull('gateway')],
        'monitor "app": dependsOn lists "gateway" twice',
      ],
      [
        'a loop',
        [pull('a', ['b']), pull('b', ['c']), pull('c', ['a'])],
        'monitor "a": dependsOn forms a loop: a → b → c → a',
      ],
    ])('rejects %s', (_case, monitors, issue) => {
      expect(configIssues({ monitors })).toContain(issue);
    });
  });

  describe('reminderEveryChecks', () => {
    const job = { id: 'job', name: 'Job', method: 'HEARTBEAT', periodSeconds: 60, graceSeconds: 0 };
    const api = { id: 'api', name: 'API', method: 'GET', target: 'https://api.example.com' };

    it('accepts 30 or more check runs on a check monitor and a heartbeat', () => {
      expect(
        configIssues({
          monitors: [
            { ...api, reminderEveryChecks: 30 },
            { ...job, reminderEveryChecks: 1440 },
          ],
        }),
      ).toEqual([]);
    });

    it.each([29, 0, 30.5, '60'])('rejects %j', (reminderEveryChecks) => {
      expect(configIssues({ monitors: [{ ...api, reminderEveryChecks }] })).toEqual([
        'monitor "api": reminderEveryChecks must be an integer of at least 30',
      ]);
    });
  });

  describe('timeZone', () => {
    it.each(['UTC', 'Europe/Helsinki', 'America/New_York'])('accepts %s', (timeZone) => {
      expect(configIssues(createRuntimeConfig({ notification: { timeZone } }))).toEqual([]);
    });

    it.each(['Europe/Helsinkii', 'Helsinki', 'GMT+2', ''])('rejects %s', (timeZone) => {
      expect(configIssues(createRuntimeConfig({ notification: { timeZone } }))).toEqual([
        'notification.timeZone: timeZone must be an IANA time zone name such as Europe/Helsinki',
      ]);
    });
  });

  describe('webhook monitors', () => {
    const monitors = [
      { id: 'api', name: 'API', method: 'GET', target: 'https://api.example.com' },
      { id: 'db', name: 'DB', method: 'TCP_PING', target: 'db.example.com:5432' },
    ];

    it('accepts ids of configured monitors, and an empty list', () => {
      expect(
        configIssues({
          monitors,
          notification: {
            webhook: [
              { url: 'https://a.example.com', monitors: ['api', 'db'] },
              { url: 'https://b.example.com', monitors: [] },
            ],
          },
        }),
      ).toEqual([]);
    });

    it.each([
      [
        'an unknown id in a list of webhooks',
        {
          webhook: [
            { url: 'https://a.example.com' },
            { url: 'https://b.example.com', monitors: ['api', 'web'] },
          ],
        },
        'notification.webhook.1.monitors: no monitor has id "web"',
      ],
      [
        'an unknown id in a single webhook',
        { webhook: { url: 'https://a.example.com', monitors: ['web'] } },
        'notification.webhook.monitors: no monitor has id "web"',
      ],
    ])('rejects %s', (_case, notification, issue) => {
      expect(configIssues({ monitors, notification })).toContain(issue);
    });

    // The webhook union reports any bad field as the whole webhook's.
    it.each([
      ['a string instead of a list', { url: 'https://a.example.com', monitors: 'api' }],
      ['a field webhooks do not have', { url: 'https://a.example.com', monitor: ['api'] }],
    ])('rejects %s', (_case, webhook) => {
      expect(configIssues({ monitors, notification: { webhook } })).toEqual([
        'notification.webhook: Invalid input',
      ]);
    });
  });

  describe('parseSecretWebhooks', () => {
    const ids = ['api', 'db'];

    it('keeps the monitors a webhook lists', () => {
      expect(
        parseSecretWebhooks(
          '[{"url": "https://a.example.com", "monitors": ["api"]}, {"url": "https://b.example.com", "monitors": []}]',
          ids,
        ),
      ).toEqual({
        webhooks: [
          { url: 'https://a.example.com', monitors: ['api'] },
          { url: 'https://b.example.com', monitors: [] },
        ],
        issues: [],
      });
    });

    it('ignores an unknown monitor id and keeps the rest of the webhook', () => {
      expect(
        parseSecretWebhooks(
          '{"url": "https://a.example.com", "monitors": ["web", "db", "T0SECRET", "cache"]}',
          ids,
        ),
      ).toEqual({
        webhooks: [{ url: 'https://a.example.com', monitors: ['db'] }],
        issues: ['webhook 1.monitors: 3 unknown monitor ids ignored'],
      });
    });

    it('ignores a field webhooks do not have and still alerts the webhook', () => {
      expect(
        parseSecretWebhooks(
          '[{"url": "https://a.example.com"}, {"url": "https://b.example.com", "monitor": ["db"]}]',
          ids,
        ),
      ).toEqual({
        webhooks: [{ url: 'https://a.example.com' }, { url: 'https://b.example.com' }],
        issues: ['webhook 2: 1 unknown field ignored'],
      });
    });

    it('drops a webhook whose monitors is not a list', () => {
      expect(
        parseSecretWebhooks('{"url": "https://a.example.com", "monitors": "db"}', ids),
      ).toEqual({
        webhooks: [],
        issues: ['webhook 1.monitors: monitors must be a list of monitor ids'],
      });
    });

    it('accepts includeFailureMessage on webhooks and rejects non-boolean values', () => {
      expect(
        parseSecretWebhooks(
          '[{"url": "https://a.example.com", "includeFailureMessage": true}, {"url": "https://b.example.com", "includeFailureMessage": false}]',
          ids,
        ),
      ).toEqual({
        webhooks: [
          { url: 'https://a.example.com', includeFailureMessage: true },
          { url: 'https://b.example.com', includeFailureMessage: false },
        ],
        issues: [],
      });

      expect(
        parseSecretWebhooks(
          '{"url": "https://a.example.com", "includeFailureMessage": "yes"}',
          ids,
        ),
      ).toEqual({
        webhooks: [],
        issues: ['webhook 1.includeFailureMessage: includeFailureMessage must be a boolean'],
      });
    });
  });

  describe('includeFailureMessage on webhook and email config', () => {
    const ids = ['api', 'db'];

    it('accepts boolean includeFailureMessage on webhook and email entries', () => {
      expect(
        configIssues({
          monitors: [],
          notification: {
            webhook: [
              { url: 'https://a.example.com', includeFailureMessage: true },
              { url: 'https://b.example.com', includeFailureMessage: false },
            ],
            email: [
              { from: 'alerts@example.com', to: 'a@example.com', includeFailureMessage: true },
              { from: 'alerts@example.com', to: 'b@example.com', includeFailureMessage: false },
            ],
          },
        }),
      ).toEqual([]);
    });

    it('rejects non-boolean includeFailureMessage on webhook and email entries', () => {
      expect(
        configIssues({
          monitors: [],
          notification: {
            webhook: { url: 'https://a.example.com', includeFailureMessage: 'yes' },
          },
        }),
      ).not.toEqual([]);
      expect(
        configIssues({
          monitors: [],
          notification: {
            email: { from: 'alerts@example.com', to: 'a@example.com', includeFailureMessage: 1 },
          },
        }),
      ).not.toEqual([]);
    });

    it('preserves includeFailureMessage in FLAREWATCH_ALERT_EMAILS and rejects non-booleans', () => {
      expect(
        parseSecretAlertEmails(
          JSON.stringify([
            { from: 'alerts@example.com', to: 'a@example.com', includeFailureMessage: true },
            { from: 'alerts@example.com', to: 'b@example.com', includeFailureMessage: false },
          ]),
          ids,
        ),
      ).toEqual({
        emails: [
          { from: 'alerts@example.com', to: 'a@example.com', includeFailureMessage: true },
          { from: 'alerts@example.com', to: 'b@example.com', includeFailureMessage: false },
        ],
        issues: [],
      });

      expect(
        parseSecretAlertEmails(
          JSON.stringify({
            from: 'alerts@example.com',
            to: 'a@example.com',
            includeFailureMessage: 'true',
          }),
          ids,
        ),
      ).toEqual({
        emails: [],
        issues: ['email 1.includeFailureMessage: includeFailureMessage must be a boolean'],
      });
    });
  });
});

describe('subscriber config', () => {
  it('accepts both subscriber providers and rejects an unknown provider', () => {
    for (const provider of ['resend', 'cloudflare'] as const)
      expect(
        isValid(
          createRuntimeConfig({
            statusPage: { subscribers: { from: 'status@example.com', provider } },
          }),
        ),
      ).toBe(true);
    expect(
      isValid({
        ...createRuntimeConfig(),
        statusPage: { subscribers: { from: 'status@example.com', provider: 'unknown' } },
      }),
    ).toBe(false);
  });
  it('accepts the optional caps and refuses invalid senders and non-positive caps', () => {
    expect(
      isValid(
        createRuntimeConfig({
          statusPage: { subscribers: { from: 'Status <status@example.com>' } },
        }),
      ),
    ).toBe(true);
    expect(
      isValid(
        createRuntimeConfig({
          statusPage: {
            subscribers: { from: 'status@example.com', dailySendCap: 90, maxSubscribers: 200 },
          },
        }),
      ),
    ).toBe(true);
    for (const subscribers of [
      { from: 'status@example.com\r\nBcc: victim@example.com' },
      { from: 'status@example.com', dailySendCap: 0 },
      { from: 'status@example.com', maxSubscribers: 0 },
      { from: 'status@example.com', dailySendCap: 1.5 },
    ])
      expect(isValid(createRuntimeConfig({ statusPage: { subscribers } }))).toBe(false);
  });
});
