import { Link } from '@tanstack/react-router';
import { IconArrowLeft, IconLock } from '@tabler/icons-react';
import { Button } from '@/components/ui/button';
import { buttonVariants } from '@/components/ui/button-variants';
import { Input } from '@/components/ui/input';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Field, FieldLabel } from '@/components/ui/field';
import { PAGE_CONTAINER_CLASSES } from '@/lib/constants';
import { useSignIn } from '@/lib/query/auth.mutations';
import { useHydrated } from '@/lib/hooks/use-hydrated';

/** Why a provider sign-in sent someone back, from /auth/callback's ?error=. */
const PROVIDER_ERRORS = new Map([
  ['expired', 'That sign-in took too long or was started in another browser. Try again.'],
  ['denied', 'This account is not allowed to sign in here.'],
  ['provider', 'The sign-in provider did not finish the sign-in. Try again.'],
  ['limited', 'Too many sign-ins from here. Try again in a minute.'],
]);

interface SignInFormProps {
  privateOnly: boolean;
  passwordSignIn: boolean;
  providers: { id: string; name: string }[];
  error?: string | undefined;
  /** Where to go after signing in. The server checks it. */
  next?: string | undefined;
}

function SignInHeading({
  privateOnly,
  providers,
}: Pick<SignInFormProps, 'privateOnly' | 'providers'>) {
  return (
    <div className="mb-4 text-center">
      <h1 className="text-2xl font-bold text-foreground">Sign in</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        {privateOnly
          ? 'This status page is private.'
          : providers.length > 0
            ? 'Sign in to see more of this status page.'
            : 'For the operator of this status page.'}
      </p>
    </div>
  );
}

export function SignInForm({
  privateOnly,
  passwordSignIn,
  providers,
  error,
  next,
}: SignInFormProps) {
  const isHydrated = useHydrated();
  const loginMutation = useSignIn();
  const returnQuery = next ? `?next=${encodeURIComponent(next)}` : '';
  const loginError =
    loginMutation.error?.message ??
    (loginMutation.isIdle && error ? PROVIDER_ERRORS.get(error) : null);

  const handleSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const field = (name: string) => {
      const value = form.get(name);
      return typeof value === 'string' ? value : '';
    };
    const username = field('username');
    const password = field('password');
    if (!username || !password || loginMutation.isPending) return;
    loginMutation.mutate({ username, password });
  };

  return (
    <div className={PAGE_CONTAINER_CLASSES}>
      <div className="mx-auto w-full max-w-sm">
        <SignInHeading privateOnly={privateOnly} providers={providers} />

        <div className="rounded-lg border border-border bg-card p-6 shadow-sm">
          {loginError && (
            <Alert variant="destructive" className="mb-6" id="login-error" role="alert">
              <AlertDescription>{loginError}</AlertDescription>
            </Alert>
          )}

          {providers.length > 0 && (
            <div className="space-y-2">
              {providers.map((provider) => (
                // A full page load, not a router link: the server redirects to the provider.
                <a
                  key={provider.id}
                  href={`/auth/${encodeURIComponent(provider.id)}${returnQuery}`}
                  className={buttonVariants({ variant: 'outline', className: 'w-full' })}
                >
                  Continue with {provider.name}
                </a>
              ))}
            </div>
          )}

          {providers.length > 0 && passwordSignIn && (
            <div className="my-5 flex items-center gap-3 text-xs text-muted-foreground">
              <span className="h-px flex-1 bg-border" />
              or with the password
              <span className="h-px flex-1 bg-border" />
            </div>
          )}

          {passwordSignIn && (
            <form className="space-y-4" onSubmit={handleSubmit}>
              <Field>
                <FieldLabel htmlFor="username">Username</FieldLabel>
                <Input
                  id="username"
                  name="username"
                  required
                  autoCapitalize="none"
                  autoCorrect="off"
                  autoComplete="username"
                  aria-describedby={loginError ? 'login-error' : undefined}
                  aria-invalid={!!loginError}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="password">Password</FieldLabel>
                <Input
                  id="password"
                  type="password"
                  name="password"
                  required
                  autoComplete="current-password"
                  aria-describedby={loginError ? 'login-error' : undefined}
                  aria-invalid={!!loginError}
                />
              </Field>

              <Button
                type="submit"
                disabled={!isHydrated || loginMutation.isPending}
                className="w-full"
              >
                <IconLock className="mr-2 size-4" />
                {loginMutation.isPending ? 'Signing in...' : 'Sign in'}
              </Button>
            </form>
          )}
        </div>

        {!privateOnly && (
          <div className="mt-6 text-center">
            <Link to="/" className={buttonVariants({ variant: 'ghost', size: 'sm' })}>
              <IconArrowLeft />
              Go back
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}
