import type { ServerEnv } from '../core/adapters.js';
import { pulledStages, switchedOnStages, type PulledWait, type PulledWaitScope } from '../core/pulled-stages.js';
import { pullBudgetAdmission, pullCapacityAvailable } from '../core/pulled-admission.js';
import { readDispatchLimits } from '../core/limits.js';
import { fleetExecutions } from '../core/fleet-execution.js';
import { estimateKey } from '../core/budget-estimates.js';
import type { HoldReader } from './work-holds.js';
import { budgetFacts } from '../db/runs/queue.js';

/** Pulled work on this bounded Project page that is admitted now and has waited since its actual deadline. `reader` is passed where this answer reads its holds by one. */
export async function readPulledWaiting(env: ServerEnv, scope: PulledWaitScope, reader?: Pick<HoldReader, 'selection' | 'facts'>): Promise<(PulledWait & { task: string })[]> {
  if (scope.projects.length === 0) return [];
  const facts = reader?.facts ?? budgetFacts(env.db, scope.now);
  const [switchedOn, hold] = await Promise.all([switchedOnStages(env.db, pulledStages()), facts.refused()]);
  const stages = switchedOn.filter(stage => hold === null || stage.level < hold.level);
  if (stages.length === 0) return [];
  const [limits, executionOf] = await Promise.all([reader?.selection.limits() ?? readDispatchLimits(env), fleetExecutions(env, scope.now, reader?.selection)]);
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
    for (const row of await stage.waiting(env.db, { ...scope, cutoff: scope.now })) {
      if (row.since > scope.cutoff) continue;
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
