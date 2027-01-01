/**
 * The statements behind a session's family. Every column that names a related session is spelled by
 * `relatedSessionColumns`, which looks the stored id up in the session's own Project: a read answers whether a relation
 * was recorded and, apart from that, only the id of a live session there; `elsewhere.ts` answers for the viewer's other
 * Projects. The stored id itself is never selected, so no caller can return an id that did not resolve.
 */
import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects } from '../../read/scope.js';
import { admittedPageSql, bindAdmitted } from '../auth/admitted-page.js';
import { read, readSet } from '../index.js';
import { slottedRead } from '../slotted-read.js';
import { readsSeveral } from './elsewhere.js';
import { notTombstonedSql } from '../session-read-model.js';
import { activityAt, occurredAt, presentedCompletionAt } from '../session-dates.js';
import { firstPromptSql, labelFallbackSql, PRESENTED_STARTED_AT } from '../sessions/browse.js';
import type { FamilyRelation } from '@goondocks/myco-shared/session-family';
import type { RelationColumns } from '../../core/lineage/relations.js';
import { familyRelationColumns, recordedSql, RELATION } from './columns.js';

/** A live session of the Project with the facts a family names it by, and its own relations. */
export interface FamilySessionRow extends RelationColumns {
  project_id: string;
  session_id: string;
  agent: string | null;
  title: string | null;
  first_prompt: string | null;
  started_at: number | null;
  ended_at: number | null;
  activity_at: number;
  /** `labelFallbackSql`'s JSON; null for a titled session. */
  label_fallback: string | null;
}

const sessionFacts = (quiet: string) => `s.project_id, s.session_id, s.agent, s.title, ${firstPromptSql('s')} AS first_prompt, ${PRESENTED_STARTED_AT} AS started_at,
  ${presentedCompletionAt(quiet, 's.')} AS ended_at, ${activityAt('s.')} AS activity_at, ${labelFallbackSql('s')} AS label_fallback, ${familyRelationColumns('s')}`;

/** The most sessions the chain above a session holds before the read stops and says so. */
export const FAMILY_CHAIN_DEPTH = 32;

/** One session of the chain: `depth` steps above the anchor (the anchor itself at 0), the relation that reached it, and its facts. */
export interface FamilyChainRow extends FamilySessionRow { depth: number; relation: FamilyRelation | null }

/** The stored lead a step follows: "started by" when the start recorded one, "continues" otherwise. */
const followedColumn = (alias: string) => `CASE WHEN ${recordedSql(alias, 'started_by')} THEN ${alias}.launch_parent_session_id ELSE ${alias}.parent_session_id END`;
const followedRelation = (alias: string) => `CASE WHEN ${recordedSql(alias, 'started_by')} THEN 'started_by' ELSE 'continues' END`;

/**
 * The live session and the live sessions above it, nearest first: each one's lead looked up in the same Project. The
 * walk stops at a session whose lead is not a live session there, at a session already on the chain, and after
 * `FAMILY_CHAIN_DEPTH` steps; each step reads one row by key. Empty when the Project holds no live session by that id.
 */
const chain = read<[project: string, session: string, quiet: number | null], FamilyChainRow>({ name: 'sessionFamily.chain', sql:
  `WITH RECURSIVE walk(session_id, depth, relation, seen) AS (
    SELECT s.session_id, 0, NULL, '|' || s.session_id || '|' FROM sessions s WHERE s.project_id=?1 AND s.session_id=?2 AND ${notTombstonedSql('s')}
    UNION ALL
    SELECT lead.session_id, w.depth+1, ${followedRelation('here')}, w.seen || lead.session_id || '|' FROM walk w
      CROSS JOIN sessions here ON here.project_id=?1 AND here.session_id=w.session_id
      CROSS JOIN sessions lead ON lead.project_id=?1 AND lead.session_id=${followedColumn('here')}
      WHERE w.depth<${FAMILY_CHAIN_DEPTH} AND instr(w.seen, '|' || lead.session_id || '|')=0 AND ${notTombstonedSql('lead')})
  SELECT w.depth, w.relation, ${sessionFacts('?3')} FROM walk w CROSS JOIN sessions s ON s.project_id=?1 AND s.session_id=w.session_id
    ORDER BY w.depth` });

export async function familyChain(db: RelationalStore, project: string, session: string, quiet: number | null): Promise<FamilyChainRow[]> {
  const [rows] = await readSet(db, chain.bind(project, session, quiet));
  return rows;
}

/** The instant children are ordered by, spelled as the activity indexes spell it, with the id breaking ties. */
const AT = occurredAt('s.');

/** One live session of the Project by key, with its facts and the instant it is ordered by. */
const one = read<[project: string, session: string, quiet: number | null], FamilySessionRow & { at: number }>({ name: 'sessionFamily.session', sql:
  `SELECT ${AT} AS at, ${sessionFacts('?3')} FROM sessions s WHERE s.project_id=?1 AND s.session_id=?2 AND ${notTombstonedSql('s')}` });

/** The live session by key, or null: one row read. */
export async function familySession(db: RelationalStore, project: string, session: string, quiet: number | null): Promise<(FamilySessionRow & { at: number }) | null> {
  const [rows] = await readSet(db, one.bind(project, session, quiet));
  return rows[0] ?? null;
}

const several = read<[sessions: string, quiet: number | null], FamilySessionRow>({ name: 'sessionFamily.sessions', sql:
  `SELECT ${sessionFacts('?2')} FROM json_each(?1) k CROSS JOIN sessions s ON s.project_id=json_extract(k.value,'$[0]') AND s.session_id=json_extract(k.value,'$[1]') AND ${notTombstonedSql('s')}` });

/** The live sessions among these, by Project and id, in one statement. */
export async function familySessions(db: RelationalStore, keys: readonly (readonly [project: string, session: string])[], quiet: number | null): Promise<FamilySessionRow[]> {
  if (keys.length === 0) return [];
  const [rows] = await readSet(db, several.bind(JSON.stringify(keys), quiet));
  return rows;
}

/** A child of the parent the page lists, with the instant it is ordered by. */
export interface FamilyChildRow extends FamilySessionRow { at: number; relation: FamilyRelation }

/** Where a page of children ends: its last child's start, id and Project, the order they are listed in. */
export interface ChildKey { at: number; sessionId: string; projectId: string }

type ChildKeys = [project: string, parent: string, quiet: number | null, limit: number];
const childPage = (kind: FamilyRelation) => {
  const { column, index } = RELATION[kind];
  const sql = (boundary: string) => `SELECT ${AT} AS at, '${kind}' AS relation, ${sessionFacts('?3')} FROM sessions s INDEXED BY ${index}
    WHERE s.project_id=?1 AND s.${column}=?2 AND s.session_id<>?2 ${boundary} AND ${notTombstonedSql('s')}
    ORDER BY ${AT}, s.session_id LIMIT ?4`;
  const family = kind === 'started_by' ? 'started' : 'continued';
  const first = read<ChildKeys, FamilyChildRow>({ name: `sessionFamily.${family}First`, sql: sql('') });
  const after = read<[...ChildKeys, at: number, session: string, after: string], FamilyChildRow>({ name: `sessionFamily.${family}After`,
    // The range term seeks the index to the cursor's instant; the row-value comparison alone filters without seeking.
    sql: sql(`AND ${AT}>=?5 AND (${AT},s.session_id,s.project_id)>(?5,?6,?7)`) });
  return (keys: ChildKeys, from: ChildKey | null) =>
    from === null ? first.bind(...keys) : after.bind(...keys, from.at, from.sessionId, from.projectId);
};
const STARTED = childPage('started_by');
const CONTINUED = childPage('continues');

/**
 * Children in the viewer's other Projects, each Project seeking its own next ones. They are this parent's only where its
 * id names it to them: where no other Project the viewer may read holds a live session by that id.
 */
const childPageElsewhere = (kind: FamilyRelation) => {
  const { column, index } = RELATION[kind];
  const page = (name: string, initial?: readonly string[]) => slottedRead<FamilyChildRow>(`sessionFamily.${kind === 'started_by' ? 'started' : 'continued'}Elsewhere${name}`, admittedPageSql({
    archived: true, keys: [[AT, 'k_at'], ['s.session_id', 'k_id']], range: 'ascendingNullsFirst', order: 'k_at,k_id,k_project', take: '{limit}', initial,
    source: `sessions s INDEXED BY ${index} WHERE s.project_id=v.project_id AND s.${column}={parent} AND s.session_id<>{parent} AND ${notTombstonedSql('s')}`,
    eligible: `v.project_id<>{project} AND NOT EXISTS (SELECT 1 FROM sessions twin INDEXED BY idx_sessions_telemetry_id
      WHERE twin.session_id={parent} AND twin.project_id<>{project} AND ${notTombstonedSql('twin')} AND twin.project_id IN (SELECT project_id FROM v))`,
    select: `SELECT top.k_at AS at, '${kind}' AS relation, ${sessionFacts('{quiet}')} FROM top CROSS JOIN sessions s ON s.project_id=top.k_project AND s.session_id=top.k_id`,
  }));
  const first = page('First'), after = page('After', [`${AT}>={at}`, `(${AT},s.session_id,s.project_id)>({at},{id},{after})`]);
  return (viewer: AdmittedProjects, values: { project: string; parent: string; quiet: number | null; limit: number }, from: ChildKey | null) =>
    from === null ? bindAdmitted(first, viewer, values) : bindAdmitted(after, viewer, { ...values, at: from.at, id: from.sessionId, after: from.projectId });
};
const STARTED_ELSEWHERE = childPageElsewhere('started_by');
const CONTINUED_ELSEWHERE = childPageElsewhere('continues');

/** The newest `limit` live children by one relation, newest first: the same index read backwards. */
const newestPage = (kind: FamilyRelation) => {
  const { column, index } = RELATION[kind];
  return read<ChildKeys, FamilyChildRow>({ name: `sessionFamily.${kind === 'started_by' ? 'started' : 'continued'}Newest`, sql:
    `SELECT ${AT} AS at, '${kind}' AS relation, ${sessionFacts('?3')} FROM sessions s INDEXED BY ${index}
      WHERE s.project_id=?1 AND s.${column}=?2 AND s.session_id<>?2 AND ${notTombstonedSql('s')}
      ORDER BY ${AT} DESC, s.session_id DESC LIMIT ?4` });
};
const STARTED_NEWEST = newestPage('started_by');
const CONTINUED_NEWEST = newestPage('continues');

/** At most `limit` of `parent`'s newest live children from each relation: two statements, each reading its own rows. */
export async function newestFamilyChildren(db: RelationalStore, request: { project: string; parent: string; limit: number }): Promise<FamilyChildRow[]> {
  const keys: ChildKeys = [request.project, request.parent, null, request.limit];
  const pages = await readSet(db, STARTED_NEWEST.bind(...keys), CONTINUED_NEWEST.bind(...keys));
  return pages.flat();
}

/**
 * The live sessions whose start names `parent`, by either relation, in its own Project and in the others the viewer may
 * read, after `from` in order of start, id and Project: at most `limit` from each statement. Each statement seeks its index to the cursor's instant, so a page reads
 * its own rows (and any deleted children not yet removed among them) on the first page and every later one alike,
 * however many children come before it.
 */
export async function familyChildren(db: RelationalStore, viewer: AdmittedProjects, { from, ...request }: { project: string; parent: string; quiet: number | null; limit: number; from: ChildKey | null }): Promise<FamilyChildRow[]> {
  const keys: ChildKeys = [request.project, request.parent, request.quiet, request.limit];
  const own = [STARTED(keys, from), CONTINUED(keys, from)] as const;
  const pages = readsSeveral(viewer) ? await readSet(db, ...own, STARTED_ELSEWHERE(viewer, request, from), CONTINUED_ELSEWHERE(viewer, request, from)) : await readSet(db, ...own);
  return pages.flat();
}

/** One thread inside a session: a sub-agent its harness recorded, never a session of its own. */
export interface FamilyThreadRow { thread_id: string; source: 'transcript' | 'hook'; label: string | null; at: number }

const threads = read<[project: string, session: string, limit: number], FamilyThreadRow>({ name: 'sessionFamily.threads', sql:
  `SELECT thread_id, source, label, at FROM (
    SELECT * FROM (SELECT t.transcript_id AS thread_id, 'transcript' AS source, NULL AS label, t.first_received_at AS at
      FROM transcripts t INDEXED BY idx_publication_transcripts
      WHERE t.project_id=?1 AND t.session_id=?2 AND (CASE t.role WHEN 'subagent' THEN 1 ELSE 0 END)=1
      ORDER BY t.first_received_at, t.transcript_id LIMIT ?3)
    UNION ALL
    SELECT * FROM (SELECT e.event_id AS thread_id, 'hook' AS source, json_extract(e.payload,'$.agentType') AS label, e.created_at AS at
      FROM events e INDEXED BY idx_events_subagent_start
      WHERE e.project_id=?1 AND e.session_id=?2 AND e.kind='subagent.start' LIMIT ?3))
  ORDER BY at, thread_id LIMIT ?3` });

/** At most `limit` threads recorded inside the session, each source read in its index's order, then ordered by when each was first heard. */
export async function familyThreads(db: RelationalStore, project: string, session: string, limit: number): Promise<FamilyThreadRow[]> {
  const [rows] = await readSet(db, threads.bind(project, session, limit));
  return rows;
}
