import { IconClockExclamation } from '@tabler/icons-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { STALE_THRESHOLD_SECONDS } from '@/lib/constants';
import { staleAtMs } from '@/lib/hooks/auto-refresh';

export function StaleDataNotice({ lastUpdate, nowMs }: { lastUpdate: number; nowMs: number }) {
  if (!lastUpdate || nowMs <= staleAtMs(lastUpdate)) return null;

  return (
    <Alert variant="degraded" role="status" className="mb-4">
      <IconClockExclamation aria-hidden="true" />
      <AlertDescription>
        Data is stale. The last update was more than {STALE_THRESHOLD_SECONDS / 60} minutes ago.
      </AlertDescription>
    </Alert>
  );
}
