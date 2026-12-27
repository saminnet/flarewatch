import { expect } from 'vite-plus/test';
import { pageConfig } from '@flarewatch/config';
import { workerConfig } from '@flarewatch/config/worker';
import type { HubView } from '@flarewatch/shared';
import { Route } from '@/routes/mcp';
import { sendToRoute } from './routes';

export const T = 1736942400;
export const VERSION = '2025-11-25';

export function mcpFixture(): HubView {
  workerConfig.monitors = [
    { id: 'api', name: 'API', method: 'GET', target: 'https://api.test' },
    { id: 'slow', name: 'Website', method: 'GET', target: 'https://site.test', maxLatencyMs: 100 },
    { id: 'up', name: 'Docs', method: 'GET', target: 'https://docs.test' },
    { id: 'pending', name: 'New service', method: 'GET', target: 'https://new.test' },
    {
      id: 'private',
      name: 'PRIVATE',
      method: 'GET',
      target: 'https://private.test',
      private: true,
    },
  ];
  pageConfig.visibility = 'public';
  pageConfig.group = { Services: ['api', 'private'], PRIVATE: ['private'] };
  pageConfig.apiCorsOrigins = [];
  return {
    lastUpdate: T,
    monitors: {
      api: {
        status: 'down',
        startedAt: T - 1000,
        incidents: [{ start: [T - 100, T - 50], error: ['Timeout', 'HTTP 503'] }],
      },
      slow: {
        status: 'up',
        startedAt: T - 1000,
        incidents: [],
        latest: { time: T, ping: 150, loc: 'FRA' },
      },
      up: {
        status: 'up',
        startedAt: T - 1000,
        incidents: [{ start: [T - 400], end: T - 300, error: ['HTTP 502'] }],
      },
      private: {
        status: 'down',
        startedAt: T - 1000,
        incidents: [{ start: [T - 1], error: ['PRIVATE'] }],
      },
    },
    maintenances: [
      {
        id: 'mixed',
        title: 'Work',
        body: 'Router upgrade',
        start: (T + 100) * 1000,
        monitors: ['api', 'private'],
        createdAt: T * 1000,
        updatedAt: T * 1000,
      },
      {
        id: 'private',
        title: 'PRIVATE',
        body: 'PRIVATE',
        start: T * 1000,
        monitors: ['private'],
        createdAt: T * 1000,
        updatedAt: T * 1000,
      },
    ],
    announcements: [
      {
        id: 'active',
        title: 'Notice',
        body: 'Investigating API',
        createdAt: T * 1000,
        updatedAt: T * 1000,
      },
      {
        id: 'expired',
        title: 'Expired',
        body: 'Old notice',
        end: T * 1000,
        createdAt: T * 1000,
        updatedAt: T * 1000,
      },
    ],
  };
}

export type { RouteHandler } from './routes';
export type SendInit = Omit<RequestInit, 'headers'> & { headers?: Record<string, string> };

export async function sendMcp(body: string, init: SendInit = {}, path = '/mcp') {
  return sendToRoute(Route, path, {
    method: 'POST',
    body,
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': VERSION,
      ...init.headers,
    },
  });
}

export const mcpRpc = (method: string, params?: unknown, init?: SendInit, path = '/mcp') =>
  sendMcp(
    JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) }),
    init,
    path,
  );

export const mcpCall = (name: string, args: unknown = {}, init?: SendInit) =>
  mcpRpc('tools/call', { name, arguments: args }, init);

export const mcpInitialize = (protocolVersion = VERSION) =>
  mcpRpc('initialize', {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'test-client', version: '1.0' },
  });

type ToolReply = { result: { content: { type: string; text: string }[]; isError: boolean } };

export async function mcpContent(response: Response) {
  expect(response.status).toBe(200);
  const body = (await response.json()) as ToolReply;
  expect(body.result.content).toHaveLength(1);
  expect(body.result.content[0]?.type).toBe('text');
  const [json, summary, extra] = body.result.content[0]!.text.split('\n');
  expect(summary).toBeTruthy();
  expect(extra).toBeUndefined();
  const data: unknown = JSON.parse(json!);
  return { data, isError: body.result.isError };
}

export async function expectMcpError(response: Response, code: number, status = 400) {
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject({ jsonrpc: '2.0', error: { code } });
}
