import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects, ProjectKey } from '../../read/scope.js';
import { admittedStatement, bindAdmitted } from '../auth/admitted-page.js';
import { readSet } from '../index.js';
import { capabilityExplicitlyOnSql, capabilityOnSql } from '../settings/admission.js';

/** A capability a Project's code work needs, and whether a code schedule currently enables it. */
interface CodeRequest { capability: string; scheduled: boolean }

/** The admitted Projects that accept capture, name no repository and need one. One no remote is known for has none to connect, so only a switch a person turned on asks for it. */
const needing = admittedStatement<{ projectId: string }>('repositoryNotices.needing', `SELECT p.project_id AS projectId FROM v CROSS JOIN projects p ON p.project_id=v.project_id
    WHERE p.archived_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM project_repositories r WHERE r.project_id = p.project_id)
      AND EXISTS (SELECT 1 FROM json_each({requests}) requested
        WHERE ${capabilityExplicitlyOnSql('p.project_id', "json_extract(requested.value, '$.capability')")}
        OR (json_extract(requested.value, '$.scheduled') = 1 AND EXISTS (SELECT 1 FROM project_remotes m WHERE m.project_id = p.project_id)
          AND ${capabilityOnSql('p.project_id', "json_extract(requested.value, '$.capability')")}))
    ORDER BY p.project_id LIMIT {limit}`);

/** Up to `limit` admitted Projects with no repository whose requested capabilities are explicitly on, or scheduled, effectively on and with a known remote. */
export async function projectsNeedingRepository(db: RelationalStore, request: { requests: readonly CodeRequest[]; projects: AdmittedProjects | ProjectKey; limit: number }): Promise<string[]> {
  const [rows] = await readSet(db, bindAdmitted(needing, request.projects, { requests: JSON.stringify(request.requests), limit: request.limit }));
  return rows.map(row => row.projectId);
}
