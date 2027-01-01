import type { HarnessSignInFailure, OfferUnavailableReason } from '@goondocks/myco-shared/runner-fleet';
import type { ServerEnv } from './adapters.js';
/**
 * Which agent, profile and login a worker's offer resolves a task to, as a
 * claim decides it.
 *
 * The claim (`harness.ts`) and the preview of a start by hand
 * (`read/task-start.ts`) both select through here, so they can never disagree
 * about the agent or the model. The selection never opens a stored login
 * itself: the caller hands it the step that checks one. The claim's step opens
 * the login to hand the run its value; the preview's only asks whether a
 * usable one is stored. Nothing this module imports reaches the secret store,
 * which `tests/meta/read-layer-credential-blind.test.ts` holds for every read.
 */
import { capabilitiesRequiredBy, CODEX_DEFAULTS_CAPABILITY, REQUIRED_REPOSITORY_TASKS } from '@goondocks/myco-shared/repository';
import { agentMissing, agentNotListed, agentSignedOut, CAPABILITY_HOLDS, credentialUnavailable, installationRefused, loginFailed, loginNeedsUpdate, modelNotOffered, modelRefusedHere, runnerUpdateNeeded, sourceReadUnavailable } from '@goondocks/myco-shared/run-holds';
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import { AGENT_TEST_CAPABILITY, NAMED_LOGIN_CAPABILITY, RUNNER_SIGN_IN_CAPABILITY } from '@goondocks/myco-shared/agents-list';
import { AGENT_WORK_TASKS } from '@goondocks/myco-shared/agent-work';
import { HARNESS_ASKING, canReadSource, type ExecutionProfile, type ProfileCapability } from '@goondocks/myco-shared/execution-profile';
import { offersAgentInstalled, retiredRunnerHold, runnerOwnSignInReady, type RetiredRunnerHold, type RunnerSignInSource } from '@goondocks/myco-shared/runner-fleet';
import { isSealed, lastWorked, loginFitsAgent, proofOf, recheckDue, signInSource, standingDown, stillTried, type ListEntry, type RunnerList, type TriedEntry } from './agents/list.js';
import { fixedTaskHarness, resolveExecutionProfile, taskOverride, taskTierRefusal } from './execution-profile.js';
import { enabledCapabilities, settingTexts, type ProjectCapability } from './settings.js';
import { admissionForTask } from './task-catalogue.js';

/** Deterministic embedding work executes inside the Deployment. */
export const RUNTIME_SERVED_TASKS: readonly string[] = ['embedding-reconcile'];

/** The capability a task needs turned on in a Project, or null for a task no capability gates. */
export function capabilityOf(task: string): ProjectCapability | null {
  const gate = admissionForTask(task);
  return gate?.kind === 'capability' ? gate.capability as ProjectCapability : null;
}

/** Whether a Project has turned a capability on. */
export async function capabilityOn(db: ServerEnv['db'], projectId: string, capability: ProjectCapability): Promise<boolean> {
  return (await enabledCapabilities(db, [capability], projectId)).length > 0;
}

/** A harness a worker has, and whether it is logged in. A worker offers these; the Deployment chooses among them. */
export interface OfferedHarness {
  id: string;
  installed?: boolean;
  authenticated: boolean;
  unavailableReason?: OfferUnavailableReason;
  signInFailure?: HarnessSignInFailure;
  profile?: ProfileCapability;
  /** The coding agent's own version, as the worker read it from the agent's CLI; absent where it reported none. */
  version?: string;
}

/** A version a runner may report of itself or a coding agent: a version token, a source build's included, never free text. Anything else is kept as not reported. */
const VERSION_SHAPE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

/** The reported version where it has the version shape; undefined otherwise. */
export const reportedVersion = (value: unknown): string | undefined =>
  typeof value === 'string' && VERSION_SHAPE.test(value) ? value : undefined;

/** The version the claiming worker reported for the harness its run is held on; null where it reported none. */
export const reportedAgentVersion = (offers: readonly OfferedHarness[], harness: string): string | null =>
  offers.find((offer) => offer.id === harness)?.version ?? null;

const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/** The agent a task is pinned to by a person, or null. A task fixed to one agent ignores the pin. */
const pinnedAgent = (task: string, settings: ReadonlyMap<string, string>): string | null => fixedTaskHarness(task) === null ? str(taskOverride(settings, task).harness) : null;

/** The hold on a task pinned to an agent this build no longer runs. */
export const pinnedRetiredHold = (task: string, settings: ReadonlyMap<string, string>): RetiredRunnerHold | null =>
  RUNTIME_SERVED_TASKS.includes(task) ? null : retiredRunnerHold(pinnedAgent(task, settings));

/** A hold decided by a task's own settings before any runner's list is asked. */
export const taskExecutionHold = (task: string, settings: ReadonlyMap<string, string>): string | null =>
  pinnedRetiredHold(task, settings) ?? taskTierRefusal(task, settings);

/** The settings a claim reads beside the list: each task's own pin and tier. */
export const CLAIM_SETTING_LEAVES: readonly string[] = ['agent.tasks'];
export const claimSettings = (env: Pick<ServerEnv, 'db'>): Promise<Map<string, string>> => settingTexts(env.db, CLAIM_SETTING_LEAVES);

/** The kinds of agent work an agent never takes: work fixed to another agent, and work that reads source it can't be held to read safely. */
export const cannotDo = (agent: string): string[] => AGENT_WORK_TASKS.filter(task => (fixedTaskHarness(task) ?? agent) !== agent
  || (REQUIRED_REPOSITORY_TASKS.some(needing => needing === task) && !canReadSource(HARNESS_ASKING[agent])));

/** The step that opens an entry's login, or the reason it can't be used. */
export type LoginStep<L> = (entry: ListEntry) => Promise<{ login: L } | { reason: string }>;

/** What does a job: the entry, its agent and profile, and what its login step gave. */
export interface Selected<L> {
  entry: ListEntry; harness: string; profile: ExecutionProfile; login: L; payer: RunnerSignInSource;
  /** Why the first entry tried was passed over for this one, as a coded reason; absent where this is the first. */
  movedFrom?: string;
}

/** Logins judged by their records and, where `usable` is given, by whether a sealed value opens to something the agent takes. */
export const availableLogin = (usable?: (entry: ListEntry) => Promise<boolean>): LoginStep<true> => async (entry) =>
  usable === undefined || !isSealed(entry.login) || await usable(entry) ? { login: true } : { reason: credentialUnavailable(entry.agent) };

/** What a runner reported beside its offers that decides whether an agent can run there. */
export interface RunnerFacts {
  /** The capabilities the runner reported; undefined where the reader does not know them. */
  capabilities?: readonly string[];
  /** Each agent's models as the runner's fresh, complete list from its own sign-in names them; absent where not known. */
  models?: Readonly<Record<string, readonly string[]>>;
}

/**
 * The capability a runner must report before it is handed an agent's default models, for agents whose defaults need one.
 * Those agents' defaults are exact ids, so a runner's own complete list also settles whether it has one; another agent's
 * default may be a family alias a list never names, and is left to the agent.
 */
const DEFAULTS_NEED_CAPABILITY: Readonly<Record<string, string>> = { codex: CODEX_DEFAULTS_CAPABILITY };

/** The first capability `task` needs that a runner reporting `capabilities` lacks; null where it has them all or they are not known. */
export function missingCapability(task: string, capabilities: readonly string[] | undefined): string | null {
  return capabilities === undefined ? null : capabilitiesRequiredBy(task).find(capability => !capabilities.includes(capability)) ?? null;
}

/** An entry passed over, with the coded reason (a holder `holdSentence` words). `entry` is null for a reason no entry gives. */
export interface PassedCandidate { entry: ListEntry | null; agent: string; reason: string }
/** One evaluation: the entry chosen, if any, and every entry passed over before it, in order. */
export interface Evaluation<L> { selected: Selected<L> | null; passed: PassedCandidate[] }

/**
 * The entries a task may use, in the order it tries them: a pinned agent's first, then the others a person listed; a
 * fixed task's own agent's alone. Where nobody has chosen a list, a pinned task waits for its agent.
 */
export function candidateEntries(task: string, settings: ReadonlyMap<string, string>, { entries, chosen }: Pick<RunnerList, 'entries' | 'chosen'>): { entries: readonly ListEntry[]; missing: string | null } {
  const fixed = fixedTaskHarness(task);
  const wanted = fixed ?? pinnedAgent(task, settings);
  if (wanted === null) return { entries, missing: null };
  const own = entries.filter(entry => entry.agent === wanted);
  return { entries: fixed !== null || !chosen ? own : [...own, ...entries.filter(entry => entry.agent !== wanted)], missing: own.length === 0 ? wanted : null };
}

/** Whether a job may go back to an entry it failed on as the hourly recheck of its login: only on a runner that can't run a test instead. */
function ownRecheck(entry: ListEntry, list: RunnerList, capabilities: readonly string[] | undefined): boolean {
  if (!list.rechecks || capabilities === undefined || capabilities.includes(AGENT_TEST_CAPABILITY)) return false;
  const failing = standingDown(list, entry.login);
  return failing !== null && recheckDue(failing, list.now);
}

/** Why a login can't be used on this runner before it is opened, or null where it can. */
function loginRefusal(entry: ListEntry, offer: OfferedHarness, list: RunnerList, capabilities: readonly string[] | undefined): string | null {
  const { agent, login } = entry;
  if (login.kind === 'runner-sign-in' && capabilities !== undefined && ![NAMED_LOGIN_CAPABILITY, RUNNER_SIGN_IN_CAPABILITY].every(needed => capabilities.includes(needed))) return loginNeedsUpdate(agent);
  if (login.version === null || !loginFitsAgent(agent, login)) return credentialUnavailable(agent);
  if (login.kind === 'machine-sign-in' && !runnerOwnSignInReady(offer)) return agentSignedOut(agent);
  const failing = standingDown(list, login);
  if (failing !== null && !(list.rechecks && recheckDue(failing, list.now))) return loginFailed(agent, login.kind, failing.failure);
  return login.kind === 'runner-sign-in' && lastWorked(list, entry) === null ? loginFailed(agent, login.kind, 'signed_out') : null;
}

/**
 * Whether one entry can run `task` on a runner: installed, launchable, able to do the task, a model it can use, and a
 * login that works there; else its coded reason.
 */
export async function judgeEntry<L>(task: string, entry: ListEntry, offers: readonly OfferedHarness[], settings: ReadonlyMap<string, string>, list: RunnerList, login: LoginStep<L>, facts: RunnerFacts = {}, tried: readonly TriedEntry[] = []): Promise<Selected<L> | { reason: string }> {
  const harness = entry.agent;
  const retired = retiredRunnerHold(harness);
  if (retired !== null) return { reason: retired };
  const offer = offers.find(offered => offered.id === harness);
  if (offer === undefined || !offersAgentInstalled(offer, harness)) return { reason: agentMissing(harness) };
  if (offer.unavailableReason === 'installation_refused') return { reason: installationRefused(harness) };
  const before = stillTried(tried, list, entry);
  if (before !== null && !ownRecheck(entry, list, facts.capabilities)) return { reason: before.reason };
  const refusal = loginRefusal(entry, offer, list, facts.capabilities);
  if (refusal !== null) return { reason: refusal };
  if (REQUIRED_REPOSITORY_TASKS.some(needing => needing === task) && !canReadSource(HARNESS_ASKING[harness])) return { reason: sourceReadUnavailable(harness) };
  const resolved = resolveExecutionProfile(task, harness, offer.profile, settings, entry);
  if (!('profile' in resolved)) return { reason: resolved.reason };
  const { model, effort, sources } = resolved.profile;
  const provider = HARNESS_CREDENTIALS[harness]?.modelProvider;
  if (isSealed(entry.login) && provider !== undefined && !model.startsWith(`${provider}/`)) return { reason: credentialUnavailable(harness) };
  if (sources.model === 'default') {
    const needed = DEFAULTS_NEED_CAPABILITY[harness];
    if (needed !== undefined && facts.capabilities !== undefined && !facts.capabilities.includes(needed)) return { reason: runnerUpdateNeeded(harness) };
    const listed = facts.models?.[harness];
    if (entry.login.kind === 'machine-sign-in' && needed !== undefined && listed !== undefined && !listed.includes(model)) return { reason: modelNotOffered(harness, model) };
  }
  if (proofOf(list, entry, model, effort, offer.version)?.worked === false) return { reason: modelRefusedHere(harness, model) };
  const opened = await login(entry);
  return 'reason' in opened ? opened : { entry, harness, profile: resolved.profile, login: opened.login, payer: signInSource(entry.login) };
}

/**
 * A runner's list walked in order until an entry can run `task` there. The first that can is chosen; every one passed
 * over keeps its coded reason. An agent or login that is not on the list is never used. Admission (budget, pauses, limits, a
 * busy runner) is asked separately, afterwards. `tried` names the entries this job already failed on.
 */
export async function evaluateExecution<L>(task: string, offers: readonly OfferedHarness[], settings: ReadonlyMap<string, string>, list: RunnerList, login: LoginStep<L>, facts: RunnerFacts = {}, tried: readonly TriedEntry[] = []): Promise<Evaluation<L>> {
  const passed: PassedCandidate[] = [];
  const none = (reason: string, agent = ''): Evaluation<L> => ({ selected: null, passed: [{ entry: null, agent, reason }] });
  const hold = taskExecutionHold(task, settings);
  if (hold !== null) return none(hold);
  // A runner without what the task needs can't take it on any agent.
  const lacking = missingCapability(task, facts.capabilities);
  if (lacking !== null) return none(lacking);
  const candidates = candidateEntries(task, settings, list);
  if (list.entries.length === 0) return none(agentNotListed());
  if (candidates.missing !== null) passed.push({ entry: null, agent: candidates.missing, reason: list.chosen ? agentNotListed(candidates.missing) : agentMissing(candidates.missing) });
  for (const entry of candidates.entries) {
    const judged = await judgeEntry(task, entry, offers, settings, list, login, facts, tried);
    if ('reason' in judged) { passed.push({ entry, agent: entry.agent, reason: judged.reason }); continue; }
    const moved = passed[0]?.reason;
    return { selected: { ...judged, ...(moved === undefined ? {} : { movedFrom: moved }) }, passed };
  }
  return { selected: null, passed };
}

/** One runner's latest report: the agents it offers, the capabilities it carries, its models and the list it follows. */
export interface FleetReport { offers: readonly OfferedHarness[]; capabilities: readonly string[]; list: RunnerList; models?: RunnerFacts['models'] }

/** What a report tells the evaluator about its runner beside its offers. */
export const reportFacts = (report: FleetReport): RunnerFacts => ({ capabilities: report.capabilities, ...(report.models === undefined ? {} : { models: report.models }) });

/**
 * What `reports` would run `task` under at a claim now: the execution the first
 * report able to take it resolves, else null with the holder a queued run of it
 * waits under, the alphabetically first refusal among the reports that carry
 * the task's capabilities, or the ordinary wait for a worker when none refused.
 */
export async function fleetSelection<L>(task: string, reports: readonly FleetReport[], settings: ReadonlyMap<string, string>, login: LoginStep<L>): Promise<{ selected: Selected<L> | null; holder: string }> {
  const hold = taskExecutionHold(task, settings);
  if (hold !== null) return { selected: null, holder: hold };
  const reasons: string[] = [];
  for (const report of reports) {
    // A runner without the task's capabilities is not asked: capability holds are recorded beside the queue.
    if (missingCapability(task, report.capabilities) !== null) continue;
    const { selected, passed } = await evaluateExecution(task, report.offers, settings, report.list, login, reportFacts(report));
    if (selected !== null) return { selected, holder: 'worker' };
    if (passed.length > 0) reasons.push(passed[0]!.reason);
  }
  return { selected: null, holder: reasons.sort()[0] ?? 'worker' };
}

/** One worker heard from lately, as a preview reads it: its report, and which credential it reported under. */
export interface PreviewReport extends FleetReport { credentialId: string }

/** One way a start now could run: the agent and profile, and the workers heard from lately that would run it so. */
export interface PreviewExecution { harness: string; profile: ExecutionProfile; credentialIds: string[]; payers: Map<string, RunnerSignInSource> }

/**
 * What a run of `task` started now would run under, judged worker by worker:
 * every distinct agent and profile a worker heard from lately resolves it to,
 * through the same selection a claim makes: whichever of them asks next takes
 * it. Empty, with what a queued run would wait under, when none could take it
 * now.
 */
export async function previewSelection(task: string, reports: readonly PreviewReport[], settings: ReadonlyMap<string, string>, login: LoginStep<true>): Promise<{ executions: PreviewExecution[]; heldBy: string | null }> {
  const hold = taskExecutionHold(task, settings);
  if (hold !== null) return { executions: [], heldBy: hold };
  if (reports.length === 0) return { executions: [], heldBy: 'worker' };
  const required = capabilitiesRequiredBy(task);
  const able = reports.filter((report) => missingCapability(task, report.capabilities) === null);
  if (able.length === 0) {
    const missing = CAPABILITY_HOLDS.find((hold) => required.some(needed => needed === hold) && !reports.some((report) => report.capabilities.includes(hold)));
    return { executions: [], heldBy: missing ?? 'worker' };
  }
  const executions = new Map<string, PreviewExecution>();
  const reasons: string[] = [];
  for (const report of able) {
    const { selected, passed } = await evaluateExecution(task, report.offers, settings, report.list, login, reportFacts(report));
    if (selected === null) { if (passed.length > 0) reasons.push(passed[0]!.reason); continue; }
    const { tier, model, effort } = selected.profile;
    const key = JSON.stringify([selected.harness, tier, model, effort]);
    const known: PreviewExecution = executions.get(key) ?? { harness: selected.harness, profile: selected.profile, credentialIds: [], payers: new Map() };
    known.credentialIds.push(report.credentialId);
    known.payers.set(report.credentialId, selected.payer);
    executions.set(key, known);
  }
  return executions.size > 0 ? { executions: [...executions.values()], heldBy: null } : { executions: [], heldBy: reasons.sort()[0] ?? 'worker' };
}
