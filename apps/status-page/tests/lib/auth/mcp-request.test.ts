import { describe, expect, it } from 'vite-plus/test';
import { base64Url } from '@/lib/auth/flow';
import {
  decodeMcpRequest,
  encodeMcpRequest,
  isLoopbackRedirectUri,
  parseMcpRequest,
} from '@/lib/auth/mcp-request';

const ORIGIN = 'https://status.test';
const CHALLENGE = 'a'.repeat(43);

function params(overrides: Record<string, string | null> = {}): URLSearchParams {
  const search = new URLSearchParams({
    client_id: 'mcp',
    response_type: 'code',
    redirect_uri: 'http://127.0.0.1:4321/callback',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    state: '1e5',
  });
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) search.delete(key);
    else search.set(key, value);
  }
  return search;
}

describe('isLoopbackRedirectUri', () => {
  it('accepts http loopback addresses with any port and path', () => {
    for (const uri of [
      'http://localhost/cb',
      'http://localhost:8080/oauth/callback',
      'http://127.0.0.1/cb',
      'http://127.0.0.1:54321/cb?foo=bar',
      'http://[::1]/cb',
      'http://[::1]:9000/cb',
    ]) {
      expect(isLoopbackRedirectUri(uri)).toBe(true);
    }
  });

  it('rejects non-loopback, https, credentials and fragments', () => {
    for (const uri of [
      'https://evil.example/cb',
      'http://evil.example/cb',
      'http://localhost.evil.example/',
      'http://localhost@evil.example/',
      'http://user@localhost:8080/cb',
      'http://user:pass@127.0.0.1:8080/cb',
      'https://localhost/',
      'https://127.0.0.1:8080/cb',
      'http://127.0.0.2:8080/cb',
      'http://localhost:8080/cb#frag',
      'http://localhost:8080/cb#',
      'javascript:alert(1)',
      '',
    ]) {
      expect(isLoopbackRedirectUri(uri)).toBe(false);
    }
  });
});

describe('parseMcpRequest', () => {
  it('accepts a valid request with or without state and resource', () => {
    expect(parseMcpRequest(params(), ORIGIN)).toEqual({
      redirectUri: 'http://127.0.0.1:4321/callback',
      challenge: CHALLENGE,
      state: '1e5',
    });
    expect(parseMcpRequest(params({ state: null, resource: `${ORIGIN}/mcp` }), ORIGIN)).toEqual({
      redirectUri: 'http://127.0.0.1:4321/callback',
      challenge: CHALLENGE,
      state: null,
    });
    expect(parseMcpRequest(params({ state: 'a b&c="d"' }), ORIGIN)?.state).toBe('a b&c="d"');
    expect(parseMcpRequest(params({ state: '007' }), ORIGIN)?.state).toBe('007');
  });

  it('rejects disallowed redirect URIs, PKCE, client IDs, response types and resources', () => {
    const badCases: Record<string, string | null>[] = [
      { redirect_uri: 'https://evil.example/cb' },
      { redirect_uri: null },
      { code_challenge: null },
      { code_challenge: 'short' },
      { code_challenge: 'a'.repeat(44) },
      { code_challenge: `${'a'.repeat(42)}+` },
      { code_challenge_method: null },
      { code_challenge_method: 'plain' },
      { resource: 'https://other.test/mcp' },
      { resource: `${ORIGIN}/other` },
      { resource: '' },
      { client_id: 'other' },
      { client_id: null },
      { response_type: 'token' },
      { response_type: null },
    ];
    for (const overrides of badCases) {
      expect(parseMcpRequest(params(overrides), ORIGIN)).toBeNull();
    }
  });
});

describe('encodeMcpRequest and decodeMcpRequest', () => {
  it('round-trips requests with tricky state strings', () => {
    for (const state of ['1e5', '007', 'a b&c="d"', null]) {
      const request = {
        redirectUri: 'http://127.0.0.1:4321/callback',
        challenge: CHALLENGE,
        state,
      };
      expect(decodeMcpRequest(encodeMcpRequest(request))).toEqual(request);
    }
  });

  it('re-validates every field on decode', () => {
    const raw = (payload: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(payload)));

    for (const bad of [
      '',
      'not-base64url!',
      raw('string'),
      raw({ redirectUri: 'https://evil.example/', challenge: CHALLENGE, state: null }),
      raw({ redirectUri: 'http://localhost/cb', challenge: 'bad', state: null }),
      raw({ redirectUri: 'http://localhost/cb', challenge: CHALLENGE, state: 100_000 }),
    ]) {
      expect(decodeMcpRequest(bad)).toBeNull();
    }
  });
});
