import { IconLock } from '@tabler/icons-react';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { decodeMcpRequest } from '@/lib/auth/mcp-request';
import { PAGE_CONTAINER_CLASSES } from '@/lib/constants';

interface ConnectAppProps {
  request?: string | undefined;
}

export function ConnectApp({ request }: ConnectAppProps) {
  if (!request || !decodeMcpRequest(request)) {
    return (
      <div className={PAGE_CONTAINER_CLASSES}>
        <EmptyState
          icon={IconLock}
          title="This link is not valid"
          description="Start again from your app."
        />
      </div>
    );
  }

  return (
    <div className={PAGE_CONTAINER_CLASSES}>
      <div className="mx-auto w-full max-w-sm">
        <div className="mb-4 text-center">
          <h1 className="text-2xl font-bold text-foreground">Connect an app</h1>
        </div>

        <div className="rounded-lg border border-border bg-card p-6 shadow-sm">
          <p className="text-sm text-foreground">
            An app on this computer wants to read this status page as you. It can&apos;t change
            anything.
          </p>
          <p className="mt-3 text-sm text-muted-foreground">
            Continue only if you just started this.
          </p>

          <form method="post" action="/authorize" className="mt-6 flex flex-col gap-2">
            <input type="hidden" name="request" value={request} />
            <Button type="submit" name="decision" value="allow" className="w-full">
              Allow
            </Button>
            <Button type="submit" name="decision" value="deny" variant="outline" className="w-full">
              Deny
            </Button>
          </form>
        </div>
      </div>
    </div>
  );
}
