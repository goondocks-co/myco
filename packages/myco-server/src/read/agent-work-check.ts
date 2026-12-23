import type { QueueReason, RunnerSignInSource } from '@goondocks/myco-shared/runner-fleet';
import type { ServerEnv } from '../core/adapters.js';
import { readDispatchLimits } from '../core/limits.js';
import { automaticBudgetAdmission } from '../core/pulled-admission.js';
import { EXTRACTION_TASK } from '../core/task-catalogue.js';
import { claimSettings } from '../core/worker-selection.js';
import { applyFleetStanding, fleetAvailability, fleetSelectionContext, fleetTaskReason, previewFleet } from '../db/runs/fleet.js';
import type { PassedAgent } from '@goondocks/myco-shared/agent-work';

/** What holds an automatic run: a queue reason, or the rolling work budget. */
export type AgentWorkHold = QueueReason | 'budget';

/** `GET /api/runners/check`: whether learning from sessions could start now, and on what. */
export interface AgentWorkCheck {
  task: string;
  observedAt: number;
  /** What a run started now would wait for, by the rules the claim decides by; `ready` when one could start. */
  reason: AgentWorkHold;
  /** Each agent that could run the task, and the registered runners that would use it. */
  /** `busy` marks a runner doing a job now, named only where the work waits for capacity alone. */
  takers: Array<{ agent: string; runners: Array<{ id: string; name: string; payer?: RunnerSignInSource; busy?: true }> }>;
  /** Each enabled runner in contact that can't run it, with every agent tried there and why, in the words Settings and Needs you use. */
  blocked: Array<{ id: string; name: string; passed: PassedAgent[] }>;
}

/**
 * Whether an automatic run of learning from sessions could start now under the server's current agent and sign-in
 * choices, judged by the selection, dispatch limits and budget admission a claim applies. Nothing is dispatched,
 * claimed, held or spent.
 */
export async function readAgentWorkCheck(env: ServerEnv, now: number): Promise<AgentWorkCheck> {
  const task = EXTRACTION_TASK;
  const selection = fleetSelectionContext(env, true, now);
  const [settings, fleet, limits, budget] = await Promise.all([claimSettings(env), fleetAvailability(env, { kind: 'unrestricted' }, now, true), readDispatchLimits(env), automaticBudgetAdmission(env.db, task, now)]);
  await applyFleetStanding(env, fleet, now, selection);
  const fleetReason = await fleetTaskReason(env, task, fleet, now, settings, limits, undefined, selection);
  // A runner that is only busy can still take the work once its job ends: it is named, and said to be busy.
  const preview = await previewFleet(env, task, fleet, settings, fleetReason === 'capacity', selection);
  const runnerOf = new Map(fleet.map((row) => [row.credentialId, row]));
  const takers = new Map<string, Map<string, { id: string; name: string; payer?: RunnerSignInSource; busy?: true }>>();
  for (const execution of preview.executions) {
    const runners = takers.get(execution.harness) ?? new Map<string, { id: string; name: string; payer?: RunnerSignInSource; busy?: true }>();
    for (const credentialId of execution.credentialIds) {
      const row = runnerOf.get(credentialId);
      if (row?.runner == null) throw new Error(`Fleet preview named an unknown runner: ${credentialId}`);
      const payer = row.runnerDetails?.credentialChoices?.[execution.harness] === 'stored-first' ? execution.payers.get(credentialId) : undefined;
      runners.set(credentialId, { id: row.runner.id, name: row.runner.name, ...(payer === undefined ? {} : { payer }), ...(row.busy === null ? {} : { busy: true as const }) });
    }
    takers.set(execution.harness, runners);
  }
  const machineFree = fleetReason === 'ready' || fleetReason === 'capacity';
  const reason: AgentWorkHold = !machineFree ? fleetReason : !budget.active ? 'admission_building' : !budget.fits ? 'budget' : fleetReason;
  const blocked = fleet.flatMap((row) => {
    const standing = row.runnerDetails?.agentWork?.find(entry => entry.task === task);
    if (row.runner?.state !== 'enabled' || !row.recent || standing === undefined || standing.next !== null) return [];
    return [{ id: row.runner.id, name: row.runner.name, passed: standing.passed }];
  });
  return { task, observedAt: now, reason, takers: [...takers].map(([agent, runners]) => ({ agent, runners: [...runners.values()] })), blocked };
}
