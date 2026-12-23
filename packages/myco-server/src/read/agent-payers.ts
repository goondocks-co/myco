import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import { offersAgentInstalled, type RunnerCredentialChoice, type RunnerFallbackNotice, type StoredKeyFailureNotice } from '@goondocks/myco-shared/runner-fleet';
import type { ServerEnv } from '../core/adapters.js';
import { applyFleetStanding, fleetSelectionContext } from '../db/runs/fleet.js';
import type { AgentOnRunner, AgentWorkStanding, FixedAgentWork } from '@goondocks/myco-shared/agent-work';
import { agentsOnRunner } from '../core/agent-standing.js';
import { claimSettings, harnessPreference } from '../core/worker-selection.js';
import { isStoredKeyFailure, type StoredKeyFailure } from '@goondocks/myco-shared/run-diagnostic';
import { readWorkerFleet, type WorkerFleetRow } from '../core/worker-contacts.js';
import { EXTRACTION_TASK, TASK_EXECUTION_PROFILES } from '../core/task-catalogue.js';
import { fixedTaskHarness } from '../core/execution-profile.js';

/** One registered runner that offers an agent, and the sign-in it uses for it: null where it must be chosen again. */
export interface AgentPayer { id: string; name: string; choice: RunnerCredentialChoice | null }

/** `GET /api/runners/agents`: every agent a registered runner offers installed, who pays for it on each, and whether a stored key would work: a key the provider refused does not. */
export interface AgentPayers {
  agents: Array<{ agent: string; storedUsable: boolean; storedFailure?: StoredKeyFailure; fallbacks?: Array<RunnerFallbackNotice & { runnerId: string }>; waiting?: Array<StoredKeyFailureNotice & { runnerId: string }>; runners: AgentPayer[] }>;
  /**
   * Each registered runner in contact or not, with the agent that would take learning from sessions there next (null
   * where it waits) and its standing for every kind of agent work, from the evaluator the claim uses.
   */
  today: Array<{ id: string; name: string; connected: boolean; agent: string | null; work: AgentWorkStanding[];
    /** Each agent chosen in Settings, first and backups, as it would do on this runner by itself. */
    chosen: AgentOnRunner[] }>;
  /** The kinds of agent work fixed to one agent, which no other agent takes over. */
  fixed: FixedAgentWork[];
}

/** Each agent some kind of work is fixed to, with those kinds, from the task registry. */
function fixedAgentWork(): FixedAgentWork[] {
  const fixed = new Map<string, string[]>();
  for (const task of Object.keys(TASK_EXECUTION_PROFILES)) {
    const agent = fixedTaskHarness(task);
    if (agent !== null) fixed.set(agent, [...(fixed.get(agent) ?? []), task]);
  }
  return [...fixed].map(([agent, tasks]) => ({ agent, tasks }));
}

/** Every registered runner, of every page, whose last report offers `agent` installed, with its sign-in for it. */
export function runnersOffering(fleet: readonly WorkerFleetRow[], agent: string): AgentPayer[] {
  return fleet.flatMap((row) => {
    if (row.runner === null || row.runner.state === 'removed' || row.offers?.some((offer) => offersAgentInstalled(offer, agent)) !== true) return [];
    const choices = row.runnerDetails?.credentialChoices ?? {};
    return [{ id: row.runner.id, name: row.runner.name, choice: Object.hasOwn(choices, agent) ? choices[agent] ?? null : 'own' }];
  });
}

/** Each agent any registered runner offers installed, in the order its manifest ranks it, with the runners offering it. */
export async function readAgentPayers(env: ServerEnv, now: number): Promise<AgentPayers> {
  const fleet = await readWorkerFleet(env.db, { kind: 'unrestricted' }, now, true);
  const selection = fleetSelectionContext(env, true, now);
  await applyFleetStanding(env, fleet, now, selection);
  const [settings, lists] = await Promise.all([claimSettings(env), selection.lists()]);
  const { preferred, fallback } = harnessPreference(settings, EXTRACTION_TASK);
  const order = [...new Set([preferred, ...fallback].filter((agent): agent is string => agent !== null))];
  const today = (await Promise.all(fleet.map(async (row) => {
    const work = row.runnerDetails?.agentWork;
    if (row.runner === null || row.runner.state === 'removed' || work === undefined) return [];
    const chosen = await agentsOnRunner(row, order, settings, selection.login, lists, true);
    return [{ id: row.runner.id, name: row.runner.name, connected: row.recent, agent: work.find(standing => standing.task === EXTRACTION_TASK)?.next ?? null, work, chosen }];
  }))).flat().sort((a, b) => a.name.localeCompare(b.name));
  const agents = await Promise.all(Object.keys(HARNESS_CREDENTIALS).map(async (agent) => {
    const runners = runnersOffering(fleet, agent).sort((a, b) => a.name.localeCompare(b.name));
    if (runners.length === 0) return null;
    const { availability } = await selection.keyState(agent);
    const fallbacks = fleet.flatMap(row => (row.runnerDetails?.fallbackNotices ?? [])
      .filter(notice => notice.agent === agent).map(notice => ({ ...notice, runnerId: row.credentialId })));
    const waiting = fleet.flatMap(row => row.runnerDetails?.credentialChoices?.[agent] !== 'stored-first' ? []
      : (row.runnerDetails.storedKeyFailures ?? []).filter(notice => notice.agent === agent).map(notice => ({ ...notice, runnerId: row.credentialId })));
    return { agent, storedUsable: availability === true, runners,
      ...(isStoredKeyFailure(availability) ? { storedFailure: availability } : {}),
      ...(fallbacks.length === 0 ? {} : { fallbacks }), ...(waiting.length === 0 ? {} : { waiting }) };
  }));
  return { agents: agents.filter((entry): entry is NonNullable<typeof entry> => entry !== null), today, fixed: fixedAgentWork() };
}
