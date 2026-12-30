import type { ServerEnv } from '../core/adapters.js';
import { pulledStages, switchedOnStages, type PulledStage, type PulledWait, type PulledWaitScope } from '../core/pulled-stages.js';
import { pullBudgetAdmission, pullCapacityAvailable } from '../core/pulled-admission.js';
import { fleetExecutions } from '../core/fleet-execution.js';
import { estimateKey } from '../core/budget-estimates.js';
import { holdReader, refusalReaches, type HoldReader } from './work-holds.js';

/** How many Projects of a stage are priced against the budget, the longest waiting first; each is a read of its own. */
const PRICED_MAX = 25;

/** Pulled work in these Projects that is admitted now and has waited since its actual deadline. `reader` is passed where this answer has one. */
export async function readPulledWaiting(env: ServerEnv, scope: PulledWaitScope, reader: HoldReader = holdReader(env, { now: scope.now, includeSignIn: false })): Promise<(PulledWait & { task: string })[]> {
  if (scope.projects.length === 0) return [];
  const { facts, selection } = reader;
  const stages: PulledStage[] = [];
  for (const stage of await switchedOnStages(env.db, pulledStages())) if (!(await refusalReaches(stage.task, reader))) stages.push(stage);
  if (stages.length === 0) return [];
  const [limits, executionOf] = await Promise.all([selection.limits(), fleetExecutions(env, scope.now, selection)]);
  const executions = new Map<string, Awaited<ReturnType<typeof executionOf>>['selected']>();
  const capacity = new Map<string, boolean>();
  const admitted = new Map<string, boolean>();
  const waiting = new Map<string, PulledWait & { task: string }>();
  for (const unpriced of [...stages].sort((a, b) => a.level - b.level)) {
    if (!executions.has(unpriced.task)) executions.set(unpriced.task, (await executionOf(unpriced.task)).selected);
    const execution = executions.get(unpriced.task)!;
    const stage = execution === null ? unpriced : unpriced.withEstimate?.(estimateKey(unpriced.task, execution.harness, execution.profile)) ?? unpriced;
    if (stage.waiting === undefined) continue;
    if (!capacity.has(stage.task)) capacity.set(stage.task, await pullCapacityAvailable(env.db, stage.task, limits, scope.now));
    if (!capacity.get(stage.task)) continue;
    const overdue = (await stage.waiting(env.db, { ...scope, cutoff: scope.now })).filter(({ since }) => since <= scope.cutoff).sort((a, b) => a.since - b.since);
    for (const row of overdue.slice(0, PRICED_MAX)) {
      const key = `${row.projectId}:${stage.task}`;
      if (execution !== null) {
        if (!admitted.has(key)) admitted.set(key, (await pullBudgetAdmission(env.db, { projectId: row.projectId, task: stage.task, now: scope.now, execution, activation: await facts.activation() })).fits);
        if (!admitted.get(key)) continue;
      }
      const previous = waiting.get(key);
      if (previous === undefined || row.since < previous.since) waiting.set(key, { ...row, task: stage.task });
    }
  }
  return [...waiting.values()];
}
