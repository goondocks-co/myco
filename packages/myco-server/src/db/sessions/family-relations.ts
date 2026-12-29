/**
 * The projection's columns: how every read that names a related session spells it. A relation is read as whether the
 * session's own start recorded one and, apart from that, the id of the related session only when it is live in the
 * same Project. The stored id itself is never selected for a caller.
 */
import type { FamilyRelation } from '@goondocks/myco-shared/session-family';
import type { RelationalStore } from '../../core/adapters.js';
import { first, read } from '../index.js';
import { notTombstonedSql } from '../session-read-model.js';

/** The stored column each relation reads, and the index its children are read through, ordered by start then id. */
export const RELATION: Record<FamilyRelation, { column: string; index: string }> = {
  started_by: { column: 'launch_parent_session_id', index: 'idx_sessions_launch_activity' },
  continues: { column: 'parent_session_id', index: 'idx_sessions_parent_activity' },
};

/** Whether `alias` records a relation of this kind to a session other than itself. */
export const recordedSql = (alias: string, kind: FamilyRelation): string =>
  `(${alias}.${RELATION[kind].column} IS NOT NULL AND ${alias}.${RELATION[kind].column}<>${alias}.session_id)`;

const driven = read<[project: string, session: string], { driven: number }>({ name: 'sessionFamily.drivenByPerson', sql:
  `SELECT ${recordedSql('s', 'started_by')}=0 AS driven FROM sessions s WHERE s.project_id=?1 AND s.session_id=?2 AND s.started_at IS NOT NULL` });
/** Whether a person drives the session: its start is stored and records no other session that started it. A session whose start has not arrived is not known to be. */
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

/** A relation's two columns as the projection takes them. */
export interface RelationColumns { started_by_recorded: number; started_by_session: string | null; continues_recorded: number; continues_session: string | null }

