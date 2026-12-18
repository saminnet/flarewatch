import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogClose,
} from '@/components/ui/dialog';
import { useSignOut } from '@/lib/query/auth.mutations';
import { snapshotQuery } from '@/lib/query/monitors.queries';
import type { Session } from '@/lib/session';

function initialsOf(name: string): string {
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return (
    words
      .slice(0, 2)
      .map((word) => word.charAt(0))
      .join('')
      .toUpperCase() || '?'
  );
}

function SubscriberCount() {
  const { data: count } = useQuery({
    ...snapshotQuery('operator'),
    enabled: false,
    select: (snapshot) => snapshot.subscriberCount,
  });
  if (count === undefined) return null;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuLabel>
          {count === 0
            ? 'No email subscribers yet'
            : `${count} email ${count === 1 ? 'subscriber' : 'subscribers'}`}
        </DropdownMenuLabel>
      </DropdownMenuGroup>
    </>
  );
}

interface UserMenuProps {
  session: Session;
  visitorView: boolean;
  subscribers: boolean;
}

export function UserMenu({ session, visitorView, subscribers }: UserMenuProps) {
  const navigate = useNavigate();
  const signOut = useSignOut();
  const name = session.name ?? 'Operator';

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={`Account menu, signed in as ${name}`}
          className="ml-1 inline-flex size-8 cursor-pointer items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground outline-none transition-opacity hover:opacity-80 focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {initialsOf(name)}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={8} className="min-w-52">
          <DropdownMenuGroup>
            <DropdownMenuLabel>
              {session.canSignIn ? (
                <>
                  Signed in as <span className="text-foreground">{name}</span>
                </>
              ) : (
                'Dev mode: sign-in is not set up'
              )}
            </DropdownMenuLabel>
          </DropdownMenuGroup>
          {subscribers && session.viewer === 'operator' && <SubscriberCount />}
          <DropdownMenuSeparator />
          <DropdownMenuCheckboxItem
            closeOnClick
            checked={visitorView}
            onCheckedChange={(checked) =>
              void navigate({
                to: '.',
                search: (prev) => ({ ...prev, view: checked ? 'visitor' : undefined }),
              })
            }
          >
            Visitor view
          </DropdownMenuCheckboxItem>
          {session.canSignIn && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={signOut.isPending} onClick={() => signOut.mutate()}>
                {signOut.isPending ? 'Signing out...' : 'Sign out'}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog
        open={signOut.isError}
        onOpenChange={(open) => {
          if (!open) signOut.reset();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Could not confirm sign-out</DialogTitle>
            <DialogDescription>
              Your session may still be active. Try again before leaving this device.
            </DialogDescription>
          </DialogHeader>
          <div className="flex justify-end gap-2">
            <DialogClose render={<Button variant="outline">Cancel</Button>} />
            <Button onClick={() => signOut.mutate()}>Try again</Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
