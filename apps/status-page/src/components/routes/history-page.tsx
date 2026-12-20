import { useReducer } from 'react';
import { CLOSED_DIALOG, dialogStep } from '@/lib/dialog-state';
import { useSuspenseQuery } from '@tanstack/react-query';
import { usePageHydrated } from '@/lib/hooks/use-page-hydration';
import { getRouteApi } from '@tanstack/react-router';
import { IconChevronLeft, IconChevronRight, IconCalendar, IconPlus } from '@tabler/icons-react';
import type { Maintenance } from '@flarewatch/shared';
import { Button } from '@/components/ui/button';
import { MonthPicker } from '@/components/ui/month-picker';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { EmptyState } from '@/components/ui/empty-state';
import { UptimeCalendar } from '@/components/uptime-calendar/uptime-calendar';
import { StaleDataNotice } from '@/components/stale-data-notice';
import { IncidentCard } from '@/components/history/incident-card';
import { MaintenanceEventCard } from '@/components/history/maintenance-event-card';
import { MaintenanceFormDialog } from '@/components/maintenance/maintenance-form-dialog';
import { DeleteMaintenanceDialog } from '@/components/maintenance/delete-maintenance-dialog';
import {
  AddAnnouncementButton,
  ManageAnnouncements,
} from '@/components/announcements/announcement-controls';
import { snapshotQuery } from '@/lib/query/monitors.queries';
import { useAudience } from '@/lib/hooks/use-audience';
import { useNow } from '@/lib/hooks/use-now';
import { shiftYearMonth, getUtcMonthBounds } from '@/lib/date';
import { projectTimeline } from '@/lib/status-projection';
import { PAGE_CONTAINER_CLASSES } from '@/lib/constants';

const historyRoute = getRouteApi('/history');

function getCurrentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

export function HistoryPage() {
  usePageHydrated();
  const audience = useAudience();
  const operator = audience === 'operator';
  const {
    data: { monitors, state, maintenances, announcements },
  } = useSuspenseQuery(snapshotQuery(audience));
  const [editing, edit] = useReducer(dialogStep<Maintenance>, CLOSED_DIALOG);
  const [deleting, remove] = useReducer(dialogStep<Maintenance>, CLOSED_DIALOG);
  const { loaderNowMs } = historyRoute.useLoaderData();
  const lastUpdate = state?.lastUpdate ?? 0;
  const nowMs = useNow({ serverTime: loaderNowMs, lastUpdate });
  const {
    month: selectedMonth,
    monitor: selectedMonitor,
    type: eventType,
  } = historyRoute.useSearch();
  const navigate = historyRoute.useNavigate();
  const resolvedMonth = selectedMonth ?? getCurrentMonth();

  const { monthStart, monthEnd } = getUtcMonthBounds(resolvedMonth);

  const { pinned, timeline } = projectTimeline({
    state,
    monitors,
    maintenances,
    monthStart,
    monthEnd,
    nowMs,
    selectedMonitor,
    eventType: eventType ?? 'all',
  });

  function maintenanceActions(maintenance: Maintenance) {
    if (!operator) return {};
    return {
      onEdit: () => edit({ type: 'open', target: maintenance }),
      onDelete: () => remove({ type: 'open', target: maintenance }),
    };
  }

  const prevMonth = shiftYearMonth(resolvedMonth, -1);
  const nextMonth = shiftYearMonth(resolvedMonth, 1);

  const monitorOptions = [
    { value: '', label: 'All' },
    ...monitors.map((m) => ({ value: m.id, label: m.name })),
  ];

  const typeOptions = [
    { value: 'all', label: 'All types' },
    { value: 'incident', label: 'Incidents' },
    { value: 'maintenance', label: 'Maintenance windows' },
  ];

  return (
    <div className={PAGE_CONTAINER_CLASSES}>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground">History</h1>
          <p className="mt-1 text-sm text-muted-foreground">Incidents and scheduled maintenance</p>
        </div>
        {operator && (
          <div className="flex flex-wrap gap-2">
            <AddAnnouncementButton monitors={monitors} />
            <Button onClick={() => edit({ type: 'open' })}>
              <IconPlus className="size-4" />
              Add maintenance window
            </Button>
          </div>
        )}
      </div>

      <StaleDataNotice lastUpdate={lastUpdate} nowMs={nowMs} />
      {state && <UptimeCalendar monitors={monitors} state={state} selectedMonth={resolvedMonth} />}

      <ManageAnnouncements
        announcements={announcements}
        nowMs={nowMs}
        operator={operator}
        monitors={monitors}
      />

      <div className="mbe-6 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void navigate({ search: (prev) => ({ ...prev, month: prevMonth }) })}
          >
            <IconChevronLeft className="h-4 w-4" />
          </Button>

          <MonthPicker
            value={resolvedMonth}
            onChange={(value) => void navigate({ search: (prev) => ({ ...prev, month: value }) })}
          />

          <Button
            variant="outline"
            size="sm"
            onClick={() => void navigate({ search: (prev) => ({ ...prev, month: nextMonth }) })}
          >
            <IconChevronRight className="h-4 w-4" />
          </Button>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Select
            value={eventType ?? 'all'}
            onValueChange={(value) =>
              void navigate({
                search: (prev) => ({
                  ...prev,
                  type: value === 'incident' || value === 'maintenance' ? value : undefined,
                }),
              })
            }
          >
            <SelectTrigger className="w-48 min-w-0 grow">
              <SelectValue>
                {typeOptions.find((o) => o.value === (eventType ?? 'all'))?.label}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {typeOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Select
            value={selectedMonitor ?? ''}
            onValueChange={(value) =>
              void navigate({
                search: (prev) => ({ ...prev, monitor: value || undefined }),
              })
            }
          >
            <SelectTrigger className="w-56 min-w-0 grow">
              <SelectValue>
                {monitorOptions.find((o) => o.value === (selectedMonitor ?? ''))?.label ?? 'All'}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {monitorOptions.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {pinned.length === 0 && timeline.length === 0 ? (
        <EmptyState
          icon={IconCalendar}
          tone="operational"
          title="Nothing this month"
          description="No incidents or maintenance scheduled for this period."
        />
      ) : (
        <div className="space-y-4">
          {pinned.length > 0 && (
            <div className="space-y-3">
              <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Active & Upcoming Maintenance
              </h3>
              {pinned.map((event) => (
                <MaintenanceEventCard
                  key={`maintenance-${event.maintenance.id}-${event.occurrence.start}`}
                  event={event}
                  monitors={monitors}
                  nowMs={nowMs}
                  {...maintenanceActions(event.maintenance)}
                />
              ))}
            </div>
          )}

          {timeline.length > 0 && (
            <div className="space-y-3">
              {pinned.length > 0 && <hr className="border-border" />}
              {timeline.map((event) =>
                event.type === 'incident' ? (
                  <IncidentCard
                    key={`incident-${event.monitorId}-${event.start}-${event.end ?? 'open'}`}
                    event={event}
                    nowMs={nowMs}
                    operator={operator}
                  />
                ) : (
                  <MaintenanceEventCard
                    key={`maintenance-${event.maintenance.id}-${event.occurrence.start}`}
                    event={event}
                    monitors={monitors}
                    nowMs={nowMs}
                    {...maintenanceActions(event.maintenance)}
                  />
                ),
              )}
            </div>
          )}
        </div>
      )}

      {operator && (
        <>
          <MaintenanceFormDialog
            key={editing.key}
            open={editing.status === 'open'}
            maintenance={editing.target}
            monitors={monitors}
            onClose={() => edit({ type: 'close' })}
          />
          <DeleteMaintenanceDialog
            key={deleting.key}
            open={deleting.status === 'open'}
            maintenance={deleting.target}
            onClose={() => remove({ type: 'close' })}
          />
        </>
      )}
    </div>
  );
}
