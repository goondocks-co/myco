import { useState } from 'react';
import { Button, ItemLink, EmptyState, ErrorState, LaneTimeline, LoadingState, type Lane } from '../../design';
import {
  useSessionLineage,
  type LineageEdge,
  type LineageNode,
  type SessionLineage,
} from '../../hooks/use-sessions';
import { SessionInvocations } from './Invocations';
import { projectPath } from '../../routes/nav';
import { agentName } from './words';
import { clockWords, dateTimeWords } from '@goondocks/myco-shared/time-words';
import { quietWords, sessionState } from '../../lib/session-state';

/** The name of a session a record names but the Project does not hold. */
export const NOT_CAPTURED_NAME = 'A session not captured here';

/** A related session's page; it opens on its conversation. */
export function sessionPagePath(projectId: string, sessionId: string): string {
  return projectPath(projectId, `/sessions/${encodeURIComponent(sessionId)}`);
}

/** A node's name as the lineage shows it. */
export function lineageName(node: LineageNode | undefined): string {
  return node === undefined || !node.captured ? NOT_CAPTURED_NAME : (node.label ?? 'Untitled session');
}

/** How many sessions under one parent show before the rest fold behind "Show all". */
export const LINEAGE_SIBLINGS_SHOWN = 5;

/** Who reported a launch: the sender it names itself, else the key it reported with. */
const reportedBy = (edge: LineageEdge) => `reported by ${edge.serviceName || edge.keyLabel || 'an OpenTelemetry key'}`;
/** Which key made a disputed report: disagreeing reports are told apart by key. */
const reportedWith = (edge: LineageEdge) =>
  `reported by ${edge.keyLabel ?? 'an OpenTelemetry key'}${edge.serviceName ? ` (sender claims ${edge.serviceName})` : ''}`;
/** A launcher in another Project than the session it launched is never named, whoever reads: the edge stays. */
const ANOTHER_AGENT = 'another agent';
const ANOTHER_PROJECT_LAUNCH = 'Launched by a session in another Project';
/** A session in another Project is never named in this one's lineage. */
const ANOTHER_PROJECT_SESSION = 'A session in another Project';
const crossProject = (edge: LineageEdge, projectId: string) => (edge.parentProjectId ?? projectId) !== (edge.childProjectId ?? projectId);

/** How a child stands to one of its parents, in words. */
function parentWords(edge: LineageEdge, parent: string): string {
  if (edge.kind === 'launched')
    return `Launched by ${parent}${edge.source === 'telemetry' ? ` · ${reportedBy(edge)}` : ''}`;
  return `Continues ${parent}${edge.reason === null ? '' : ` (${edge.reason})`}`;
}

/** A node's span in words; an open one by the shared Live rule (`sessionState`), never by an end it no longer has. */
function spanWords(node: LineageNode, now: number): string {
  if (node.startedAt === null) return 'Times not captured';
  const started = dateTimeWords(node.startedAt, now);
  if (node.endedAt === null) {
    if (node.lastActiveAt === null) return `${started} – no end recorded`;
    const state = sessionState({ endedAt: null, lastActiveAt: node.lastActiveAt }, now);
    return state.kind === 'live' ? `${started} – Live` : `${started} · ${quietWords(node.lastActiveAt, now)}`;
  }
  const sameDay = new Date(node.startedAt).toDateString() === new Date(node.endedAt).toDateString();
  return `${dateTimeWords(node.startedAt, now)} – ${sameDay ? clockWords(node.endedAt) : dateTimeWords(node.endedAt, now)}`;
}

const sessionKey = (projectId: string, sessionId: string) => JSON.stringify([projectId, sessionId]);

/**
 * The lineage as nested lanes: each node under the one it is placed under, every parent named in its detail by its
 * title. Unless `showAll`, a parent shows its first `LINEAGE_SIBLINGS_SHOWN` children and the one leading to the
 * current session; `hidden` counts the sessions folded away.
 */
export function lineageLanes(lineage: SessionLineage, projectId: string, now: number, showAll = true): { lanes: Lane[]; hidden: number } {
  const byId = new Map(
    lineage.nodes.map((node) => [sessionKey(node.projectId ?? projectId, node.sessionId), node]),
  );
  const lanes = new Map<string, Lane & { lanes: Lane[] }>();
  const roots: Lane[] = [];
  for (const node of lineage.nodes) {
    const relations = lineage.edges
      .filter(
        (edge) =>
          edge.childId === node.sessionId &&
          (edge.childProjectId ?? projectId) === (node.projectId ?? projectId),
      )
      .map((edge) => {
        const parent = byId.get(sessionKey(edge.parentProjectId ?? projectId, edge.parentId));
        // Mid-sentence, a parent with no captured title reads in lower case.
        return parentWords(edge, crossProject(edge, projectId) ? ANOTHER_AGENT : parent?.captured ? lineageName(parent) : 'a session not captured here');
      });
    const elsewhere = (node.projectId ?? projectId) !== projectId;
    const lane: Lane & { lanes: Lane[] } = {
      key: sessionKey(node.projectId ?? projectId, node.sessionId),
      name: elsewhere ? ANOTHER_PROJECT_SESSION : lineageName(node),
      ...(node.captured && !node.current && !elsewhere
        ? { to: sessionPagePath(node.projectId ?? projectId, node.sessionId) }
        : {}),
      detail: node.captured
        ? [...(node.current ? ['This session'] : []), agentName(node.agent), ...relations].join(' · ')
        : relations.join(' · ') || undefined,
      when: spanWords(node, now),
      start: node.startedAt,
      end: node.endedAt ?? (node.lastActiveAt !== null && sessionState({ endedAt: null, lastActiveAt: node.lastActiveAt }, now).kind === 'quiet' ? node.lastActiveAt : null),
      current: node.current,
      lanes: [],
    };
    lanes.set(lane.key, lane);
    const parent =
      node.placedUnder === null
        ? undefined
        : lanes.get(sessionKey(node.placedUnder.parentProjectId ?? projectId, node.placedUnder.parentId));
    if (parent === undefined) roots.push(lane);
    else parent.lanes.push(lane);
  }
  // This session leads the sessions launched beside it, whatever its time.
  const currentFirst = (list: readonly Lane[]): Lane[] => [...list.filter((lane) => lane.current), ...list.filter((lane) => !lane.current)]
    .map((lane) => ({ ...lane, lanes: currentFirst(lane.lanes ?? []) }));
  const ordered = currentFirst(roots);
  if (showAll) return { lanes: ordered, hidden: 0 };
  const holdsCurrent = (lane: Lane): boolean => lane.current === true || (lane.lanes ?? []).some(holdsCurrent);
  const fold = (list: readonly Lane[]): Lane[] => {
    const lead = list[0]?.current === true ? 1 : 0;
    const kept = list.filter((lane, at) => at < LINEAGE_SIBLINGS_SHOWN + lead || holdsCurrent(lane));
    return kept.map((lane) => ({ ...lane, lanes: fold(lane.lanes ?? []) }));
  };
  const folded = fold(ordered);
  // Folded lanes hide their own families too.
  const count = (list: readonly Lane[]): number => list.reduce((sum, lane) => sum + 1 + count(lane.lanes ?? []), 0);
  return { lanes: folded, hidden: count(roots) - count(folded) };
}

/** The session's family over its parent and child sessions, the session itself marked. */
function SessionFamily({
  projectId,
  sessionId,
  now,
}: {
  projectId: string;
  sessionId: string;
  now: number;
}) {
  const lineage = useSessionLineage(projectId, sessionId);
  const [showAll, setShowAll] = useState(false);
  if (lineage.isPending) return <LoadingState label="Loading the lineage" count={3} />;
  if (lineage.error) return <ErrorState error={lineage.error} onRetry={() => void lineage.refetch()} />;
  if (lineage.data.nodes.length <= 1 && !lineage.data.reports?.length)
    return <EmptyState title="No parent or child sessions were recorded for this session." />;
  const labelFor = (sessionId: string, project: string | undefined) =>
    lineageName(
      lineage.data.nodes.find(
        (node) =>
          sessionKey(node.projectId ?? projectId, node.sessionId) ===
          sessionKey(project ?? projectId, sessionId),
      ),
    );
  return (
    <div className="flex flex-col gap-s3 rounded-card border border-line bg-surface-1 p-s3" data-lineage="">
      {lineage.data.reports?.length ? (
        <div>
          <p>Reports disagree about a parent. No disputed parent is selected.</p>
          <ul>
            {lineage.data.reports.map((report, index) => (
              <li key={index}>
                {labelFor(report.childId, report.childProjectId)}:{' '}
                reported parent{' '}
                {crossProject(report, projectId) ? ANOTHER_AGENT : labelFor(report.parentId, report.parentProjectId)} · {reportedWith(report)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <LineageList lineage={lineage.data} projectId={projectId} now={now} showAll={showAll} onShowAll={() => setShowAll(true)} />
      {lineage.data.truncated && (
        <p className="px-s3 t-small text-muted">
          Only part of this family is shown: it reaches past what one page reads.
        </p>
      )}
    </div>
  );
}

/** The family's lanes, siblings past the first few folded behind "Show all" until it is pressed. */
function LineageList({ lineage, projectId, now, showAll, onShowAll }: { lineage: SessionLineage; projectId: string; now: number; showAll: boolean; onShowAll: () => void }) {
  const { lanes, hidden } = lineageLanes(lineage, projectId, now, showAll);
  return (
    <>
      <LaneTimeline lanes={lanes} label="Lineage" now={now} />
      {hidden > 0 && (
        <Button variant="ghost" size="sm" className="self-start" onClick={onShowAll}>
          {`Show all ${lineage.nodes.length} sessions`}
        </Button>
      )}
    </>
  );
}

/** Session-level reports accompany the family rather than individual turns. */
export function SessionLineageTab(props: { projectId: string; sessionId: string; now: number }) {
  return <div className="flex flex-col gap-s3"><SessionFamily {...props} /><SessionInvocations {...props} /></div>;
}

/**
 * The launch line under a titled session's heading: "Launched by <launcher's title>", the title its link, when this
 * Project holds the launcher and it has a title; otherwise who launched it, as far as Myco knows.
 */
export function LaunchParent({ projectId, sessionId, anotherProject = false }: { projectId: string; sessionId: string; anotherProject?: boolean }) {
  const family = useSessionLineage(projectId, sessionId);
  const edge = family.data?.edges.find(edge => edge.childId === sessionId && (edge.childProjectId ?? projectId) === projectId && edge.kind === 'launched');
  const parent = edge === undefined ? undefined : family.data?.nodes.find(node => node.sessionId === edge.parentId && (node.projectId ?? projectId) === (edge.parentProjectId ?? projectId));
  return <p className="t-small text-muted">{anotherProject ? ANOTHER_PROJECT_LAUNCH : family.error
    ? <>Launched by another agent · <span>Launch session could not be read.</span></>
    : family.isPending ? 'Reading launch session…'
    : edge !== undefined && crossProject(edge, projectId) ? ANOTHER_PROJECT_LAUNCH
    : parent?.captured && parent.title !== null
      ? <>Launched by <ItemLink to={sessionPagePath(parent.projectId ?? projectId, parent.sessionId)}>{lineageName(parent)}</ItemLink></>
      : `Launched by ${ANOTHER_AGENT}`}</p>;
}
