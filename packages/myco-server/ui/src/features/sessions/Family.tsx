import { useState } from 'react';
import { Button, EmptyState, ErrorState, FactRow, LaneTimeline, Link, LoadingState, ReadKept, ShowMore, TypeChip, type Lane } from '../../design';
import type { PluginManifest } from '@goondocks/myco-shared/activity/contract';
import { toolName } from '@goondocks/myco-shared/activity/words';
import { exchangeWords, OUTSIDE_SESSION_NAME, OUTSIDE_SESSION_WORDS, type FamilyCounterpart } from '@goondocks/myco-shared/session-family';
import { useDeclaredPlugins } from '../../hooks/use-plugins';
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

export { OUTSIDE_SESSION_NAME } from '@goondocks/myco-shared/session-family';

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

/** A family session's key: an id names one session only inside its Project. */
export const familyKey = (session: Pick<FamilySession, 'projectId' | 'sessionId'>): string => `${session.projectId}:${session.sessionId}`;

function sessionLane(session: FamilySession, now: number, detail: string[], current = false): Lane {
  return {
    key: familyKey(session), name: session.label, ...(current ? {} : { to: sessionPagePath(session.projectId, session.sessionId) }),
    detail: <>{session.projectName !== null && <><TypeChip>{session.projectName}</TypeChip>{' '}</>}{[...(current ? ['This session'] : []), agentName(session.agent), ...detail].join(' · ')}</>,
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
export function familyLanes(family: SessionFamily, children: SessionFamily['children'], now: number): Lane[] {
  // Each chain step's relation is how the session below it stands to it.
  const above = (index: number): string[] => {
    const next = family.chain[index + 1];
    if (next !== undefined) return [`${RELATION_WORDS[next.relation]} ${next.session.label}`];
    return family.chainEndRelation === null || family.chainEnd !== 'outside' ? [] : [`${RELATION_WORDS[family.chainEndRelation]} ${OUTSIDE_SESSION_WORDS}`];
  };
  const childLanes = children.map((child) => sessionLane(child.session, now, [CHILD_WORDS[child.relation]]));
  let lane: Lane = { ...sessionLane(family.session, now, above(-1), true), lanes: childLanes };
  family.chain.forEach((step, index) => { lane = { ...sessionLane(step.session, now, above(index)), lanes: [lane] }; });
  return family.chainEnd === 'outside' ? [{ ...outsideLane('outside'), lanes: [lane] }] : [lane];
}

/** What passed between the session and another one, newest first, with the tool that says so. */
const exchangesSaid = (plugins: readonly PluginManifest[], { exchanges }: FamilyCounterpart, now: number): string[] =>
  exchanges.map((exchange) => `${exchangeWords(exchange)}, ${dateTimeWords(exchange.at, now)}, through ${toolName(plugins, exchange.through)}`);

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
  const plugins = useDeclaredPlugins();
  const read = useSessionFamily(projectId, sessionId);
  if (read.family === undefined) return read.isPending ? <LoadingState label="Loading the family" count={3} /> : <ErrorState error={read.error} onRetry={read.retry} />;
  const family = read.family;
  const threads = family.threads?.rows ?? [];
  const met = family.workedWith?.rows ?? [];
  const alone = family.startedBy === null && family.continues === null && read.children.length === 0 && threads.length === 0;
  const kept = read.failedOn === null ? null : <ReadKept failed={read.failedOn} label="the family" onRetry={read.retry} />;
  if (alone && met.length === 0) return <>{kept}<EmptyState title="No session started this one, and none followed it." /></>;
  const ended = chainEndWords(family.chainEnd);
  // Started by one session and continuing another: the lanes follow the launcher, and this line names the other.
  const continues = family.continues;
  const alsoContinues = family.startedBy !== null && continues !== null
    && !(!continues.outside && family.chain[0] !== undefined && familyKey(family.chain[0].session) === familyKey(continues));
  return (
    <div className="flex flex-col gap-s3 rounded-card border border-line bg-surface-1 p-s3" data-family="">
      {kept}
      <h2 className="px-s3 t-h3 text-ink">Who started what</h2>
      <LaneTimeline lanes={familyLanes(family, read.children, now)} label="Family" now={now} />
      {ended !== null && <p className="px-s3 t-small text-muted">{ended}</p>}
      {alsoContinues && (
        <p className="px-s3 t-small text-muted" data-family-continues="">
          This session also continues <RelatedName family={family} related={continues!} />.
        </p>
      )}
      {(read.children.length > 0 || read.hasNextPage) && (
        <ShowMore shown={read.children.length} noun={read.children.length === 1 ? 'session after it' : 'sessions after it'} hasMore={read.hasNextPage}
          pending={read.isFetchingNextPage} onMore={() => void read.fetchNextPage({ cancelRefetch: false })} />
      )}
      {family.chain.length > 0 && <Siblings projectId={projectId} sessionId={sessionId} parent={family.chain[0]!.session} now={now} />}
      {met.length > 0 && (
        <section aria-label="Worked with" className="flex flex-col gap-s2">
          <h2 className="px-s3 t-h3 text-ink">Worked with</h2>
          <LaneTimeline lanes={met.map((row) => sessionLane(row.session, now, exchangesSaid(plugins, row, now)))} label="Worked with" now={now} />
          {family.workedWith?.more && <p className="px-s3 t-small text-muted">Only the newest are shown.</p>}
        </section>
      )}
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
  if (!open) return <Button variant="ghost" size="sm" className="self-start" onClick={() => setOpen(true)}>{`Other sessions after ${parent.label}`}</Button>;
  return <SiblingList projectId={projectId} sessionId={sessionId} parent={parent} now={now} />;
}

function SiblingList({ projectId, sessionId, parent, now }: { projectId: string; sessionId: string; parent: FamilySession; now: number }) {
  const read = useSessionFamily(projectId, sessionId, parent.sessionId);
  if (read.family === undefined) return read.isPending ? <LoadingState label="Loading the sessions beside this one" count={2} /> : <ErrorState error={read.error} onRetry={read.retry} />;
  const lanes = read.children.map((child) => sessionLane(child.session, now, [CHILD_WORDS[child.relation]]));
  return (
    <section aria-label="Sessions beside this one" className="flex flex-col gap-s2">
      {read.failedOn !== null && <ReadKept failed={read.failedOn} label="the sessions beside this one" onRetry={read.retry} />}
      {lanes.length === 0 ? <p className="t-small text-muted">No other session followed it.</p> : <LaneTimeline lanes={lanes} label="Sessions beside this one" now={now} />}
      {read.hasNextPage && <ShowMore shown={lanes.length} noun="sessions" hasMore pending={read.isFetchingNextPage} onMore={() => void read.fetchNextPage({ cancelRefetch: false })} />}
    </section>
  );
}

/** A related session in words: its name linked to its page, with its Project where that is another one, or the marker. */
function RelatedName({ family, related }: { family: SessionFamily; related: RelatedSession }) {
  if (related.outside) return <>{OUTSIDE_SESSION_WORDS}</>;
  // The family read names it: on the chain, or as the session it continues.
  const named = [...family.chain.map((step) => step.session), family.continued].find((session) => session !== null && familyKey(session) === familyKey(related));
  return <>
    <Link to={sessionPagePath(related.projectId, related.sessionId)} className="tap-area">{named?.label ?? 'another session'}</Link>
    {named != null && named.projectName !== null && <> in {named.projectName}</>}
  </>;
}

/** The line under a titled session's heading: who started it, by the family read. */
export function StartedByLine({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const read = useSessionFamily(projectId, sessionId);
  if (read.family === undefined) {
    return read.isPending ? <p className="t-small text-muted">Reading who started this session…</p>
      : <p className="flex flex-wrap items-center gap-s2 t-small text-muted">Who started this session could not be read. <Button size="sm" variant="ghost" onClick={read.retry}>Retry</Button></p>;
  }
  const { startedBy } = read.family;
  if (startedBy === null) return null;
  return <>
    <p className="t-small text-muted" data-started-by="">Started by <RelatedName family={read.family} related={startedBy} /></p>
    {read.failedOn === 'refresh' && <ReadKept failed="refresh" label="who started it" onRetry={read.retry} />}
  </>;
}

/** The session's relations for its About facts, from the family read: who started it, what it continues, and what it started. */
export function FamilyFacts({ projectId, sessionId }: { projectId: string; sessionId: string }) {
  const read = useSessionFamily(projectId, sessionId);
  if (read.family === undefined) {
    if (read.isPending) return null;
    return <FactRow term="Family"><span data-family-error="">Could not be read</span>{' '}<Button size="sm" variant="ghost" className="tap-area" onClick={read.retry}>Retry</Button></FactRow>;
  }
  const family = read.family;
  const more = read.hasNextPage;
  // Counted from the pages read; "or more" while another page follows.
  const counted = (relation: FamilyRelation) => {
    const n = read.children.filter((child) => child.relation === relation).length;
    return n === 0 ? null : `${count(n, 'session')}${more ? ' or more' : ''}`;
  };
  const toFamily = `?${new URLSearchParams({ tab: 'family' })}`;
  const started = counted('started_by');
  const continuedBy = counted('continues');
  return (
    <>
      {read.failedOn === 'refresh' && <FactRow term="Family"><ReadKept failed="refresh" label="the family" onRetry={read.retry} /></FactRow>}
      {family.startedBy !== null && <FactRow term="Started by"><RelatedName family={family} related={family.startedBy} /></FactRow>}
      {family.continues !== null && <FactRow term="Continues"><RelatedName family={family} related={family.continues} /></FactRow>}
      {started !== null && <FactRow term="Started"><Link to={toFamily} className="tap-area">{started}</Link></FactRow>}
      {continuedBy !== null && <FactRow term="Continued by"><Link to={toFamily} className="tap-area">{continuedBy}</Link></FactRow>}
      {started === null && continuedBy === null && more && <FactRow term="After it"><Link to={toFamily} className="tap-area">More sessions</Link></FactRow>}
      {(family.threads?.rows.length ?? 0) > 0 && <FactRow term="Ran inside it">{`${count(family.threads!.rows.length, 'sub-agent')}${family.threads!.more ? ' or more' : ''}`}</FactRow>}
    </>
  );
}
