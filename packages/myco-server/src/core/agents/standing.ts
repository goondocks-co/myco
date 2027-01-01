/**
 * Each runner's standing for each kind of automatic work that needs an agent, from the one evaluator the claim uses
 * (`evaluateExecution`): the agent that would take it next there, the one running it now, and every agent passed over
 * with its reason. A runner whose machine is ready but that can run none of that work reads as not ready, naming each
 * agent tried and why.
 */
import { AGENT_WORK_TASKS, passedAgent, type AgentWorkStanding } from '@goondocks/myco-shared/agent-work';
import { harnessName } from '@goondocks/myco-shared/execution-profile';
import { isStoredKeyFailure } from '@goondocks/myco-shared/run-diagnostic';
import { signInHold } from '@goondocks/myco-shared/run-holds';
import { runnerDisplay, type RunnerFleetRecord } from '@goondocks/myco-shared/runner-fleet';
import { EXTRACTION_TASK, TITLING_TASK } from '../task-catalogue.js';
import { machineReady, rowReport, type Judged, type WorkerFleetRow } from '../worker-contacts.js';
import { evaluateExecution, reportFacts, type Evaluation, type LoginStep } from '../worker-selection.js';

/** One kind of work on one runner, as the evaluator answers it. */
export type JudgedWork = Evaluation<true> & { task: string };

/** Every kind of automatic work an agent does here: titles too, where no model of the server's answers them. */
export const automaticWork = (titlesNeedAgent: boolean): readonly string[] => titlesNeedAgent ? [...AGENT_WORK_TASKS, TITLING_TASK] : AGENT_WORK_TASKS;

/** Each of these kinds of work on one runner, judged as a claim from it would be. */
export function judgeRunner(row: WorkerFleetRow, tasks: readonly string[], settings: ReadonlyMap<string, string>, login: LoginStep<true>, judged: Judged): Promise<JudgedWork[]> {
  const report = rowReport(row, judged);
  return Promise.all(tasks.map(async task => ({ task, ...await evaluateExecution(task, report.offers, settings, report.list, login, reportFacts(report)) })));
}

/** Where a runner's reasons are worded for. */
export const runnerPlace = (row: WorkerFleetRow) => ({ runner: row.runner?.name ?? 'this runner', os: row.runnerDetails?.os ?? null });

/** Runners that count where work is judged: enabled, able to take work by their registration, in contact, and not held by a pause, an update or a wake. */
export function countedRunner(row: WorkerFleetRow): boolean {
  const code = row.runnerDetails?.readiness.code;
  return row.runner?.state === 'enabled' && row.eligible && row.recent && row.runnerDetails?.agentWork !== undefined
    && (row.runnerDetails.readiness.state === 'ready' || code === 'agent_unavailable' || code === 'not_signed_in' || code === 'credential_unavailable' || isStoredKeyFailure(code));
}

/** One runner's standing for each kind of work, in the words a reader gets. */
function runnerStandings(row: WorkerFleetRow, work: readonly JudgedWork[], includeSignIn: boolean): AgentWorkStanding[] {
  const busy = row.busy !== null && row.busy !== true ? row.busy : null;
  return work.map(({ task, selected, passed }) => ({
    task, next: selected?.harness ?? null, passed: passed.map(candidate => passedAgent(candidate.reason, runnerPlace(row))),
    ...(selected?.movedFrom === undefined ? {} : { moved: selected.movedFrom }),
    ...(busy?.task === task && row.busyAgent != null ? { running: row.busyAgent } : {}),
    ...(includeSignIn && selected !== null ? { payer: selected.payer } : {}),
  }));
}

/** Why a runner whose machine is ready reads as not ready for agent work: each agent tried for learning, and why. */
function unavailableWords(standing: AgentWorkStanding | undefined): string {
  const tried = standing?.passed ?? [];
  if (tried.length === 0) return 'No agent this server uses can run here.';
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
export async function applyAgentStandings(fleet: readonly WorkerFleetRow[], tasks: readonly string[], settings: ReadonlyMap<string, string>, login: LoginStep<true>,
  judged: Judged, includeSignIn: boolean): Promise<void> {
  await Promise.all(fleet.map(async (row) => {
    const details = row.runnerDetails;
    if (details === undefined || details.state === 'removed' || details.offers === null) return;
    row.work = await judgeRunner(row, tasks, settings, login, judged);
    const standings = runnerStandings(row, row.work, includeSignIn);
    details.agentWork = standings;
    if (!machineReady(details.readiness)) return;
    const learning = standings.find(standing => standing.task === EXTRACTION_TASK);
    const observedAt = details.readiness.observedAt ?? judged.now;
    details.readiness = standings.some(standing => standing.next !== null) ? { state: 'ready', code: 'ready', reason: readyWords(learning), observedAt }
      : { state: 'unknown', code: details.readiness.code === 'not_signed_in' ? 'not_signed_in' : 'agent_unavailable', reason: unavailableWords(learning), observedAt };
    details.display = runnerDisplay(details);
  }));
}

/**
 * A runner as a member reads it: the same answer, less what tells of a login. Who pays, whether an agent is signed in
 * there and why its login could not be used are left out; which agents it has, who would take each kind of work, and
 * whether the runner is ready, are the same.
 */
export function memberRunner(runner: RunnerFleetRecord): RunnerFleetRecord {
  const agentWork = runner.agentWork?.map(({ payer: _payer, moved, ...standing }) => ({ ...standing, ...(moved === undefined || signInHold(moved) ? {} : { moved }),
    passed: standing.passed.filter(candidate => !signInHold(candidate.reason)) }));
  const learning = agentWork?.find(standing => standing.task === EXTRACTION_TASK);
  const said = (learning?.passed ?? []).map(candidate => candidate.words).join(' ');
  const hidden = agentWork !== undefined && (runner.readiness.code === 'agent_unavailable' || runner.readiness.code === 'not_signed_in');
  const readiness = hidden ? { ...runner.readiness, code: 'agent_unavailable' as const, reason: said === '' ? 'No agent chosen can run here.' : said } : runner.readiness;
  const offers = runner.offers?.map(({ authenticated: _signedIn, signInFailure: _failure, unavailableReason, ...offer }) =>
    ({ ...offer, ...(unavailableReason === undefined || unavailableReason === 'login_missing' ? {} : { unavailableReason }) })) ?? null;
  return { ...runner, offers, ...(agentWork === undefined ? {} : { agentWork }), readiness };
}
