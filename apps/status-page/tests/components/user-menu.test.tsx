// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vite-plus/test';
import { UserMenu } from '@/components/user-menu';
import { renderWithProviders } from '../helpers/render';

it.each(['network', '500', 'redirect'])(
  'reports a %s sign-out failure and retries DELETE',
  async (failure) => {
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push(`${init.method} ${url}`);
      if (requests.length > 1) return new Response(null, { status: 204 });
      if (failure === 'network') throw new Error('offline');
      return new Response(null, { status: failure === '500' ? 500 : 200 });
    });
    renderWithProviders(
      <UserMenu
        session={{
          viewer: 'operator',
          name: 'Pat',
          signedInAt: 1,
          canSignIn: true,
          passwordSignIn: true,
          providers: [],
          privateOnly: false,
        }}
        visitorView={false}
        subscribers={false}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Account menu/ }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    expect(await screen.findByRole('dialog', { name: /sign.out/i })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(requests).toEqual(['DELETE /api/admin/session', 'DELETE /api/admin/session']),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  },
);
