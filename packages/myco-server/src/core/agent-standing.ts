/**
 * Each runner's standing for each kind of automatic work that needs an agent, from the one evaluator the claim uses
 * (`evaluateExecution`): the agent that would take it next there, the one running it now, and every agent passed over
 * with its reason. A runner whose machine is ready but that can run none of that work reads as not ready, naming each
 * agent tried and why.
 */
import { AGENT_WORK_TASKS, passedAgent, type AgentWorkStanding } from '@goondocks/myco-shared/agent-work';
import { harnessName } from '@goondocks/myco-shared/execution-profile';
import { runnerDisplay, type StoredRunnerCredentialChoices } from '@goondocks/myco-shared/runner-fleet';
import { EXTRACTION_TASK } from './task-catalogue.js';
import type { WorkerFleetRow } from './worker-contacts.js';
import { evaluateExecution, type LoginStep } from './worker-selection.js';

/** The models each runner's own fresh, complete lists name, by runner id and agent. */
export type RunnerModelLists = ReadonlyMap<string, Readonly<Record<string, readonly string[]>>>;

/** One runner's standing for each kind of work, as its last report and the server's settings decide it. */
export async function runnerStandings(row: WorkerFleetRow, settings: ReadonlyMap<string, string>, login: LoginStep<true>, lists: RunnerModelLists,
  includeSignIn: boolean): Promise<AgentWorkStanding[]> {
  const details = row.runnerDetails;
  const offers = row.offers ?? [];
  const choices: StoredRunnerCredentialChoices = details?.credentialChoices ?? {};
  const place = { runner: row.runner?.name ?? 'this runner', os: details?.os ?? null };
  const busy = row.busy !== null && row.busy !== true ? row.busy : null;
  return Promise.all(AGENT_WORK_TASKS.map(async (task): Promise<AgentWorkStanding> => {
    const { selected, passed } = await evaluateExecution(task, offers, settings, login, choices, undefined,
      { capabilities: row.capabilities ?? [], models: lists.get(row.credentialId) ?? {} });
    const words = passed.filter(candidate => candidate.agent !== selected?.harness).map(candidate => passedAgent(candidate.reason, place));
    return {
      task, next: selected?.harness ?? null, passed: words,
      ...(busy?.task === task && row.busyAgent != null ? { running: row.busyAgent } : {}),
      ...(includeSignIn && selected !== null ? { payer: selected.payer } : {}),
    };
  }));
}

/** Why a runner whose machine is ready reads as not ready for agent work: each agent tried for learning, and why. */
function unavailableWords(standing: AgentWorkStanding | undefined): string {
  const tried = standing?.passed ?? [];
  if (tried.length === 0) return 'No agent this server uses is signed in here.';
  return tried.map(candidate => candidate.words).join(' ');
}

/** What a ready runner says: which agent would take learning, without claiming its sign-in was tried. */
function readyWords(standing: AgentWorkStanding | undefined): string {
  if (standing?.next == null) return 'Can take some agent work; learning waits here.';
  return `${harnessName(standing.next)} would take learning here; its sign-in is not tried yet.`;
}

/**
 * Set each enabled runner's standing, and its readiness where the machine is ready: not ready when no kind of agent work
 * can run there, else ready with the agent that would take learning.
 */
export async function applyAgentStandings(fleet: readonly WorkerFleetRow[], settings: ReadonlyMap<string, string>, login: LoginStep<true>,
  lists: RunnerModelLists, includeSignIn: boolean, now: number): Promise<void> {
  await Promise.all(fleet.map(async (row) => {
    const details = row.runnerDetails;
    if (details === undefined || details.state === 'removed' || details.offers === null) return;
    const standings = await runnerStandings(row, settings, login, lists, includeSignIn);
    details.agentWork = standings;
    if (details.readiness.state !== 'ready') return;
    const learning = standings.find(standing => standing.task === EXTRACTION_TASK);
    details.readiness = standings.every(standing => standing.next === null)
      ? { state: 'unknown', code: 'agent_unavailable', reason: unavailableWords(learning), observedAt: details.readiness.observedAt ?? now }
      : { ...details.readiness, reason: readyWords(learning) };
    details.display = runnerDisplay(details);
  }));
}
