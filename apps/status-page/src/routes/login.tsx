import { createFileRoute, redirect } from '@tanstack/react-router';
import { IconLock } from '@tabler/icons-react';
import { SignInForm } from '@/components/sign-in-form';
import { EmptyState } from '@/components/ui/empty-state';
import { safeReturnTo } from '@/lib/auth/flow';
import { PAGE_CONTAINER_CLASSES } from '@/lib/constants';
import { usePageHydrated } from '@/lib/hooks/use-page-hydration';

interface LoginSearch {
  error?: string;
  next?: string;
}

export const Route = createFileRoute('/login')({
  validateSearch: (search): LoginSearch => ({
    ...(typeof search.error === 'string' && { error: search.error }),
    ...(typeof search.next === 'string' && { next: search.next }),
  }),
  beforeLoad: ({ context, search }) => {
    if (context.session.viewer !== 'visitor') {
      const target = safeReturnTo(search.next ?? null);
      if (target === '/') throw redirect({ to: '/' });
      throw redirect({ href: target });
    }
  },
  component: LoginPage,
});

function LoginPage() {
  usePageHydrated();
  const { session } = Route.useRouteContext();
  const { error, next } = Route.useSearch();

  if (!session.canSignIn) {
    return (
      <div className={PAGE_CONTAINER_CLASSES}>
        <EmptyState
          icon={IconLock}
          title={session.privateOnly ? 'This status page is private' : 'Sign-in is not set up'}
          description="Add a sign-in provider in packages/config/src/access.ts, or set FLAREWATCH_ADMIN_BASIC_AUTH on the status page worker."
        />
      </div>
    );
  }

  return (
    <SignInForm
      privateOnly={session.privateOnly}
      passwordSignIn={session.passwordSignIn}
      providers={session.providers}
      error={error}
      next={next}
    />
  );
}
