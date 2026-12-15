import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { capabilityOnSql, projectAcceptsWorkSql } from '../settings/admission.js';
import { runParentLive } from './run-parent.js';
import { RUN_COLUMNS } from './run-columns.js';
import type { HeldRun } from './lifecycle.js';
import { read } from '../index.js';

export type HeldEvidence = HeldRun & { work?: number; enabled: number };
const credentialRuns = (control: boolean) => read<[token: string, capability: string | null], HeldEvidence>({
  name: control ? 'runs.ofCredential' : 'runs.liveOfCredential',
  sql: `SELECT project_id AS projectId,${RUN_COLUMNS},
    ${control ? `${projectAcceptsWorkSql('agent_runs.project_id')} AS work,` : ''}
    CASE WHEN ?2 IS NULL THEN ${projectAcceptsWorkSql('agent_runs.project_id')} ELSE ${capabilityOnSql('agent_runs.project_id','?2')} END AS enabled
    FROM agent_runs WHERE dispatched_by = ?1 ${control ? '' : `AND status = '${runStatus.key.running}' `}AND ${runParentLive()}`,
});
export const heldRuns = credentialRuns(false);
export const controlRuns = credentialRuns(true);
