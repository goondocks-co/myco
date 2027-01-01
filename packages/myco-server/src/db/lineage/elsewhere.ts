/**
 * Which session a start names when its own Project does not hold it: the one live session by that id among the other
 * Projects the viewer may read. None, or more than one, is not told, so nothing in a Project they may not read can
 * change the answer, and two that they may read are never guessed between. The stored id is never selected.
 */
import type { FamilyRelation } from '@goondocks/myco-shared/session-family';
import type { RelationalStore } from '../../core/adapters.js';
import type { Elsewhere } from '../../core/lineage/relations.js';
import type { AdmittedProjects } from '../../read/scope.js';
import { bindAdmitted } from '../auth/admitted-page.js';
import { admittedProjectsSql } from '../auth/visibility.js';
import { read, readSet } from '../index.js';
import { notTombstonedSql } from '../session-read-model.js';
import { slottedRead } from '../slotted-read.js';
import { RELATION } from './columns.js';

const LEADS = slottedRead<{ project_id: string; session_id: string; kind: FamilyRelation; lead_project: string; lead_session: string; title: string | null }>('lineage.leadsElsewhere',
  `WITH v(project_id) AS (${admittedProjectsSql(true)}),
    asked AS (SELECT DISTINCT json_extract(value,'$[0]') AS project_id,json_extract(value,'$[1]') AS session_id,json_extract(value,'$[2]') AS kind FROM json_each({asked}))
  SELECT asked.project_id,asked.session_id,asked.kind,MIN(lead.project_id) AS lead_project,MIN(lead.session_id) AS lead_session,MIN(NULLIF(TRIM(lead.title),'')) AS title
    FROM asked CROSS JOIN sessions s ON s.project_id=asked.project_id AND s.session_id=asked.session_id
    CROSS JOIN sessions lead INDEXED BY idx_sessions_telemetry_id
      ON lead.session_id=CASE asked.kind WHEN 'started_by' THEN s.${RELATION.started_by.column} ELSE s.${RELATION.continues.column} END
    WHERE lead.project_id<>s.project_id AND lead.session_id<>s.session_id AND ${notTombstonedSql('lead')} AND lead.project_id IN (SELECT project_id FROM v)
    GROUP BY asked.project_id,asked.session_id,asked.kind HAVING COUNT(*)=1`);

/** A relation its own Project did not answer. */
export interface AskedElsewhere { projectId: string; sessionId: string; kind: FamilyRelation }

export const rowKey = (projectId: string, sessionId: string): string => JSON.stringify([projectId, sessionId]);

/** Whether the viewer may read more than the one Project a row is in, so that there is an elsewhere to look. */
export const readsSeveral = (viewer: AdmittedProjects): boolean => viewer.kind === 'named' ? viewer.projectIds.length > 1 : viewer.kind === 'unrestricted' || !viewer.restriction;

/** What the viewer's other Projects answer for the relations asked, by row (`rowKey`), in one statement; none at all where there is nothing to ask. */
export async function leadsElsewhere(db: RelationalStore, viewer: AdmittedProjects, asked: readonly AskedElsewhere[]): Promise<Map<string, Elsewhere>> {
  const found = new Map<string, Elsewhere>();
  if (asked.length === 0 || !readsSeveral(viewer)) return found;
  const [rows] = await readSet(db, bindAdmitted(LEADS, viewer, { asked: JSON.stringify(asked.map(({ projectId, sessionId, kind }) => [projectId, sessionId, kind])) }));
  for (const row of rows) {
    const key = rowKey(row.project_id, row.session_id);
    found.set(key, { ...found.get(key), [row.kind]: { projectId: row.lead_project, sessionId: row.lead_session, title: row.title } });
  }
  return found;
}

const NAMES = read<[projects: string], { project_id: string; name: string }>({ name: 'lineage.projectNames',
  sql: 'SELECT p.project_id,p.name FROM json_each(?1) k CROSS JOIN projects p ON p.project_id=k.value' });

/** The names of the Projects that related sessions are in, for a viewer who was told those sessions. */
export async function projectNames(db: RelationalStore, projects: readonly string[]): Promise<Map<string, string>> {
  if (projects.length === 0) return new Map();
  const [rows] = await readSet(db, NAMES.bind(JSON.stringify([...new Set(projects)])));
  return new Map(rows.map((row) => [row.project_id, row.name]));
}
