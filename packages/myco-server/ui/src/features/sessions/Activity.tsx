import { useSessionFamily } from '../../hooks/use-sessions';
import { familyKey, sessionPagePath } from './Family';
import { SessionEventList, type SessionEventRow } from './SessionEventList';
import { agentName } from './words';

/** Agent activity keeps no filter of its own: it lists what the family read lists, in the same order. */
export const ACTIVITY_FILTER_KEYS = [] as const;

const CHILD_KIND = { started_by: 'Started by this session', continues: 'Continues this session' } as const;

/**
 * What this session set off, from its family read: the sessions it started or that continue it, in start order a page
 * at a time, then the sub-agents its harness ran inside it, which are not sessions.
 */
export function SessionActivity({ projectId, sessionId, now }: { projectId: string; sessionId: string; now: number }) {
  const read = useSessionFamily(projectId, sessionId);
  const sessions = read.children.map((child): SessionEventRow => ({
    key: `session:${familyKey(child.session)}`,
    at: child.session.startedAt ?? child.session.lastActiveAt,
    kind: CHILD_KIND[child.relation],
    title: child.session.label,
    detail: [...(child.session.projectName === null ? [] : [child.session.projectName]), agentName(child.session.agent)].join(' · '),
    to: sessionPagePath(child.session.projectId, child.session.sessionId),
  }));
  const threads = (read.family?.threads?.rows ?? []).map((thread): SessionEventRow => ({
    key: `thread:${thread.id}`, at: thread.at, kind: 'Sub-agent', title: thread.label ?? 'A sub-agent', detail: 'Inside this session',
  }));
  return (
    <SessionEventList
      filtered={false}
      read={{
        rows: [...sessions, ...(read.hasNextPage ? [] : threads)], isPending: read.isPending, error: read.error, failedOn: read.failedOn,
        retry: read.retry, hasMore: read.hasNextPage, isFetchingMore: read.isFetchingNextPage,
        more: () => void read.fetchNextPage({ cancelRefetch: false }),
      }}
      noun="agent activity"
      countNoun="activity events"
      emptyTitle="This session started no session and ran no sub-agent Myco recorded. Open a turn in Conversation to see its tool calls."
      emptyFilteredTitle="No agent activity in this session matches these filters."
      loadingLabel="Loading agent activity"
      wrap
      now={now}
    />
  );
}
