import { notTombstonedSql } from '../session-read-model.js';
import { liveReport } from '../telemetry/authority.js';
import { first, read } from '../index.js';
import type { RelationalStore } from '../../core/adapters.js';

/** Two different Project/session pairs are enough to establish disagreement. */
const reportedParentsSql = (project: string, session: string): string =>
  `SELECT DISTINCT reports.parent_project_id,reports.parent_session_id FROM telemetry_lineage_reports reports
    WHERE reports.project_id=${project} AND reports.session_id=${session}
    AND reports.parent_session_id IS NOT NULL AND ${liveReport('reports')} LIMIT 2`;

/** Captured lineage takes precedence. A reported launch requires one agreed, live parent. */
export const launchParentSql = (session: string, scope: 'any' | 'project'): string =>
  `COALESCE(${session}.launch_parent_session_id,(
    SELECT CASE WHEN COUNT(*)=1 THEN MAX(CASE WHEN
      ${scope === 'any' ? '1' : `candidate.parent_project_id=${session}.project_id`} AND EXISTS(
        SELECT 1 FROM sessions parent WHERE parent.project_id=candidate.parent_project_id
        AND parent.session_id=candidate.parent_session_id AND ${notTombstonedSql('parent')}
      ) THEN candidate.parent_session_id END) END
    FROM (${reportedParentsSql(`${session}.project_id`, `${session}.session_id`)}) candidate
  ))`;

/**
 * How a session's page states its launch: `anotherProject` when its one agreed launcher is in another Project, which is
 * never named; `inHeading` when, untitled with a recorded launcher, its label (and so its heading) already reads
 * "Launched by …".
 */
export interface SessionLaunch { anotherProject: boolean; inHeading: boolean }
const sessionLaunchRead = read<[project: string, session: string], { another_project: number; in_heading: number }>({ name: 'sessionLaunch.state',
  sql: `SELECT ${launchParentSql('s', 'any')} IS NOT NULL AND ${launchParentSql('s', 'project')} IS NULL AS another_project,
    s.launch_parent_session_id IS NOT NULL AND (s.title IS NULL OR TRIM(s.title) = '') AS in_heading
    FROM sessions s WHERE s.project_id = ?1 AND s.session_id = ?2` });

export async function sessionLaunch(db: RelationalStore, projectId: string, sessionId: string): Promise<SessionLaunch> {
  const row = await first(db, sessionLaunchRead.bind(projectId, sessionId));
  return { anotherProject: row?.another_project === 1, inHeading: row?.in_heading === 1 };
}
