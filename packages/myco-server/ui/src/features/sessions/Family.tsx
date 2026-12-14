import { useState } from 'react';
import { Button, EmptyState, ErrorState, FactRow, LaneTimeline, Link, LoadingState, ShowMore, type Lane } from '../../design';
import { useSessionFamily, type FamilyRelation, type FamilySession, type RelatedSession, type SessionFamily } from '../../hooks/use-sessions';
import { SessionInvocations } from './Invocations';
import { projectPath } from '../../routes/nav';
import { agentName, count } from './words';
import { clockWords, dateTimeWords } from '@goondocks/myco-shared/time-words';
import { quietWords, sessionState } from '../../lib/session-state';

/** A related session's page; it opens on its conversation. */
export function sessionPagePath(projectId: string, sessionId: string): string {
  return projectPath(projectId, `/sessions/${encodeURIComponent(sessionId)}`);
}

/** The one name for a related session that is not a live session of this Project, whoever reads and whatever the reason. */
export const OUTSIDE_SESSION_NAME = 'A session not in this Project';
/** The marker inside a sentence. */
const OUTSIDE_SESSION_WORDS = 'a session not in this Project';

/** How a session stands to the one it names, in words, the related session's name following. */
const RELATION_WORDS: Readonly<Record<FamilyRelation, string>> = { started_by: 'Started by', continues: 'Continues' };
/** How a child stands to the session it names. */
const CHILD_WORDS: Readonly<Record<FamilyRelation, string>> = { started_by: 'Started by it', continues: 'Continues it' };

/** A session's span in words; an open one by the shared Live rule (`sessionState`), never by an end it no longer has. */
function spanWords(session: FamilySession, now: number): string {
  if (session.startedAt === null) return 'Times not captured';
  const started = dateTimeWords(session.startedAt, now);
  if (session.endedAt === null) {
    const state = sessionState({ endedAt: null, lastActiveAt: session.lastActiveAt }, now);
    return state.kind === 'live' ? `${started} – Live` : `${started} · ${quietWords(session.lastActiveAt, now)}`;
  }
  const sameDay = new Date(session.startedAt).toDateString() === new Date(session.endedAt).toDateString();
  return `${started} – ${sameDay ? clockWords(session.endedAt) : dateTimeWords(session.endedAt, now)}`;
}

function sessionLane(projectId: string, session: FamilySession, now: number, detail: string[], current = false): Lane {
  return {
    key: session.sessionId, name: session.label, ...(current ? {} : { to: sessionPagePath(projectId, session.sessionId) }),
    detail: [...(current ? ['This session'] : []), agentName(session.agent), ...detail].join(' · '),
    when: spanWords(session, now), start: session.startedAt,
    end: session.endedAt ?? (sessionState({ endedAt: null, lastActiveAt: session.lastActiveAt }, now).kind === 'quiet' ? session.lastActiveAt : null),
    current,
  };
}

/** The lane for a related session the projection answered with the marker: no link, no time, nothing it would name. */
const outsideLane = (key: string): Lane => ({ key, name: OUTSIDE_SESSION_NAME, when: 'Not shown', start: null, end: null });

/** Why the chain above stops, in words, or null when it reached a session with no lead. */
function chainEndWords(end: SessionFamily['chainEnd']): string | null {
  if (end === 'loop') return 'These sessions name each other as leads; each is shown once.';
  if (end === 'depth') return 'More sessions lead to these; only the nearest are shown.';
  return null;
}

/**
 * The family as nested lanes from the top of its chain down: each session under the one its start named, this session
 * marked, and the page of its children under it. A lead the projection did not resolve is the marker at the top.
 */
export function familyLanes(family: SessionFamily, children: SessionFamily['children'], projectId: string, now: number): Lane[] {
  // Each chain step's relation is how the session below it stands to it.
  const above = (index: number): string[] => {
    const next = family.chain[index + 1];
    if (next !== undefined) return [`${RELATION_WORDS[next.relation]} ${next.session.label}`];
    return family.chainEndRelation === null || family.chainEnd !== 'outside' ? [] : [`${RELATION_WORDS[family.chainEndRelation]} ${OUTSIDE_SESSION_WORDS}`];
  };
  const childLanes = children.map((child) => sessionLane(projectId, child.session, now, [CHILD_WORDS[child.relation]]));
  let lane: Lane = { ...sessionLane(projectId, family.session, now, above(-1), true), lanes: childLanes };
  family.chain.forEach((step, index) => { lane = { ...sessionLane(projectId, step.session, now, above(index)), lanes: [lane] }; });
  return family.chainEnd === 'outside' ? [{ ...outsideLane('outside'), lanes: [lane] }] : [lane];
}

/** The session's family: the sessions above it, this session, what it started, and the threads inside it. */
export function SessionFamilyTab({ projectId, sessionId, now }: { projectId: string; sessionId: string; now: number }) {
  return (
    <div className="flex flex-col gap-s4">
      <FamilyBlock projectId={projectId} sessionId={sessionId} now={now} />
      <section aria-label="Reports from launchers" className="flex flex-col gap-s2">
        <p className="t-small text-muted">What launchers reported about this session. A report names no session and links nothing.</p>
        <SessionInvocations projectId={projectId} sessionId={sessionId} now={now} />
      </section>
    </div>
  );
}

function FamilyBlock({ projectId, sessionId, now }: { projectId: string; sessionId: string; now: number }) {
  const read = useSessionFamily(projectId, sessionId);
  if (read.isPending) return <LoadingState label="Loading the family" count={3} />;
  if (read.error || read.family === undefined) return <ErrorState error={read.error} onRetry={() => void read.refetch()} />;
  const family = read.family;
  const threads = family.threads?.rows ?? [];
  const alone = family.startedBy === null && family.continues === null && read.children.length === 0 && threads.length === 0;
  if (alone) return <EmptyState title="No session started this one, and it started none." />;
  const ended = chainEndWords(family.chainEnd);
  return (
    <div className="flex flex-col gap-s3 rounded-card border border-line bg-surface-1 p-s3" data-family="">
      <LaneTimeline lanes={familyLanes(family, read.children, projectId, now)} label="Family" now={now} />
      {ended !== null && <p className="px-s3 t-small text-muted">{ended}</p>}
      {(read.children.length > 0 || read.hasNextPage) && (
        <ShowMore shown={read.children.length} noun={read.children.length === 1 ? 'session it started' : 'sessions it started'} hasMore={read.hasNextPage}
          pending={read.isFetchingNextPage} onMore={() => void read.fetchNextPage({ cancelRefetch: false })} />
      )}
      {family.chain.length > 0 && <Siblings projectId={projectId} sessionId={sessionId} parent={family.chain[0]!.session} now={now} />}
      {threads.length > 0 && (
        <section aria-label="Sub-agents inside this session" className="flex flex-col gap-s1">
          <h3 className="t-small font-medium">Sub-agents inside this session</h3>
          <p className="t-small text-muted">Its agent ran these inside it; they are part of this session, not sessions of their own.</p>
          <ul className="flex flex-col gap-s1">
            {threads.map((thread) => (
              <li key={thread.id} className="t-small">
                {thread.label ?? 'A sub-agent'} · <time dateTime={new Date(thread.at).toISOString()}>{dateTimeWords(thread.at, now)}</time>
              </li>
            ))}
          </ul>
          {family.threads?.more && <p className="t-small text-muted">More sub-agents ran than are listed.</p>}
        </section>
      )}
    </div>
  );
}

/** The other sessions its lead started, read only when asked: the lead's children, a page at a time. */
function Siblings({ projectId, sessionId, parent, now }: { projectId: string; sessionId: string; parent: FamilySession; now: number }) {
  const [open, setOpen] = useState(false);
  if (!open) return <Button variant="ghost" size="sm" className="self-start" onClick={() => setOpen(true)}>{`Sessions ${parent.label} started`}</Button>;
  return <SiblingList projectId={projectId} sessionId={sessionId} parent={parent} now={now} />;
}

function SiblingList({ projectId, sessionId, parent, now }: { projectId: string; sessionId: string; parent: FamilySession; now: number }) {
  const read = useSessionFamily(projectId, sessionId, parent.sessionId);
  if (read.isPending) return <LoadingState label="Loading the sessions beside this one" count={2} />;
  if (read.error) return <ErrorState error={read.error} onRetry={() => void read.refetch()} />;
  const lanes = read.children.map((child) => sessionLane(projectId, child.session, now, [CHILD_WORDS[child.relation]]));
  return (
    <section aria-label="Sessions beside this one" className="flex flex-col gap-s2">
      {lanes.length === 0 ? <p className="t-small text-muted">It started no other session.</p> : <LaneTimeline lanes={lanes} label="Sessions beside this one" now={now} />}
      {read.hasNextPage && <ShowMore shown={lanes.length} noun="sessions" hasMore pending={read.isFetchingNextPage} onMore={() => void read.fetchNextPage({ cancelRefetch: false })} />}
    </section>
  );
}

/** A related session in words: its name linked to its page, or the marker. */
export function RelatedName({ projectId, related, name }: { projectId: string; related: RelatedSession; name: string | null }) {
  if (related.outside) return <>{OUTSIDE_SESSION_WORDS}</>;
  return <Link to={sessionPagePath(projectId, related.sessionId)} className="tap-area">{name ?? 'a session in this Project'}</Link>;
}

/** The name the family read gives a related session the projection resolved, from the chain it reads. */
function relatedName(family: SessionFamily | undefined, related: RelatedSession): string | null {
  if (related.outside || family === undefined) return null;
  return family.chain.find((step) => step.session.sessionId === related.sessionId)?.session.label ?? null;
}

/** The line under a titled session's heading: who started it, by the family read. */
export function StartedByLine({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const read = useSessionFamily(projectId, sessionId);
  if (read.isPending) return <p className="t-small text-muted">Reading who started this session…</p>;
  if (read.error || read.family === undefined) return <p className="t-small text-muted">Who started this session could not be read.</p>;
  const { startedBy } = read.family;
  if (startedBy === null) return null;
  return <p className="t-small text-muted" data-started-by="">Started by <RelatedName projectId={projectId} related={startedBy} name={relatedName(read.family, startedBy)} /></p>;
}

/** The session's relations for its About facts, from the family read: who started it, what it continues, and what it started. */
export function FamilyFacts({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const read = useSessionFamily(projectId, sessionId);
  if (read.isPending) return null;
  if (read.error || read.family === undefined) {
    return <FactRow term="Family"><span data-family-error="">Could not be read</span>{' '}<Button size="sm" variant="ghost" className="tap-area" onClick={() => void read.refetch()}>Retry</Button></FactRow>;
  }
  const family = read.family;
  const started = read.children.filter((child) => child.relation === 'started_by').length;
  const more = read.hasNextPage;
  return (
    <>
      {family.startedBy !== null && <FactRow term="Started by"><RelatedName projectId={projectId} related={family.startedBy} name={relatedName(family, family.startedBy)} /></FactRow>}
      {family.continues !== null && <FactRow term="Continues"><RelatedName projectId={projectId} related={family.continues} name={relatedName(family, family.continues)} /></FactRow>}
      {(read.children.length > 0 || more) && (
        <FactRow term="Started">
          <Link to={`?${new URLSearchParams({ tab: 'family' })}`} className="tap-area">{more ? `${read.children.length}+ sessions` : count(started, 'session')}</Link>
        </FactRow>
      )}
      {(family.threads?.rows.length ?? 0) > 0 && <FactRow term="Ran inside it">{`${count(family.threads!.rows.length, 'sub-agent')}${family.threads!.more ? ' or more' : ''}`}</FactRow>}
    </>
  );
}
