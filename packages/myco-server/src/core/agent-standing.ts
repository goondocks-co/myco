/**
 * Each runner's standing for each kind of automatic work that needs an agent, from the one evaluator the claim uses
 * (`evaluateExecution`): the agent that would take it next there, the one running it now, and every agent passed over
 * with its reason. A runner whose machine is ready but that can run none of that work reads as not ready, naming each
 * agent tried and why.
 */
import { AGENT_WORK_TASKS, passedAgent, type AgentOnRunner, type AgentWorkStanding } from '@goondocks/myco-shared/agent-work';
import { harnessName } from '@goondocks/myco-shared/execution-profile';
import { isStoredKeyFailure } from '@goondocks/myco-shared/run-diagnostic';
import { signInHold } from '@goondocks/myco-shared/run-holds';
import { runnerDisplay, type RunnerFleetRecord, type StoredRunnerCredentialChoices } from '@goondocks/myco-shared/runner-fleet';
import { taskOverride } from './execution-profile.js';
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
      task, next: selected?.harness ?? null, passed: words, ...(selected?.movedFrom === undefined ? {} : { moved: selected.movedFrom }),
      ...(busy?.task === task && row.busyAgent != null ? { running: row.busyAgent } : {}),
      ...(includeSignIn && selected !== null ? { payer: selected.payer } : {}),
    };
  }));
}

/**
 * Whether each of `agents` could take learning on one runner if it were the only agent chosen: the same evaluator, given
 * that agent alone, so a backup that could not take over is seen before it is needed.
 */
export async function agentsOnRunner(row: WorkerFleetRow, agents: readonly string[], settings: ReadonlyMap<string, string>, login: LoginStep<true>,
  lists: RunnerModelLists, includeSignIn: boolean): Promise<AgentOnRunner[]> {
  const place = { runner: row.runner?.name ?? 'this runner', os: row.runnerDetails?.os ?? null };
  const pin = taskOverride(settings, EXTRACTION_TASK);
  return Promise.all(agents.map(async (agent): Promise<AgentOnRunner> => {
    const alone = new Map(settings);
    // The agent takes the task's own pin as well, so a task pinned to another agent does not answer for this one; a
    // pinned model belongs to the agent it was pinned with.
    alone.set('agent.tasks', JSON.stringify({ [EXTRACTION_TASK]: { ...pin, harness: agent, ...(pin.harness === agent ? {} : { model: undefined }) } }));
    alone.set('worker.harness_fallback', '[]');
    const { selected, passed } = await evaluateExecution(EXTRACTION_TASK, row.offers ?? [], alone, login, row.runnerDetails?.credentialChoices ?? {}, undefined,
      { capabilities: row.capabilities ?? [], models: lists.get(row.credentialId) ?? {} });
    const can = selected?.harness === agent;
    return { agent, can, ...(can && includeSignIn ? { payer: selected!.payer } : {}),
      passed: can ? [] : passed.map(candidate => passedAgent(candidate.reason, place)) };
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

/** A readiness that names a stored key or its state. */
const keyReadiness = (code: string | undefined): boolean => code === 'credential_unavailable' || isStoredKeyFailure(code);

/**
 * A runner as a member reads it: the administrator's answer, judged with the real sign-in choices, less what tells of
 * a sign-in or a key. Who pays, the choices themselves, and why an agent's sign-in or key could not be used are left
 * out; who would take each kind of work, and whether the runner is ready, are the same.
 */
export function memberRunner(runner: RunnerFleetRecord): RunnerFleetRecord {
  const { credentialChoices: _choices, credentialChoiceTimes: _times, fallbackNotices: _fallbacks, storedKeyFailures: _failures, ...rest } = runner;
  const agentWork = runner.agentWork?.map(({ payer: _payer, moved, ...standing }) => ({ ...standing, ...(moved === undefined || signInHold(moved) ? {} : { moved }),
    passed: standing.passed.filter(candidate => !signInHold(candidate.reason)) }));
  const learning = agentWork?.find(standing => standing.task === EXTRACTION_TASK);
  const said = (learning?.passed ?? []).map(candidate => candidate.words).join(' ');
  const hidden = runner.readiness.code === 'agent_unavailable' || keyReadiness(runner.readiness.code);
  const readiness = hidden ? { ...runner.readiness, code: 'agent_unavailable' as const, reason: said === '' ? 'No agent chosen can run here.' : said } : runner.readiness;
  return { ...rest, ...(agentWork === undefined ? {} : { agentWork }), readiness };
}
