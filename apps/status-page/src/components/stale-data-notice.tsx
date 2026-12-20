import { IconClockExclamation } from '@tabler/icons-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { formatPageTime } from '@/lib/date';
import { staleAtMs } from '@/lib/hooks/auto-refresh';

export function StaleDataNotice({ lastUpdate, nowMs }: { lastUpdate: number; nowMs: number }) {
  if (!lastUpdate || nowMs <= staleAtMs(lastUpdate)) return null;

  return (
    <Alert variant="degraded" role="status" className="mb-4">
      <IconClockExclamation aria-hidden="true" />
      <AlertDescription>
        Data is stale. Last updated{' '}
        <time dateTime={new Date(lastUpdate * 1000).toISOString()}>
          {formatPageTime(lastUpdate)}
        </time>
        .
      </AlertDescription>
    </Alert>
  );
}
