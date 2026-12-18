import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects } from '../../read/scope.js';
import { admittedStatement, bindNamed } from '../auth/admitted-page.js';
import { admittedProjectsBinds } from '../auth/visibility.js';
import { readSet } from '../index.js';
import { capabilityOnSql } from '../settings/admission.js';

const coverage = admittedStatement<{ capability: string; projects: number; off_in: number }>('capabilityCoverage.admitted', `SELECT requested.value AS capability,
    COUNT(*) AS projects,SUM(NOT ${capabilityOnSql('v.project_id', 'requested.value')}) AS off_in
  FROM v CROSS JOIN json_each({capabilities}) requested GROUP BY requested.value ORDER BY requested.value`);

/** For each of `capabilities`, how many Projects are admitted and in how many of them it is off; none is listed where no Project is admitted. */
export async function capabilityCoverage(db: RelationalStore, admitted: AdmittedProjects, capabilities: readonly string[]): Promise<Map<string, { projects: number; off: number }>> {
  const [rows] = await readSet(db, bindNamed(coverage, { ...admittedProjectsBinds(admitted), capabilities: JSON.stringify(capabilities) }));
  return new Map(rows.map(row => [row.capability, { projects: row.projects, off: row.off_in }]));
}
