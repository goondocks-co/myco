import { notTombstonedSql } from '../session-read-model.js';
import { liveReport } from '../telemetry/authority.js';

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
