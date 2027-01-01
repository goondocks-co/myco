import type { TriedEntry } from '../../core/agents/list.js';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { DELETED_RUN_CONTEXT_SQL, runTargetDeletedSql } from '../sessions/deletion-references.js';
import type { RelationalStore } from '../../core/adapters.js';
import type { ClaimCandidate, QueuedRunRef } from '../../core/runs.js';
import type { AdmittedProjects, ProjectKey } from '../../read/scope.js';
import { admittedStatement, bindAdmitted } from '../auth/admitted-page.js';
import { IN_FLIGHT_RUN_STATUSES } from '../run-statuses.js';
import { BUDGET_WORKER_TASKS } from '../../core/budget-policy.js';
import { PROFILE_HOLD_PREFIXES } from '@goondocks/myco-shared/run-holds';
import { commit, read, readSet, write } from '../index.js';
import { RUN_ADMISSION_READY_SQL } from './live.js';
import { runOriginSql, contextValue, BUDGET_QUOTE_USD_KEY, BUDGET_QUOTE_AT_KEY } from '../run-context.js';
import { BUDGET_ENABLED, BUDGET_QUEUE_OPENED_SQL, budgetActivation } from '../meta/budget-activation.js';
import { effectiveBudgetSql } from '../../db/settings/admission.js';
import type { BudgetHolds } from './budget.js';
import type { RunErrorCode } from '../../core/reader-codes.js';
import type { BindValue } from '../index.js';
import { budgetClaimPredicate, type ClaimBudget } from './budget-policy.js';
import { taskBudgetHeads } from './budget-heads.js';
import { currentPulledBudgetHold } from './pulled-budget-hold.js';
import { once } from '../../core/once.js';
import { budgetHeldReason } from '@goondocks/myco-shared/budget-status';

/** Readiness is read from the projection and never stored on a run. */
export function storedQueueHold(holder: string): string | null {
  return holder === 'queue_building' ? null : holder;
}

/** Budget waits apply only to automatic work; manual work shares the task's capacity holds. */
export const taskHoldSql = (hold: string, origin: string) => `CASE WHEN ${origin}='manual' AND ${hold} IN ('budget','admission_building') THEN NULL ELSE ${hold} END`;

/** One task/origin's first eligible identity; the row's payload is fetched only after the seek. */
export const queueHeadSeek = (columns: string, task: string, origin: string, eligible = '1'): string => `SELECT ${columns} FROM agent_runs
  WHERE (project_id,id)=(SELECT d.project_id,d.run_id FROM task_due d WHERE d.task=${task} AND d.origin=${origin} AND d.claimable=1 AND (${eligible}) ORDER BY d.queued_at,d.run_id,d.project_id LIMIT 1)`;
/** While the task queues are still being built, a queued run must not read as no work: the source table answers. */
const BUILDING_QUEUED = `EXISTS(SELECT 1 FROM agent_runs r INDEXED BY idx_agent_runs_claimable WHERE r.status='${runStatus.key.queued}')`;
const anyQueued = read<[], { queued: number }>({ name: 'runs.unclaimedQueued', sql:
  `SELECT CASE WHEN ${RUN_ADMISSION_READY_SQL} THEN EXISTS(SELECT 1 FROM task_due WHERE claimable=1) ELSE ${BUILDING_QUEUED} END AS queued` });
export async function unclaimedQueued(db: RelationalStore): Promise<boolean> {
  const [rows] = await readSet(db, anyQueued.bind());
  return rows[0]!.queued === 1;
}
const heads = read<[tasks: string, excludedRuns: string], Omit<ClaimCandidate, 'retry'> & { queuedAt: number; retries: string | null; tried: string; subject: string | null }>({ name: 'runs.queueHeads', sql: `SELECT r.project_id AS projectId,r.id,r.task,r.instruction,r.dispatch_spec AS dispatchSpec,r.queued_at AS queuedAt,
  r.runner_fallback_from AS retries,r.entries_tried AS tried,r.subject
  FROM json_each(?1) tasks CROSS JOIN json_each('["manual","automatic"]') origins
  JOIN agent_runs r ON (r.project_id,r.id)=(SELECT d.project_id,d.run_id FROM task_due d
    WHERE d.task=tasks.value AND d.origin=origins.value AND d.claimable=1
      AND NOT EXISTS(SELECT 1 FROM json_each(?2) held WHERE json_extract(held.value,'$[0]')=d.project_id AND json_extract(held.value,'$[1]')=d.run_id) ORDER BY d.queued_at,d.run_id,d.project_id LIMIT 1)
  ORDER BY r.queued_at,r.id,r.project_id` });
export async function queueHeads(db: RelationalStore, excluded: readonly string[], waiting: readonly string[] = []): Promise<ClaimCandidate[]> {
  const [rows] = await readSet(db, heads.bind(JSON.stringify(BUDGET_WORKER_TASKS.filter(task => !excluded.includes(task))), JSON.stringify(waiting)));
  return rows.map(({ retries, tried, subject, ...row }) => retries === null ? row : { ...row, retry: { tried: JSON.parse(tried) as TriedEntry[], subject } });
}

const tries = read<[], { tried: string }>({ name: 'runs.queuedTries', sql: `SELECT r.entries_tried AS tried FROM task_due d CROSS JOIN agent_runs r ON r.project_id=d.project_id AND r.id=d.run_id
  WHERE d.claimable=1 AND r.entries_tried<>'[]' ORDER BY d.queued_at LIMIT 50` });
/** The entries the oldest waiting runs have already failed on. */
export async function queuedTries(db: RelationalStore): Promise<TriedEntry[]> {
  const [rows] = await readSet(db, tries.bind());
  return rows.flatMap(row => JSON.parse(row.tried) as TriedEntry[]);
}

const candidateBudget = [false, true].map(active => [false, true].map(observed => {
  const predicate = budgetClaimPredicate({ active, estimate: 0, profileJson: '', ...(observed ? { stateKey: '' } : {}) }, 0);
  return read<BindValue[], { id: string }>({ name: `runs.queueBudget${Number(active)}${Number(observed)}`,
    sql: `SELECT id FROM agent_runs WHERE project_id=? AND id=? AND status='${runStatus.key.queued}' AND ${predicate.sql}` });
}));
/** Fixed task heads are checked against the caller's fenced budget inputs, without sweeping the queue. */
export async function nextClaimable(db: RelationalStore, excluded: readonly string[], budget?: ClaimBudget, now = Date.now(), waiting: readonly string[] = []): Promise<ClaimCandidate | null> {
  for (const candidate of await queueHeads(db, excluded, waiting)) {
    if (budget === undefined) return candidate;
    const predicate = budgetClaimPredicate(budget, now);
    const [rows] = await readSet(db, candidateBudget[Number(budget.active)]![Number(budget.stateKey !== undefined)]!
      .bind(candidate.projectId, candidate.id, ...predicate.params.map(value => {
        if (value === null || typeof value === 'string' || typeof value === 'number') return value;
        throw new Error('Queued-run budget bindings must be strings, numbers or null');
      })));
    if (rows.length > 0) return candidate;
  }
  return null;
}

export interface QueuedWait { reason: string | null; since: number | null; task: string; taskQueued: number | null }
const waits = read<[string, string], QueuedWait & { runKey: string }>({ name: 'runs.queuedWaits', sql: `SELECT keys.value AS runKey,
  CASE WHEN ${RUN_ADMISSION_READY_SQL} THEN ${taskHoldSql('h.hold_reason', runOriginSql('r'))} ELSE 'queue_building' END AS reason,
  h.hold_since AS since,COALESCE(r.task,'') AS task,
  CASE WHEN ${RUN_ADMISSION_READY_SQL} THEN (SELECT SUM(t.queued_count) FROM task_runtime t WHERE t.project_id=r.project_id AND t.task=COALESCE(r.task,'')) ELSE NULL END AS taskQueued
  FROM json_each(?2) keys CROSS JOIN agent_runs r ON r.project_id=?1 AND r.id=keys.value AND r.status='${runStatus.key.queued}'
  LEFT JOIN task_runtime h ON h.project_id=r.project_id AND h.task=COALESCE(r.task,'') AND h.origin=${runOriginSql('r')}` });
/** One Project-scoped statement over all requested canonical run keys. */
export async function queuedWaits(db: RelationalStore, scope: ProjectKey, runKeys: readonly string[]): Promise<Map<string, QueuedWait>> {
  const [rows] = await readSet(db, waits.bind(scope.projectId, JSON.stringify(runKeys)));
  return new Map(rows.map(({ runKey, ...wait }) => [runKey, wait]));
}

const taskHolder = write<[string, string, string, number, string]>({ name: 'runs.taskHolder', sql: `UPDATE agent_runs SET held_by=?3
  WHERE (project_id,id) IN (SELECT project_id,oldest_run_id FROM task_runtime
    WHERE task IN (SELECT value FROM json_each(?1)) AND queued_count>0 AND hold_reason IS NOT ?3
      AND (EXISTS(SELECT 1 FROM json_each(?2) f WHERE f.value IS hold_reason)
        OR (?4=1 AND EXISTS(SELECT 1 FROM json_each(?5) p WHERE substr(hold_reason,1,length(p.value))=p.value)))
      AND (?3 NOT IN ('budget','admission_building') OR origin='automatic')) AND held_by IS NOT ?3` });
export async function recordTaskHolder(db: RelationalStore, tasks: readonly string[], from: readonly (string | null)[], holder: string, includeProfileHolds = false): Promise<void> {
  if (!tasks.length || !from.length || storedQueueHold(holder) === null) return;
  await commit(db, taskHolder.bind(JSON.stringify([...new Set(tasks)]), JSON.stringify(from), holder, Number(includeProfileHolds), JSON.stringify(PROFILE_HOLD_PREFIXES)));
}

export const RUN_CONTEXT_OBJECT_SQL = `CASE
  WHEN run_context IS NULL THEN '{}'
  WHEN json_valid(run_context) THEN CASE WHEN json_type(run_context) = 'object' THEN run_context ELSE json_object('unparsedRunContext', run_context) END
  ELSE json_object('unparsedRunContext', run_context) END`;

const queueHolder = write<[holder: string, quoteUsd: number | null, quoteAt: number | null, project: string, run: string, from: string | null]>({ name: 'runs.queueHolder', sql: `UPDATE agent_runs SET held_by=?1,
  run_context=CASE WHEN ?2 IS NULL THEN run_context ELSE json_set(${RUN_CONTEXT_OBJECT_SQL},'$.${BUDGET_QUOTE_USD_KEY}',?2,'$.${BUDGET_QUOTE_AT_KEY}',?3) END
  WHERE project_id=?4 AND id=?5 AND status='${runStatus.key.queued}' AND (?6 IS NULL OR held_by=?6) AND (?1 NOT IN ('budget','admission_building') OR ${runOriginSql()}='automatic')
    AND (held_by IS NOT ?1 OR (?2 IS NOT NULL AND (${contextValue(BUDGET_QUOTE_USD_KEY)} IS NOT ?2 OR ${contextValue(BUDGET_QUOTE_AT_KEY)} IS NOT ?3)))` });
/** A quote belongs to its run; the current waiting reason belongs to its task head. */
export async function recordQueueHolder(db: RelationalStore, scope: ProjectKey, runId: string, heldBy: string, detail?: { usd: number; at: number } | { from: string }): Promise<void> {
  const quote = detail !== undefined && 'usd' in detail ? detail : undefined;
  if (quote !== undefined && (heldBy !== 'budget' || !Number.isFinite(quote.usd) || quote.usd < 0 || !Number.isSafeInteger(quote.at))) throw new Error('Invalid queued budget quote');
  if (storedQueueHold(heldBy) === null) return;
  await commit(db, queueHolder.bind(heldBy, quote?.usd ?? null, quote?.at ?? null, scope.projectId, runId, detail !== undefined && 'from' in detail ? detail.from : null));
}

const budgetLeaf = read<[], { budget: number }>({ name: 'runs.taskBudgetLimit', sql: `SELECT ${effectiveBudgetSql()} AS budget` });
/** What the claim judges the budget by, each read once: whether it is on, and what it last refused. */
export const budgetFacts = (db: RelationalStore, now: number) => ({ activation: once(() => budgetActivation(db)), refused: once(() => currentPulledBudgetHold(db, now)) });
export type BudgetFacts = ReturnType<typeof budgetFacts>;

/** What the budget holds now, queued or refused before a run was made for it: every answer about it comes from this read. */
export async function readBudgetHolds(db: RelationalStore, now: number, facts = budgetFacts(db, now)): Promise<BudgetHolds> {
  const [activation, refusal, [limits, heads]] = await Promise.all([facts.activation(), facts.refused(), readSet(db, budgetLeaf.bind(), taskBudgetHeads())]);
  const dailyUsd = limits[0]!.budget;
  const refused = refusal === null ? null
    : { task: refusal.task, level: refusal.level, requiredUsd: refusal.requiredUsd, quotedAt: refusal.at, reason: budgetHeldReason(refusal.requiredUsd, dailyUsd) };
  return { ...activation, dailyUsd, refused, heldHeads: activation.active ? heads.map(head => {
    const requiredUsd = typeof head.requiredUsd === 'number' && Number.isFinite(head.requiredUsd) && head.requiredUsd >= 0 ? head.requiredUsd : null;
    const quotedAt = typeof head.quotedAt === 'number' && Number.isSafeInteger(head.quotedAt) ? head.quotedAt : null;
    return { ...head, requiredUsd, quotedAt, reason: budgetHeldReason(requiredUsd, dailyUsd) };
  }) : null };
}

/** Reads queued runs only: CROSS JOIN fixes the queue as the outer loop whatever the planner knows of run history. */
const QUEUED_RUNS_SQL = `SELECT r.project_id AS projectId,r.id,r.task,r.queued_at AS queuedAt,
  ${taskHoldSql('d.source_hold', 'd.origin')} AS heldBy,r.dispatch_spec AS dispatchSpec,r.dispatched_by AS dispatchedBy,d.origin,${contextValue(BUDGET_QUOTE_USD_KEY)} AS budgetQuoteUsd
  FROM task_due d CROSS JOIN agent_runs r ON r.project_id=d.project_id AND r.id=d.run_id`;
const queuedRuns = read<[limit: number, first: string], QueuedRunRef>({ name: 'runs.queuedAcrossProjects', sql: `${QUEUED_RUNS_SQL}
  ORDER BY d.task IN (SELECT value FROM json_each(?2)) DESC,d.queued_at,d.run_id,d.project_id LIMIT ?1` });
/** The queue, oldest first, after any run of the `first` tasks. */
export async function listQueuedAcrossProjects(db: RelationalStore, limit: number, first: readonly string[] = []): Promise<QueuedRunRef[]> {
  const [rows] = await readSet(db, queuedRuns.bind(limit, JSON.stringify(first)));
  return rows;
}

/** When a wait has gone on too long: its bound, the longer one of a run held for the budget, and the budget a quote must fit. */
export interface QueueBounds { maxAgeMs: number; budgetMaxAgeMs: number; dailyUsd: number; /** When the queue opened to automatic budgeted work, which waits from then at the earliest; null while it is closed, and none of that work is due. */ openedAt: number | null }
const AUTOMATIC_BUDGETED = `(d.origin='automatic' AND d.task IN (SELECT value FROM json_each(?1)))`;
const overdueRuns = read<[budgeted: string, now: number, maxAge: number, budgetMaxAge: number, dailyUsd: number, openedAt: number | null, limit: number], QueuedRunRef>({ name: 'runs.queuedOverdue', sql: `SELECT * FROM (${QUEUED_RUNS_SQL}
    WHERE ?6 IS NOT NULL OR r.runner_fallback_from IS NOT NULL OR NOT ${AUTOMATIC_BUDGETED}) q
  WHERE (q.heldBy='budget' AND typeof(q.budgetQuoteUsd) IN ('integer','real') AND q.budgetQuoteUsd>?5)
    OR ?2-CASE WHEN q.origin='automatic' AND q.task IN (SELECT value FROM json_each(?1)) THEN MAX(q.queuedAt,COALESCE(?6,0)) ELSE q.queuedAt END
      >=CASE WHEN q.heldBy IN ('budget','admission_building') THEN ?4 ELSE ?3 END
  ORDER BY q.queuedAt,q.id,q.projectId LIMIT ?7` });
/** The waiting runs past their own bound, oldest first. The bound is judged before the page is cut, so runs that may wait longer never stand in front of them. */
export async function listOverdueQueued(db: RelationalStore, now: number, bounds: QueueBounds, limit: number): Promise<QueuedRunRef[]> {
  const [rows] = await readSet(db, overdueRuns.bind(JSON.stringify(BUDGET_WORKER_TASKS), now, bounds.maxAgeMs, bounds.budgetMaxAgeMs, bounds.dailyUsd, bounds.openedAt, limit));
  return rows;
}
const hasQueued = read<[holder: string], { queued: number }>({ name: 'runs.hasQueued', sql: `SELECT CASE WHEN ${RUN_ADMISSION_READY_SQL} THEN EXISTS(SELECT 1 FROM task_runtime WHERE queued_count>0
  AND (?1='any' OR (?1='budget' AND ${taskHoldSql('hold_reason', 'origin')}='budget') OR (?1='other' AND ${taskHoldSql('hold_reason', 'origin')} IS NOT 'budget')))
  ELSE (?1<>'budget' AND ${BUILDING_QUEUED}) END AS queued` });
export async function hasQueuedRun(db: RelationalStore, holder: 'any' | 'budget' | 'other' = 'any'): Promise<boolean> {
  const [rows] = await readSet(db, hasQueued.bind(holder));
  return rows[0]?.queued === 1;
}

export interface QueueFailureGuard { heldBy: string | null; queuedAt: number; automatic: boolean; openedAt: string | null; quote?: number }
const deletedTarget = runTargetDeletedSql('agent_runs');
const failures = [false,true].map(guarded => [false,true].map(automatic => [false,true].map(quoted =>
  write<readonly unknown[], { displaced: string | null }>({ name: `runs.failQueued${guarded ? 'Observed' : 'Identity'}${automatic ? 'Automatic' : 'Manual'}${quoted ? 'Quote' : 'Age'}`,
    sql: `UPDATE agent_runs SET status=CASE WHEN ${deletedTarget} THEN '${runStatus.key.skipped}' ELSE '${runStatus.key.failed}' END,completed_at=?,
      error=CASE WHEN NOT ${deletedTarget} THEN ? END,error_code=CASE WHEN NOT ${deletedTarget} THEN ? END,held_by=NULL,
      instruction=CASE WHEN ${deletedTarget} THEN NULL ELSE instruction END,
      run_context=CASE WHEN ${deletedTarget} THEN ${DELETED_RUN_CONTEXT_SQL} ELSE run_context END,
      dispatch_spec=CASE WHEN ${deletedTarget} THEN NULL ELSE dispatch_spec END
      WHERE project_id=? AND id=? AND status='${runStatus.key.queued}'
      ${guarded ? `AND ${taskHoldSql('held_by', runOriginSql())} IS ? AND queued_at IS ?
        ${automatic ? `AND EXISTS(SELECT 1 FROM schema_meta WHERE key='${BUDGET_ENABLED}') AND ${BUDGET_QUEUE_OPENED_SQL} IS ?` : ''}
        ${quoted ? `AND ${contextValue(BUDGET_QUOTE_USD_KEY)} IS ? AND ${contextValue(BUDGET_QUOTE_USD_KEY)}>${effectiveBudgetSql()}` : ''}` : ''}
      RETURNING dispatched_by AS displaced` }))));
/** Expiry observes the run's own hold, queue instant and budget quote in the same write. */
export async function failQueuedRun(db: RelationalStore, scope: ProjectKey, runId: string, now: number, error: string, errorCode: RunErrorCode,
  guard?: QueueFailureGuard) {
  const statement = failures[Number(guard !== undefined)]![Number(guard?.automatic === true)]![Number(guard?.quote !== undefined)]!;
  const [rows] = await commit(db, statement.bind(now,error,errorCode,scope.projectId,runId,
    ...(guard === undefined ? [] : [guard.heldBy,guard.queuedAt,...(guard.automatic ? [guard.openedAt] : []),...(guard.quote === undefined ? [] : [guard.quote])])));
  return { applied: rows.results.length === 1, displaced: rows.results[0]?.displaced ?? null };
}

const queuedExists = admittedStatement<{ one: number }>('runs.queuedWorkExists', `SELECT 1 AS one
  FROM v CROSS JOIN agent_runs r INDEXED BY idx_agent_runs_project_live ON r.project_id=v.project_id AND r.status='${runStatus.key.queued}' AND r.${IN_FLIGHT_RUN_STATUSES} LIMIT 1`);
export const queuedWorkRead = (admitted: AdmittedProjects) => bindAdmitted(queuedExists, admitted);

/** Whether any admitted Project holds queued work, read from its runs: the answer while the queue's own counters are still building. */
export async function queuedWorkExists(db: RelationalStore, admitted: AdmittedProjects): Promise<boolean> {
  const [rows] = await readSet(db, queuedWorkRead(admitted));
  return rows.length > 0;
}
