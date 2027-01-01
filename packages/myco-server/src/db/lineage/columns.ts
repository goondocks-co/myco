/**
 * The only SQL that turns what a session's start recorded into a relation. A relation is read as whether the session's
 * own start recorded one and, apart from that, the id of the related session only when it is live in the same Project.
 * The stored id itself is never selected for a caller.
 */
import type { FamilyRelation } from '@goondocks/myco-shared/session-family';
import type { RelationalStore } from '../../core/adapters.js';
import { first, read, readSet } from '../index.js';
import { notTombstonedSql } from '../session-read-model.js';

/** The stored column each relation reads, and the index its children are read through, ordered by start then id. */
export const RELATION: Record<FamilyRelation, { column: string; index: string }> = {
  started_by: { column: 'launch_parent_session_id', index: 'idx_sessions_launch_activity' },
  continues: { column: 'parent_session_id', index: 'idx_sessions_parent_activity' },
};

/** Whether `alias` records a relation of this kind to a session other than itself. */
export const recordedSql = (alias: string, kind: FamilyRelation): string =>
  `(${alias}.${RELATION[kind].column} IS NOT NULL AND ${alias}.${RELATION[kind].column}<>${alias}.session_id)`;

/** Whether `alias` was started with work another session gave: the start that carried it is the session's first. */
const startedWithWorkSql = (alias: string): string => `EXISTS(SELECT 1 FROM session_evidence w WHERE w.project_id=${alias}.project_id AND w.session_id=${alias}.session_id
    AND w.kind='took_work' AND w.other_session='' AND w.start_at=${alias}.started_at)`;
/** Whether another session opened `alias`, by starting it or by giving the work it was started with: its opening turn is then that one's words. */
export const openedByAnotherSql = (alias: string): string => `(${startNamesStarterSql(alias)} OR ${startedWithWorkSql(alias)})`;

const driven = read<[project: string, session: string], { driven: number }>({ name: 'sessionFamily.drivenByPerson', sql:
  `SELECT NOT (${recordedSql('s', 'started_by')} OR ${startedWithWorkSql('s')}) AS driven FROM sessions s WHERE s.project_id=?1 AND s.session_id=?2 AND s.started_at IS NOT NULL` });
/** Whether a person drives the session: its start is stored and records no other session that started it or gave it its work. A session whose start has not arrived is not known to be. */
export const drivenByPerson = async (db: RelationalStore, project: string, session: string): Promise<boolean> => (await first(db, driven.bind(project, session)))?.driven === 1;

/** The related session's id when it is a live session of `alias`'s own Project; null otherwise, whatever is stored. */
const resolvedSql = (alias: string, kind: FamilyRelation): string =>
  `(SELECT lead.session_id FROM sessions lead WHERE lead.project_id=${alias}.project_id
    AND lead.session_id=${alias}.${RELATION[kind].column} AND lead.session_id<>${alias}.session_id AND ${notTombstonedSql('lead')})`;

/** A relation as the projection reads it: `<as>_recorded` (0 or 1) and `<as>_session`, the resolved id or null. */
export const relatedSessionColumns = (alias: string, kind: FamilyRelation, as: string): string =>
  `${recordedSql(alias, kind)} AS ${as}_recorded, ${resolvedSql(alias, kind)} AS ${as}_session`;

/** Both relations of a session, as `started_by_*` and `continues_*`. */
export const familyRelationColumns = (alias: string): string =>
  `${relatedSessionColumns(alias, 'started_by', 'started_by')}, ${relatedSessionColumns(alias, 'continues', 'continues')}`;

/** Whether the start of `alias` names a session that started it, whichever it is. */
export const startNamesStarterSql = (alias: string): string => `${alias}.launch_parent_session_id IS NOT NULL`;

/** The live session of `alias`'s own Project that started it, as `launcher`. */
const starterSql = (alias: string): string => `FROM sessions launcher WHERE launcher.project_id=${alias}.project_id
    AND launcher.session_id=${alias}.launch_parent_session_id AND launcher.session_id<>${alias}.session_id AND ${notTombstonedSql('launcher')}`;

/**
 * What an untitled session's label says of the one that started it, as members of a JSON object. `launched`: its start
 * records one. `by`: that one's title, null when it is untitled, deleted or elsewhere. `outside`: it is not a live
 * session of the same Project. Each is read by primary key.
 */
export const starterLabelMembers = (alias: string): string => `'launched',${alias}.launch_parent_session_id IS NOT NULL AND ${alias}.launch_parent_session_id<>${alias}.session_id,
  'by',(SELECT NULLIF(TRIM(launcher.title),'') ${starterSql(alias)}),
  'outside',NOT EXISTS(SELECT 1 ${starterSql(alias)})`;

const LAUNCHER_TITLES = read<[pairs: string], { project_id: string; session_id: string; title: string | null }>({ name: 'sessionLaunchers.titles',
  sql: `SELECT launcher.project_id,launcher.session_id,NULLIF(TRIM(launcher.title),'') AS title
    FROM (SELECT DISTINCT json_extract(value,'$[0]') AS project_id,json_extract(value,'$[1]') AS session_id FROM json_each(?1)) wanted
    CROSS JOIN sessions launcher ON launcher.project_id=wanted.project_id AND launcher.session_id=wanted.session_id
    WHERE ${notTombstonedSql('launcher')}` });

/** The titles of one page's launchers, by Project and session, in one statement keyed by primary key; an untitled, deleted or absent launcher has none. */
export async function launcherTitles(db: RelationalStore, pairs: readonly (readonly [project: string, session: string])[]): Promise<Map<string, string>> {
  if (pairs.length === 0) return new Map();
  const [found] = await readSet(db, LAUNCHER_TITLES.bind(JSON.stringify(pairs)));
  return new Map(found.filter((row) => row.title !== null).map((row) => [JSON.stringify([row.project_id, row.session_id]), row.title!]));
}
