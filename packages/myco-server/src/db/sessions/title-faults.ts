import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { PROVIDER_FAULTS } from '../../core/completion/provider.js';
import { contextValue } from '../run-context.js';

/** The first wait of a title that could not be written yet, and of a row whose material or run is not settled. */
export const TITLE_WORK_RECHECK_MS = 300_000;
/** How far back a session's provider faults lengthen its next wait. */
const FAULT_MEMORY_MS = 86_400_000;
const FAULT_CODES = PROVIDER_FAULTS.map(code => `'completion_${code}'`).join(',');
const failedRuns = (project: string, session: string) =>
  `agent_runs WHERE project_id=${project} AND ${contextValue('session_id')}=${session} AND provider='direct' AND status='${runStatus.key.failed}'`;

const faults = (project: string, session: string, now: string) =>
  `(SELECT COUNT(*) FROM ${failedRuns(project, session)} AND error_code IN (${FAULT_CODES}) AND started_at>${now}-${FAULT_MEMORY_MS})`;
/** One recheck, and twice as long for each provider fault before this one in the last day, up to 256 rechecks. */
const waitAfter = (earlier: string) => `${TITLE_WORK_RECHECK_MS}*(1<<MIN(8,${earlier}))`;

/** How long a session waits after the title run now failing. */
export const titleFaultWaitSql = (project: string, session: string, now: string): string => waitAfter(faults(project, session, now));

/** The session's last failed title is still being waited out. It is read from the runs, so what the session sends meanwhile does not end it. */
export const titleHeldByFaultSql = (session: string, now: string): string => {
  const [project, id] = [`${session}.project_id`, `${session}.session_id`] as const;
  return `EXISTS(SELECT 1 FROM ${failedRuns(project, id)} AND started_at>${now}-${waitAfter(`MAX(0,${faults(project, id, now)}-1)`)})`;
};
