import type { NeedsYouProps } from '../features/today/NeedsYou';
import { useRef } from 'react';
import type { MaintenanceOutcome } from '../features/admin/health/wire';
import { backupFailedItems, backupUnchecked, SERVER_READS, serverUpdateItems, storedKeyItems, storeCheckItems, type ServerItemsRead } from '../features/today/server-items';
import { isArchived } from '../lib/api';
import { useAttention } from './use-attention';
import { useHeldRead } from './use-held-read';
import { useMaintenance } from './use-maintenance';
import { permissionOf, useMe } from './use-me';
import { useProjects } from './use-projects';
import { useRecovery } from './use-recovery';
import { useServerUpdate } from './use-server-update';
import { useStatus } from './use-status';
import { useUncaptured } from './use-uncaptured';

/**
 * What needs an admin beside the attention answer: store checks that found a problem, stored keys that were rejected,
 * a failed automatic backup and a server update that did not go through. A failed refresh keeps what was read and names the read; a store check's finding
 * stays while a new run of it is under way.
 */
export function useServerItems({ enabled, now }: { enabled: boolean; now: number }): ServerItemsRead & { refetch: () => void } {
  const statusQuery = useStatus({ enabled });
  const maintenanceQuery = useMaintenance({ enabled });
  const recoveryQuery = useRecovery({ enabled });
  const updateQuery = useServerUpdate({ enabled });
  const status = useHeldRead(statusQuery);
  const update = useHeldRead(updateQuery);
  const maintenance = useHeldRead(maintenanceQuery);
  const recovery = useHeldRead(recoveryQuery);
  const findings = useRef(new Map<string, MaintenanceOutcome>());
  for (const check of maintenance.data?.checks ?? []) {
    if (check.running) {
      const earlier = check.latest?.previous;
      if (!findings.current.has(check.check) && (earlier?.state === 'findings' || earlier?.state === 'failed')) findings.current.set(check.check, earlier);
      continue;
    }
    if (check.latest?.state === 'findings' || check.latest?.state === 'failed') findings.current.set(check.check, check.latest);
    else findings.current.delete(check.check);
  }
  if (!enabled) return { items: [], checking: [], unchecked: [], refetch: () => undefined };
  const keysUnread = status.error !== null || status.data?.unavailable?.includes('workers') === true;
  return {
    items: [
      ...storeCheckItems(maintenance.data, findings.current),
      ...storedKeyItems(status.data),
      ...backupFailedItems(recovery.data),
      ...serverUpdateItems(update.data, now),
    ],
    checking: [
      ...(maintenance.data === undefined && maintenance.pending ? [SERVER_READS.storeChecks] : []),
      ...(status.data === undefined && status.pending ? [SERVER_READS.storedKeys] : []),
      ...(recovery.data === undefined && recovery.pending ? [SERVER_READS.backups] : []),
      ...(update.data === undefined && update.pending ? [SERVER_READS.updates] : []),
    ],
    unchecked: [
      ...(maintenance.error === null ? [] : [SERVER_READS.storeChecks]),
      ...(keysUnread ? [SERVER_READS.storedKeys] : []),
      ...(recovery.error !== null || backupUnchecked(recovery.data) ? [SERVER_READS.backups] : []),
      ...(update.error === null ? [] : [SERVER_READS.updates]),
    ],
    refetch: () => { void statusQuery.refetch(); void maintenanceQuery.refetch(); void recoveryQuery.refetch(); void updateQuery.refetch(); },
  };
}

/**
 * What "Needs you" reads: for an admin, the server's own health; for every viewer, the repositories their machines
 * are not capturing yet, with the projects one can be connected to.
 */
export function useNeedsYou({ now, projectName }: { now: number; projectName: (projectId: string) => string | null }): NeedsYouProps {
  const me = useMe();
  const signedIn = me.data?.member != null;
  const admin = permissionOf(me.data, 'settings').allowed;
  const attentionQuery = useAttention({ enabled: admin });
  const attention = useHeldRead(attentionQuery);
  const server = useServerItems({ enabled: admin, now });
  const repositoriesQuery = useUncaptured({ enabled: signedIn });
  const repositories = useHeldRead(repositoriesQuery);
  const projects = useProjects();
  return {
    admin,
    // An answer read while the viewer was an admin goes with the role, as the server's other items do.
    answer: admin ? attention.data : undefined,
    pending: attention.pending,
    error: admin ? attention.error : null,
    onRetry: () => {
      if (admin) { void attentionQuery.refetch(); server.refetch(); }
      if (signedIn) void repositoriesQuery.refetch();
    },
    repositories: { items: repositories.data?.items, groups: repositories.data?.groups, waiting: repositories.data?.waiting, pending: signedIn && repositories.pending,
      error: repositoriesQuery.isFetchNextPageError ? null : repositories.error,
      rest: {
        hasMore: repositoriesQuery.hasNextPage, pending: repositoriesQuery.isFetchingNextPage, error: repositoriesQuery.isFetchNextPageError ? repositoriesQuery.error : null,
        more: () => { void repositoriesQuery.fetchNextPage({ cancelRefetch: false }); },
      } },
    server,
    projects: (projects.data?.projects ?? []).filter((p) => !isArchived(p)).map((p) => ({ projectId: p.projectId, name: p.name })),
    now,
    projectName,
  };
}
