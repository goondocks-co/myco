import { SESSION_DELETION_ORDER } from '../table-declarations.js';

const RETIREMENT_PHASES = SESSION_DELETION_ORDER.slice(0, SESSION_DELETION_ORDER.indexOf('plans') + 1)
  .map(phase => `'${phase}'`).join(',');

export const PLAN_RETIREMENT_INDEX = 'idx_session_deletion_plan_retirement';

export function planRetirementPredicate(qualifier = ''): string {
  return `${qualifier}state='running' AND ${qualifier}phase IN (${RETIREMENT_PHASES})`;
}

/** Plan contributions remain private until the deletion job leaves its plans phase. */
const RETIRING = `FROM session_deletion_jobs j INDEXED BY ${PLAN_RETIREMENT_INDEX} WHERE ${planRetirementPredicate('j.')}`;

/** A visibility fence over the job's existing state, scoped by its Project and optionally its session. */
export function retiringPlansSql(projects: string): string {
  return `EXISTS(SELECT 1 ${RETIRING} AND ${projects} LIMIT 1)`;
}
