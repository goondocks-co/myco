import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { write } from '../index.js';
import { STOPPED_FOR_UPDATE_KEYS } from '../run-context.js';
import { RUN_CONTEXT_OBJECT_SQL } from './queue.js';

/** What a run's context holds about one attempt alone: a run queued for another drops it. */
export const ATTEMPT_CONTEXT_PATHS = ['harnessStop', 'endedNote', 'learningRetry', 'fallbackRunId', 'materialRead', 'runControlRefusals', 'budgetEstimateUsd', 'budgetQuotedAt', ...Object.values(STOPPED_FOR_UPDATE_KEYS)]
  .map(key => `'$.${key}'`).join(',');

const retryOnNextEntry = write<[projectId: string, runId: string, attemptId: string, nextId: string, tried: string]>({
  name: 'runs.retryOnNextEntry',
  sql: `INSERT INTO agent_runs (project_id,id,agent_id,task,instruction,provider,model,status,dry_run,queued_at,
    held_by,dispatch_spec,run_context,origin,subject,runner_fallback_from,entries_tried)
   SELECT project_id,?4,agent_id,task,instruction,provider,model,'${runStatus.key.queued}',dry_run,completed_at,
     'worker',dispatch_spec,json_set(json_remove(${RUN_CONTEXT_OBJECT_SQL},${ATTEMPT_CONTEXT_PATHS}),'$.replaces',id),origin,subject,id,json_insert(entries_tried,'$[#]',json(?5))
   FROM agent_runs WHERE project_id=?1 AND id=?2 AND dispatched_by=?3 AND status='${runStatus.key.failed}'
     AND json_extract(run_context,'$.fallbackRunId')=?4 AND entry_id IS NOT NULL`,
});

/** Queue the unfinished work of the attempt whose end won settlement, with the entry it failed on named so no job tries it twice. */
export const retryOnNextEntryWrite = (projectId: string, runId: string, attemptId: string, nextId: string, tried: string) =>
  retryOnNextEntry.bind(projectId, runId, attemptId, nextId, tried);
