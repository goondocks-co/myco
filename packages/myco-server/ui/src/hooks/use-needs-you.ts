import type { NeedsYouProps } from '../features/signals/NeedsYou';
import { isArchived } from '../lib/api';
import { useAgentsList } from './use-agents';
import { useHeldRead } from './use-held-read';
import { permissionOf, useMe } from './use-me';
import { useProjects } from './use-projects';
import { useSignals } from './use-signals';
import { useUncaptured } from './use-uncaptured';

/**
 * What "Needs you" reads: for an admin, the server's signals; for every viewer, the repositories their machines
 * are not capturing yet, with the projects one can be connected to.
 */
export function useNeedsYou({ now, projectName }: { now: number; projectName: (projectId: string) => string | null }): NeedsYouProps {
  const me = useMe();
  const signedIn = me.data?.member != null;
  const admin = permissionOf(me.data, 'settings').allowed;
  const signalsQuery = useSignals({ enabled: admin });
  const signals = useHeldRead(signalsQuery);
  const agents = useAgentsList({ enabled: admin && signals.data?.items.some((item) => item.kind === 'agent_took_over') === true });
  const repositoriesQuery = useUncaptured({ enabled: signedIn });
  const repositories = useHeldRead(repositoriesQuery);
  const projects = useProjects();
  return {
    admin,
    // An answer read while the viewer was an admin goes with the role.
    answer: admin ? signals.data : undefined,
    pending: signals.pending,
    error: admin ? signals.error : null,
    onRetry: () => {
      if (admin) void signalsQuery.refetch();
      if (signedIn) void repositoriesQuery.refetch();
    },
    repositories: { items: repositories.data?.items, groups: repositories.data?.groups, remoteless: repositories.data?.remoteless, waiting: repositories.data?.waiting, pending: signedIn && repositories.pending,
      error: repositoriesQuery.isFetchNextPageError ? null : repositories.error,
      rest: {
        hasMore: repositoriesQuery.hasNextPage, pending: repositoriesQuery.isFetchingNextPage, error: repositoriesQuery.isFetchNextPageError ? repositoriesQuery.error : null,
        more: () => { void repositoriesQuery.fetchNextPage({ cancelRefetch: false }); },
      } },
    agents: admin ? agents.data : undefined,
    projects: (projects.data?.projects ?? []).filter((p) => !isArchived(p)).map((p) => ({ projectId: p.projectId, name: p.name })),
    now,
    projectName,
  };
}
