import { isJsonObject } from '@flarewatch/shared';
import { base64Url, fromBase64Url } from './flow';

export const MCP_CLIENT_ID = 'mcp';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type McpRequest = {
  redirectUri: string;
  challenge: string;
  state: string | null;
};

/** An address on the person's own computer, so a code can never be sent to another site. */
export function isLoopbackRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.includes('#') || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) && !url.username && !url.password
  );
}

export function isCodeChallenge(value: unknown): value is string {
  return typeof value === 'string' && CHALLENGE_PATTERN.test(value);
}

export function isCodeVerifier(value: unknown): value is string {
  return typeof value === 'string' && VERIFIER_PATTERN.test(value);
}

/** An app may name the resource it wants a token for. Ours open only /mcp. */
export function asksForMcp(params: URLSearchParams, origin: string): boolean {
  return params.getAll('resource').every((resource) => resource === `${origin}/mcp`);
}

/** Validates the query an MCP app sends to GET /authorize. */
export function parseMcpRequest(params: URLSearchParams, origin: string): McpRequest | null {
  if (
    params.get('client_id') !== MCP_CLIENT_ID ||
    params.get('response_type') !== 'code' ||
    params.get('code_challenge_method') !== 'S256' ||
    !asksForMcp(params, origin)
  ) {
    return null;
  }

  const redirectUri = params.get('redirect_uri');
  const challenge = params.get('code_challenge');
  if (!isLoopbackRedirectUri(redirectUri) || !isCodeChallenge(challenge)) return null;

  return { redirectUri, challenge, state: params.get('state') };
}

/** The router parses query values as JSON, which would turn a state of 1e5 into 100000. */
export function encodeMcpRequest(request: McpRequest): string {
  return base64Url(encoder.encode(JSON.stringify(request)));
}

/** Checks every field again: anyone can write one of these by hand. */
export function decodeMcpRequest(value: string): McpRequest | null {
  const bytes = fromBase64Url(value);
  if (!bytes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
  if (
    !isJsonObject(parsed) ||
    !isLoopbackRedirectUri(parsed.redirectUri) ||
    !isCodeChallenge(parsed.challenge) ||
    (parsed.state !== null && typeof parsed.state !== 'string')
  ) {
    return null;
  }
  return {
    redirectUri: parsed.redirectUri,
    challenge: parsed.challenge,
    state: parsed.state,
  };
}
