/**
 * What sessions' own calls and starts say of each other, and the only SQL that turns it into a relation. A row that names
 * the other session by id means the live session by that id in the row's own Project, else the one among the Projects the
 * viewer may read. A row that names none is one side of an exchange: the other is whoever named the same value through
 * the same tool. Where neither answers, the row tells nothing.
 */
import type { HandedWorkEvidence, StartedWork } from '@goondocks/myco-shared/activity/handed-work';
import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects } from '../../read/scope.js';
import { storedByThisRequest } from '../capture/event-write.js';
import type { Stored } from '../capture/sessions.js';
import { bindAdmitted } from '../auth/admitted-page.js';
import { admittedProjectsSql } from '../auth/visibility.js';
import { commit, readSet, write, type Bound } from '../index.js';
import { jsonPages } from '../json-pages.js';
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

const saidByCalls = write<[project: string, session: string, rows: string]>({ name: 'lineage.saidByCalls', sql: `INSERT INTO session_evidence(project_id,session_id,kind,source,exchange,other_session,at,title)
    SELECT s.project_id,s.session_id,json_extract(j.value,'$.kind'),json_extract(j.value,'$.source'),json_extract(j.value,'$.exchange'),'',json_extract(j.value,'$.at'),json_extract(j.value,'$.title')
      FROM sessions s, json_each(?3) j WHERE s.project_id=?1 AND s.session_id=?2 AND ${notTombstonedSql('s')}
    ON CONFLICT DO UPDATE SET title=excluded.title WHERE session_evidence.title IS NULL AND excluded.title IS NOT NULL` });
/** A member counts where the plugin it is named for says so now. The earliest start that says it gives `start_at`, whichever arrives first; a call never does. */
const saidByStart = write<[project: string, session: string, rows: string, event: string, nonce: string, at: number], { applied: number }>({ name: 'lineage.saidByStart', sql:
  `INSERT INTO session_evidence(project_id,session_id,kind,source,exchange,other_session,at,start_at)
    SELECT DISTINCT s.project_id,s.session_id,'took_work',p.id,json_extract(j.value,'$.exchange'),'',?6,?6
      FROM sessions s, json_each(?3) j JOIN plugins p ON p.id=json_extract(j.value,'$.plugin') AND p.removed_at IS NULL, json_each(p.manifest,'$.lineage.handedWork.took') t
      WHERE s.project_id=?1 AND s.session_id=?2 AND ${notTombstonedSql('s')} AND json_extract(t.value,'$.started')=json_extract(j.value,'$.member') AND ${storedByThisRequest('?1', '?4', '?5')}
    ON CONFLICT DO UPDATE SET at=MIN(at,excluded.at),start_at=excluded.start_at WHERE start_at IS NULL OR excluded.start_at<start_at RETURNING 1 AS applied` });

/** What a session's calls and its start prove of work handed over, each with the time it was said. */
export type EvidenceSaid = HandedWorkEvidence & { at: number };
export const evidenceOfCalls = (projectId: string, sessionId: string, said: readonly EvidenceSaid[]): Bound[] =>
  jsonPages(said).map((page) => saidByCalls.bind(projectId, sessionId, JSON.stringify(page)));
export const evidenceOfStart = (s: Stored, work: readonly StartedWork[], at: number): Bound<{ applied: number }>[] =>
  work.length === 0 ? [] : [saidByStart.bind(s.project, s.session, JSON.stringify(work), s.event, s.nonce, at)];

/** One exchange of the session read with another: who gave, through which tool, and the work's name where Myco holds it. */
export interface ExchangeRow { project_id: string; session_id: string; given: number; source: string; title: string | null; at: number }

const liveElsewhere = (session: string) => `(SELECT MIN(o.project_id) FROM sessions o INDEXED BY idx_sessions_telemetry_id
    WHERE o.session_id=${session} AND ${notTombstonedSql('o')} AND +o.project_id IN (SELECT project_id FROM v) GROUP BY o.session_id HAVING COUNT(*)=1)`;
/** The Project of the live session that `session` names in a row of `project`, for this viewer. */
const projectNamed = (project: string, session: string) =>
  `COALESCE((SELECT o.project_id FROM sessions o WHERE o.project_id=${project} AND o.session_id=${session} AND ${notTombstonedSql('o')}), ${liveElsewhere(session)})`;
const NAMED = projectNamed('e.project_id', 'e.other_session');
/**
 * A session its own launcher started while it held the same work is that one's child, and took nothing itself: what
 * starts a session passes its surroundings on. The launcher is the session this viewer is told of as such, and no other.
 */
const TOOK_ITSELF = (x: string) => `NOT (${x}.kind='took_work' AND EXISTS (SELECT 1 FROM sessions c JOIN session_evidence l INDEXED BY idx_session_evidence_exchange
      ON l.exchange=${x}.exchange AND l.source=${x}.source AND l.kind='took_work' AND l.other_session='' AND l.session_id=c.launch_parent_session_id
        AND l.project_id=${projectNamed('c.project_id', 'c.launch_parent_session_id')}
    WHERE c.project_id=${x}.project_id AND c.session_id=${x}.session_id AND c.launch_parent_session_id<>c.session_id))`;
const TITLE = `CASE e.source WHEN 'myco' THEN (SELECT NULLIF(TRIM(p.title),'') FROM plans p WHERE p.project_id=e.project_id AND p.plan_key=e.exchange AND ${notTombstonedSql('p')}) END AS title`;

const EXCHANGES = slottedRead<ExchangeRow>('lineage.exchanges',
  `WITH v(project_id) AS (${admittedProjectsSql(true)})
  SELECT * FROM (
    SELECT ${NAMED} AS project_id,e.other_session AS session_id,0 AS given,e.source,${TITLE},e.at FROM session_evidence e
      WHERE e.project_id={project} AND e.session_id={session} AND e.other_session<>''
    UNION ALL
    SELECT e.project_id,e.session_id,1 AS given,e.source,${TITLE},e.at FROM session_evidence e INDEXED BY idx_session_evidence_other
      WHERE e.other_session={session} AND e.project_id IN (SELECT project_id FROM v) AND ${NAMED}={project}
        AND EXISTS (SELECT 1 FROM sessions r WHERE r.project_id=e.project_id AND r.session_id=e.session_id AND ${notTombstonedSql('r')})
    UNION ALL
    SELECT o.project_id,o.session_id,m.kind='gave_work' AS given,m.source,CASE m.kind WHEN 'gave_work' THEN COALESCE(m.title,o.title) ELSE COALESCE(o.title,m.title) END AS title,MAX(m.at,o.at) AS at
      FROM session_evidence m JOIN session_evidence o INDEXED BY idx_session_evidence_exchange
        ON o.exchange=m.exchange AND o.source=m.source AND o.kind=CASE m.kind WHEN 'gave_work' THEN 'took_work' ELSE 'gave_work' END AND o.other_session=''
      WHERE m.project_id={project} AND m.session_id={session} AND m.other_session='' AND NOT (o.project_id=m.project_id AND o.session_id=m.session_id)
        AND +o.project_id IN (SELECT project_id FROM v) AND ${TOOK_ITSELF('m')} AND ${TOOK_ITSELF('o')}
        AND EXISTS (SELECT 1 FROM sessions r WHERE r.project_id=o.project_id AND r.session_id=o.session_id AND ${notTombstonedSql('r')}))
  WHERE project_id IS NOT NULL ORDER BY at DESC,project_id,session_id LIMIT {limit}`);

/** What the session exchanged with others, newest first, as `viewer` may see it. */
export async function exchangesOf(db: RelationalStore, viewer: AdmittedProjects, { project, session, limit }: { project: string; session: string; limit: number }): Promise<ExchangeRow[]> {
  const [rows] = await readSet(db, bindAdmitted(EXCHANGES, viewer, { project, session, limit }));
  return rows;
}
