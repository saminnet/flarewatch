// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vite-plus/test';
import { ConnectApp } from '@/components/connect-app';
import { encodeMcpRequest } from '@/lib/auth/mcp-request';

const VALID_REQUEST = encodeMcpRequest({
  redirectUri: 'http://127.0.0.1:4321/callback',
  challenge: 'a'.repeat(43),
  state: '1e5',
});

describe('ConnectApp', () => {
  it('shows the copy and posts request and decision to /authorize', () => {
    const { container } = render(<ConnectApp request={VALID_REQUEST} />);

    expect(screen.getByRole('heading', { name: 'Connect an app' })).toBeTruthy();
    expect(
      screen.getByText(
        "An app on this computer wants to read this status page as you. It can't change anything.",
      ),
    ).toBeTruthy();
    expect(screen.getByText('Continue only if you just started this.')).toBeTruthy();

    const form = container.querySelector('form');
    expect(form?.getAttribute('method')).toBe('post');
    expect(form?.getAttribute('action')).toBe('/authorize');

    const hidden = container.querySelector('input[type="hidden"][name="request"]');
    expect(hidden?.getAttribute('value')).toBe(VALID_REQUEST);

    const allow = screen.getByRole('button', { name: 'Allow' });
    const deny = screen.getByRole('button', { name: 'Deny' });
    expect(allow.getAttribute('type')).toBe('submit');
    expect(allow.getAttribute('name')).toBe('decision');
    expect(allow.getAttribute('value')).toBe('allow');
    expect((allow as HTMLButtonElement).disabled).toBe(false);
    expect(deny.getAttribute('type')).toBe('submit');
    expect(deny.getAttribute('name')).toBe('decision');
    expect(deny.getAttribute('value')).toBe('deny');
    expect((deny as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows the invalid-link empty state when request is missing or invalid', () => {
    for (const bad of [undefined, '', 'not-valid-base64']) {
      const { unmount } = render(<ConnectApp request={bad} />);
      expect(screen.getByText('This link is not valid')).toBeTruthy();
      expect(screen.getByText('Start again from your app.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
      unmount();
    }
  });
});
