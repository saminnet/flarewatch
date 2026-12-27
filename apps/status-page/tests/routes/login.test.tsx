// @vitest-environment jsdom

import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRoute,
  createRootRouteWithContext,
  createRouter,
  isRedirect,
  RouterProvider,
} from '@tanstack/react-router';
import { act, render, screen } from '@testing-library/react';
import { expect, it } from 'vite-plus/test';
import { Route } from '@/routes/login';
import type { Session } from '@/lib/session';
import { createTestQueryClient } from '../helpers/render';

it('keeps hook order when sign-in becomes available on the login page', async () => {
  const session: Session = {
    viewer: 'visitor',
    name: null,
    signedInAt: null,
    canSignIn: false,
    passwordSignIn: false,
    providers: [],
    privateOnly: false,
  };
  const root = createRootRouteWithContext<{ session: Session }>()();
  const login = createRoute({
    getParentRoute: () => root,
    path: '/login',
    component: Route.options.component,
    validateSearch: Route.options.validateSearch,
  });
  const router = createRouter({
    routeTree: root.addChildren([login]),
    history: createMemoryHistory({ initialEntries: ['/login?error=denied'] }),
    context: { session },
  });
  await router.load();
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText('Sign-in is not set up')).toBeTruthy();
  await act(async () => {
    router.update({ context: { session: { ...session, canSignIn: true, passwordSignIn: true } } });
    await router.invalidate();
  });
  expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toBe(
    'This account is not allowed to sign in here.',
  );
});

it('redirects signed-in visitors on /login to a safe next path and rejects external targets', () => {
  const beforeLoad = Route.options.beforeLoad as (opts: {
    context: { session: Session };
    search: { next?: string };
  }) => void;
  const signedIn: Session = {
    viewer: 'operator',
    name: 'Op',
    signedInAt: 1,
    canSignIn: true,
    passwordSignIn: true,
    providers: [],
    privateOnly: false,
  };

  const captureRedirect = (next?: string) => {
    try {
      beforeLoad({ context: { session: signedIn }, search: next === undefined ? {} : { next } });
      return null;
    } catch (thrown) {
      expect(isRedirect(thrown)).toBe(true);
      return isRedirect(thrown) ? thrown.options : null;
    }
  };

  expect(captureRedirect('/connect?request=abc')).toMatchObject({ href: '/connect?request=abc' });
  expect(captureRedirect()).toMatchObject({ to: '/' });
  for (const unsafe of ['//evil.example', '/\\evil.example', '/\t/evil.example']) {
    expect(captureRedirect(unsafe)).toMatchObject({ to: '/' });
  }
});
