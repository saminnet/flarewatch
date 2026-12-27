import type { LatencySample } from '@flarewatch/shared';
import type { Principal } from '@/lib/auth/access';
import { getConfig, isPrivateOnly } from '@/lib/config';
import { logAndFallback, readHubView, readLatency } from '@/lib/hub-cache';
import { fetchSubscriberCount } from '@/lib/monitor-worker';
import { getPrincipal, requireMember, requireOperator } from '@/lib/operator.server';
import { canReadLatency, memberSnapshot, operatorSnapshot, type Snapshot } from '@/lib/public-view';

/** The snapshot for an already-verified principal, with no cookie check. */
export async function readSnapshotFor(principal: Principal): Promise<Snapshot> {
  const config = getConfig();
  const view = await readHubView(true);
  if (principal.role === 'operator') {
    return operatorSnapshot(config, view, view.maintenances, view.announcements);
  }
  return memberSnapshot(config, view, view.maintenances, principal, view.announcements);
}

/** Includes private monitors, their raw failure messages, and every maintenance window. */
export async function readOperatorSnapshot(): Promise<Snapshot> {
  await requireOperator();
  const snapshot = await readSnapshotFor({ role: 'operator' });
  if (getConfig().statusPage?.subscribers) snapshot.subscriberCount = await fetchSubscriberCount();
  return snapshot;
}

export async function readMemberSnapshot(): Promise<Snapshot> {
  const principal = await requireMember();
  return readSnapshotFor(principal);
}

/**
 * One monitor's latency, for whoever may see that monitor. Anything else gets
 * an empty list, so the answer does not reveal that a hidden monitor exists.
 */
export async function readMonitorLatency(id: string): Promise<LatencySample[] | null> {
  const config = getConfig();
  const principal = await getPrincipal();
  if (!principal && isPrivateOnly(config)) return [];
  if (!canReadLatency(config, id, principal)) return [];
  return logAndFallback(
    readLatency(id, canReadLatency(config, id, null)),
    'Error fetching latency:',
    null,
  );
}
