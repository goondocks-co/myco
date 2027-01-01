/**
 * What sessions' own calls say of each other, and the only SQL that turns it into a relation. A row names the other
 * session by id alone: that is the live session by that id in the row's own Project, else the one among the Projects the
 * viewer may read. Where neither answers, the row tells nothing.
 */
import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects } from '../../read/scope.js';
import { bindAdmitted } from '../auth/admitted-page.js';
import { admittedProjectsSql } from '../auth/visibility.js';
import { commit, readSet, write } from '../index.js';
import { notTombstonedSql } from '../session-read-model.js';
import { slottedRead } from '../slotted-read.js';

export interface HandedWork { projectId: string; sessionId: string; source: string; exchange: string; from: string; at: number }

const handed = write<[project: string, session: string, source: string, exchange: string, from: string, at: number]>({ name: 'lineage.handedWork', sql:
  `INSERT INTO session_evidence(project_id,session_id,kind,source,exchange,other_session,at)
    SELECT s.project_id,s.session_id,'took_work',?3,?4,?5,?6 FROM sessions s
      WHERE s.project_id=?1 AND s.session_id=?2 AND ${notTombstonedSql('s')} AND s.session_id<>?5
    ON CONFLICT DO NOTHING` });

/** Keeps that this session was given work by another. Saying it again changes nothing. */
export const keepHandedWork = (db: RelationalStore, { projectId, sessionId, source, exchange, from, at }: HandedWork): Promise<unknown> =>
  commit(db, handed.bind(projectId, sessionId, source, exchange, from, at));

/** One exchange of the session read with another: who gave, through which tool, and the work's name where Myco holds it. */
export interface ExchangeRow { project_id: string; session_id: string; given: number; source: string; title: string | null; at: number }

const LIVE_ELSEWHERE = `(SELECT MIN(o.project_id) FROM sessions o INDEXED BY idx_sessions_telemetry_id
    WHERE o.session_id=e.other_session AND ${notTombstonedSql('o')} AND o.project_id IN (SELECT project_id FROM v) GROUP BY o.session_id HAVING COUNT(*)=1)`;
/** The Project of the session a row names, for this viewer. */
const NAMED = `COALESCE((SELECT o.project_id FROM sessions o WHERE o.project_id=e.project_id AND o.session_id=e.other_session AND ${notTombstonedSql('o')}), ${LIVE_ELSEWHERE})`;
const TITLE = `CASE e.source WHEN 'myco' THEN (SELECT NULLIF(TRIM(p.title),'') FROM plans p WHERE p.project_id=e.project_id AND p.plan_key=e.exchange AND ${notTombstonedSql('p')}) END AS title`;

const EXCHANGES = slottedRead<ExchangeRow>('lineage.exchanges',
  `WITH v(project_id) AS (${admittedProjectsSql(true)})
  SELECT * FROM (
    SELECT ${NAMED} AS project_id,e.other_session AS session_id,0 AS given,e.source,${TITLE},e.at FROM session_evidence e
      WHERE e.project_id={project} AND e.session_id={session}
    UNION ALL
    SELECT e.project_id,e.session_id,1 AS given,e.source,${TITLE},e.at FROM session_evidence e INDEXED BY idx_session_evidence_other
      WHERE e.other_session={session} AND e.project_id IN (SELECT project_id FROM v) AND ${NAMED}={project}
        AND EXISTS (SELECT 1 FROM sessions r WHERE r.project_id=e.project_id AND r.session_id=e.session_id AND ${notTombstonedSql('r')}))
  WHERE project_id IS NOT NULL ORDER BY at DESC,project_id,session_id LIMIT {limit}`);

/** What the session exchanged with others, newest first, as `viewer` may see it. */
export async function exchangesOf(db: RelationalStore, viewer: AdmittedProjects, { project, session, limit }: { project: string; session: string; limit: number }): Promise<ExchangeRow[]> {
  const [rows] = await readSet(db, bindAdmitted(EXCHANGES, viewer, { project, session, limit }));
  return rows;
}
