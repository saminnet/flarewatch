import { createFileRoute, notFound, redirect } from '@tanstack/react-router';
import { ConnectApp } from '@/components/connect-app';
import { usePageHydrated } from '@/lib/hooks/use-page-hydration';

export const Route = createFileRoute('/connect')({
  validateSearch: (search): { request?: string } =>
    typeof search.request === 'string' ? { request: search.request } : {},
  beforeLoad: ({ context, location }) => {
    if (!context.session.mcpSignIn) throw notFound();
    if (context.session.viewer === 'visitor') {
      throw redirect({
        to: '/login',
        search: { next: location.href },
      });
    }
  },
  component: ConnectPage,
});

function ConnectPage() {
  usePageHydrated();
  const { request } = Route.useSearch();
  return <ConnectApp request={request} />;
}
