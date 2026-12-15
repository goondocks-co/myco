import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { runTargetDeletedSql } from '../sessions/deletion-references.js';

import type { RelationalStore } from '../../core/adapters.js';
import type { TitleSnapshot } from '../documents/titling-material.js';
import { TITLING_MAX_ATTEMPTS } from '../../constants.js';
import { DIRECT_TITLE_BUDGET_MS, DIRECT_TITLE_SETTLEMENT_MS, completionAccounting, DIRECT_CALL_WINDOW_MS, DIRECT_CALLS_PER_MINUTE, COMPLETION_TIMEOUT_MS, COMPLETION_ATTEMPTS, PROVIDER_FAULTS } from '../../core/completion/provider.js';
import type { ProjectKey } from '../../read/scope.js';
import type { RunRow } from './lifecycle.js';
import { staleAfter } from '../../core/run-deadline.js';
import { assertion, commit, refusalCode, refused, rows, write } from '../index.js';
import { storeSessionTitle, faultedTitleRelease, uncalledTitleRelease } from '../session-titles.js';
import { ensureAgentWrite, runInputSessionAvailable, RUN_SESSION_TOMBSTONED } from './claim.js';


const AGENT = 'myco-agent';
const insert = write<[project: string, run: string, model: string, now: number, context: string, origin: string, accounting: string, dispatch: string], { id: string }>({
  name: 'directTitle.begin', sql: `INSERT INTO agent_runs(project_id,id,agent_id,task,provider,model,status,started_at,run_context,origin,usage_data,dispatch_spec,attempt_counted)
    SELECT ?1,?2,'${AGENT}','title-summary','direct',?3,'${runStatus.key.running}',?4,?5,?6,?7,?8,CASE WHEN json_extract(?5,'$.mode')='claim' THEN 1 ELSE 0 END
    RETURNING id`,
});

const countAttempt = write<[project: string, session: string, run: string], never>({ name: 'directTitle.countAttempt', sql: `
  UPDATE sessions SET titling_attempts=titling_attempts+1 WHERE project_id=?1 AND session_id=?2
    AND EXISTS(SELECT 1 FROM agent_runs WHERE project_id=?1 AND id=?3 AND provider='direct' AND status='${runStatus.key.running}' AND attempt_counted=1)` });

/** Records direct work without a runner attempt, lease or harness credential. */
export async function beginDirectTitle(db: RelationalStore, ask: { project: string; run: string; model: string; now: number; session: string; mode: string; by?: string }) {
  const { project, run, model, now, session, mode, by } = ask;
  const context = JSON.stringify({ session_id: session, mode, execution: 'direct', timeoutSeconds: (DIRECT_TITLE_BUDGET_MS + DIRECT_TITLE_SETTLEMENT_MS) / 1000, actor: by ?? 'deployment' });
  try {
    const result = await commit(db, runInputSessionAvailable(project, 'title-summary', context), ensureAgentWrite(db, { id: AGENT, name: AGENT, provider: null, model: null, enabled: true }, now),
    insert.bind(project, run, model, now, context, mode === 'owner' ? 'manual' : 'automatic', completionAccounting(model, undefined, null), JSON.stringify({ actor: by ?? 'deployment', execution: 'direct' })), countAttempt.bind(project, session, run));
    return result[2]!.results.length > 0;
  } catch (error) {
    if (refused(error, RUN_SESSION_TOMBSTONED)) return false;
    throw error;
  }
}

const deletedTarget = runTargetDeletedSql('agent_runs');
const finish = write<[project: string, run: string, now: number, tokens: number | null, cost: number | null, usage: string | null, error: string | null, partial: number], { id: string }>({
  name: 'directTitle.finish', sql: `UPDATE agent_runs SET status=CASE WHEN ${deletedTarget} THEN '${runStatus.key.skipped}' WHEN ?7 IS NULL THEN '${runStatus.key.completed}' ELSE '${runStatus.key.failed}' END,
    error_code=CASE WHEN NOT ${deletedTarget} THEN ?7 END,completed_at=?3,tokens_used=?4,cost_usd=?5,estimated_cost_usd=?5,cost_source=CASE WHEN ?8=1 THEN 'partial' WHEN ?5 IS NULL THEN 'unknown' ELSE 'catalogue_estimate' END,
    usage_data=?6,error=CASE WHEN NOT ${deletedTarget} THEN ?7 END,actions_taken=CASE WHEN ?7 IS NULL AND NOT ${deletedTarget} THEN '[{"action":"session_titled","summary":"Wrote the session title and summary"}]' ELSE NULL END
    WHERE project_id=?1 AND id=?2 AND provider='direct' AND status='${runStatus.key.running}' RETURNING id`,
});
export interface DirectTitleSettlement { project: string; run: string; now: number; tokens: number | null; cost: number | null; usage: string | null; partial: boolean }
const settlement = (s: DirectTitleSettlement, error: string | null) => finish.bind(s.project, s.run, s.now, s.tokens, s.cost, s.usage, error, s.partial ? 1 : 0);

/** Title, observed coverage, write attribution and terminal record land together or leave the claim intact. */
export async function completeDirectTitle(db: RelationalStore, s: DirectTitleSettlement, answer: {
  session: string; stamp: number; title: string; summary: string; by: string | null; snapshot: TitleSnapshot; mode: string;
}): Promise<boolean> {
  return storeSessionTitle(db, {
    projectId: s.project, sessionId: answer.session, title: answer.title, summary: answer.summary,
    mode: answer.mode === 'claim' ? 'first' : 'overwrite', by: answer.by,
    observed: { ...answer.snapshot, runId: s.run, stamp: answer.stamp },
    attribution: { runId: s.run, toolName: 'myco_run_sessions', op: 'title', recordedAt: s.now, detail: { session_id: answer.session, execution: 'direct' } },
    after: [settlement(s, null)],
  });
}

/**
 * A failure leaves the session's prior title and coverage intact. Manual failures release their claim; a provider fault
 * or an uncalled rate limit also gives an automatic attempt back.
 */
export async function failDirectTitle(db: RelationalStore, s: DirectTitleSettlement, failure: {
  code: string; session: string; stamp: number; previous: number | null; mode: string;
}): Promise<void> {
  const ask = { project: s.project, run: s.run, session: failure.session, stamp: failure.stamp, previous: failure.previous, mode: failure.mode, now: s.now };
  const release = failure.mode === 'owner' ? faultedTitleRelease(ask) : failure.code === 'completion_rate_limited' ? uncalledTitleRelease(ask) : PROVIDER_FAULTS.some(code => failure.code === `completion_${code}`) ? faultedTitleRelease(ask) : [];
  await commit(db, ...release, settlement(s, failure.code));
}


const CALL_START_WINDOW_MS = COMPLETION_TIMEOUT_MS * COMPLETION_ATTEMPTS;
const reserveCall = write<[project: string, run: string, now: number], { id: number }>({
  name: 'directTitle.reserveCall', sql: `INSERT INTO agent_run_events(project_id,run_id,event_type,recorded_at)
    SELECT ?1,?2,'direct_call',?3
    WHERE EXISTS(SELECT 1 FROM agent_runs WHERE project_id=?1 AND id=?2 AND provider='direct' AND status='${runStatus.key.running}' AND started_at>?3-${CALL_START_WINDOW_MS} AND NOT ${deletedTarget})
    AND (SELECT COUNT(*) FROM agent_runs r INDEXED BY idx_agent_runs_task_started
      CROSS JOIN agent_run_events e ON e.project_id=r.project_id AND e.run_id=r.id
      WHERE r.task='title-summary' AND r.provider='direct' AND r.started_at>?3-${DIRECT_CALL_WINDOW_MS + CALL_START_WINDOW_MS}
        AND e.event_type='direct_call' AND e.recorded_at>?3-${DIRECT_CALL_WINDOW_MS})<${DIRECT_CALLS_PER_MINUTE}
    RETURNING id`,
});

/** A provider request reserves its own slot in the same atomic write that counts the trailing minute. */
export async function reserveDirectCall(db: RelationalStore, project: string, run: string, now: number): Promise<boolean> {
  return (await rows(db, reserveCall.bind(project, run, now))).length > 0;
}

const INTERRUPTED_CODE = 'execution_abandoned';
const ABANDONED_CONFLICT = refusalCode('direct_title_ending_changed');
const abandonmentOwner = `project_id=?1 AND id=?2 AND provider='direct' AND status='${runStatus.key.running}' AND run_context IS ?3 AND started_at=?4`;
const abandonedGuard = assertion<[project: string, run: string, context: string | null, started: number]>({
  name: 'directTitle.abandonGuard', refusal: ABANDONED_CONFLICT, when: `EXISTS(SELECT 1 FROM agent_runs WHERE ${abandonmentOwner})`,
});
const titleAttempts = `(SELECT titling_attempts FROM sessions WHERE project_id=agent_runs.project_id
  AND session_id=CASE WHEN json_valid(agent_runs.run_context) THEN json_extract(agent_runs.run_context,'$.session_id') END)`;
const abandoned = write<[project: string, run: string, context: string | null, started: number, now: number], { id: string }>({
  name: 'directTitle.abandon', sql: `UPDATE agent_runs SET status=CASE WHEN ${deletedTarget} THEN '${runStatus.key.skipped}' WHEN origin='manual' OR ${titleAttempts} IS NULL THEN '${runStatus.key.failed}' WHEN ${titleAttempts}>=${TITLING_MAX_ATTEMPTS} THEN '${runStatus.key.failed}' ELSE '${runStatus.key.skipped}' END,completed_at=?5,
    error_code=CASE WHEN ${deletedTarget} THEN NULL WHEN ${titleAttempts} IS NULL THEN 'run_failed' WHEN origin='manual' THEN 'run_interrupted' WHEN ${titleAttempts}>=${TITLING_MAX_ATTEMPTS} THEN 'title_interrupted_repeated' ELSE '${INTERRUPTED_CODE}' END,
    error=CASE WHEN ${deletedTarget} THEN NULL WHEN ${titleAttempts} IS NULL THEN 'The direct title claim is incomplete' WHEN origin='manual' THEN 'The work was interrupted; start it again when you are ready' WHEN ${titleAttempts}>=${TITLING_MAX_ATTEMPTS} THEN 'Myco stopped after three attempts at this title'
      ELSE 'The direct model call ended without recording a result; the work stays due' END
    WHERE ${abandonmentOwner} RETURNING id`,
});

/** An execution without a result spends its session attempt and fails visibly at the title attempt limit. */
export async function abandonDirectTitle(db: RelationalStore, scope: ProjectKey, run: Pick<RunRow, 'id' | 'runContext' | 'startedAt'>, now: number): Promise<boolean> {
  if (run.startedAt === null || now < staleAfter(run.startedAt, run.runContext)) return false;
  try {
    const result = await commit(db, abandonedGuard.bind(scope.projectId, run.id, run.runContext, run.startedAt),
      abandoned.bind(scope.projectId, run.id, run.runContext, run.startedAt, now));
    return result.at(-1)!.results.length > 0;
  } catch (error) {
    if (refused(error, ABANDONED_CONFLICT)) return false;
    throw error;
  }
}
