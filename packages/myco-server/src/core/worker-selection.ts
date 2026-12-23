import type { FallbackRetry } from './runs.js';
import { isStoredKeyFailure } from '@goondocks/myco-shared/run-diagnostic';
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
 * the agent's slot to hand the run its key; the preview's only asks whether a
 * usable one is stored. Nothing this module imports reaches the secret store,
 * which `tests/meta/read-layer-credential-blind.test.ts` holds for every read.
 */
import { capabilitiesRequiredBy, CODEX_DEFAULTS_CAPABILITY, REQUIRED_REPOSITORY_TASKS } from '@goondocks/myco-shared/repository';
import { agentMissing, agentSignedOut, CAPABILITY_HOLDS, credentialHoldReason, credentialUnavailable, installationRefused, modelNotOffered, profileUnsupported, runnerUpdateNeeded, sourceReadUnavailable } from '@goondocks/myco-shared/run-holds';
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import { PROFILE_HARNESSES, HARNESS_ASKING, canReadSource, type ExecutionProfile, type ProfileCapability } from '@goondocks/myco-shared/execution-profile';
import { offersAgentInstalled, retiredChoiceHold, retiredRunnerHarness, type RetiredRunnerHold, runnerAgentLoginReady, runnerOwnSignInReady, type RunnerCredentialChoice, type RunnerFallbackReason, type RunnerSignInSource, type StoredRunnerCredentialChoices } from '@goondocks/myco-shared/runner-fleet';
import type { SecretSlotName } from '@goondocks/myco-shared/secret-slots';
import type { RunnerSecretAvailability } from '../db/settings/runner-secret-health.js';
import { fixedTaskHarness, PROFILE_SETTING_LEAVES, profileSetting, resolveExecutionProfile, taskOverride, taskTierRefusal } from './execution-profile.js';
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

/** A coding agent version a worker may report: a version token, never free text. Anything else is kept as not reported. */
const AGENT_VERSION_SHAPE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

/** The reported agent version where it has the version shape; undefined otherwise. */
export const agentVersionOf = (value: unknown): string | undefined =>
  typeof value === 'string' && AGENT_VERSION_SHAPE.test(value) ? value : undefined;

/** The version the claiming worker reported for the harness its run is held on; null where it reported none. */
export const reportedAgentVersion = (offers: readonly OfferedHarness[], harness: string): string | null =>
  offers.find((offer) => offer.id === harness)?.version ?? null;

const parseLeaf = (value: string | undefined): unknown => {
  if (value === undefined) return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
};
const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

export function harnessPreference(byLeaf: ReadonlyMap<string, string>, task: string): { preferred: string | null; fallback: string[]; override: string | null; retiredHold: RetiredRunnerHold | null } {
  const fallbackLeaf = parseLeaf(byLeaf.get('worker.harness_fallback'));
  const preferred = str(parseLeaf(byLeaf.get('worker.harness')));
  const pin = str(taskOverride(byLeaf, task).harness);
  const fixed = fixedTaskHarness(task);
  const fallback = Array.isArray(fallbackLeaf) ? fallbackLeaf.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : [];
  const chosen = pin ?? preferred;
  // A fixed task runs its own harness, so a retired choice it ignores does not hold it. With nothing chosen, a
  // fallback order of retired agents only still narrows the choice: it holds rather than widening to any agent.
  const retiredHold = RUNTIME_SERVED_TASKS.includes(task) || fixed !== null ? null : retiredChoiceHold(chosen, fallback);
  return { preferred, fallback, override: fixed ?? pin, retiredHold };
}

/** A hold decided by stored selections before checking any runner’s offers. */
export function taskExecutionHold(task: string, settings: ReadonlyMap<string, string>): string | null {
  return harnessPreference(settings, task).retiredHold ?? taskTierRefusal(task, settings);
}

/** The leaves a claim resolves its worker, profile and credential through. */
const HARNESS_CHOICE_LEAVES = ['worker.harness', 'worker.harness_fallback', 'agent.tasks'] as const;
export const CLAIM_SETTING_LEAVES: readonly string[] = [...HARNESS_CHOICE_LEAVES, ...PROFILE_SETTING_LEAVES];

export const harnessChoiceSettings = (db: ServerEnv['db']): Promise<Map<string, string>> => settingTexts(db, HARNESS_CHOICE_LEAVES);

/** The leaves a claim resolves its worker, profile and credential through, as they stand now. */
export function claimSettings(env: Pick<ServerEnv, 'db'>): Promise<Map<string, string>> {
  return settingTexts(env.db, CLAIM_SETTING_LEAVES);
}

/** The worker preference every claim resolves, as the Deployment's leaves hold it now. */
export async function workerPreference(env: Pick<ServerEnv, 'db'>): Promise<{ preferred: string | null; fallback: string[] }> {
  const { preferred, fallback } = harnessPreference(await settingTexts(env.db, ['worker.harness', 'worker.harness_fallback']), '');
  return { preferred, fallback };
}

/**
 * Where the chosen agent's login comes from: the worker's own sign-in, the
 * agent's one slot in this server's store, or nowhere usable. Worker login
 * leaves the run's environment unchanged; a server login reads only the
 * selected agent's own slot.
 */
type LoginPlan = { kind: 'worker-login' } | { kind: 'deployment'; slot: SecretSlotName; fallback: boolean } | { reason: string };
export type LoginEvidence = { payer: RunnerSignInSource; fallbackReason?: RunnerFallbackReason; allowFallback?: boolean; observedChoice?: RunnerCredentialChoice;
  /** Why the first agent tried was passed over for this one, as a coded reason; absent where this is the first agent tried. */
  movedFrom?: string };

function loginPlan(harness: string, model: string, choices?: StoredRunnerCredentialChoices, retry?: FallbackRetry): LoginPlan {
  if (choices?.[harness] === null) return { reason: credentialUnavailable(harness) };
  const choice = choices?.[harness];
  if (retry !== undefined) {
    if (choices === undefined) return { reason: credentialUnavailable(harness) };
    if (choice !== 'stored') return { kind: 'worker-login' };
  }
  const unavailable = { reason: credentialUnavailable(harness) };
  if (choice !== 'stored' && choice !== 'stored-first') return { kind: 'worker-login' };
  const declared = HARNESS_CREDENTIALS[harness];
  if (declared === undefined || declared.slot === null || declared.variables.length === 0) return unavailable;
  if (declared.modelProvider !== undefined && !model.startsWith(`${declared.modelProvider}/`)) return { kind: 'worker-login' };
  return { kind: 'deployment', slot: declared.slot, fallback: retry === undefined && choice === 'stored-first' };
}

/** The step that turns a login plan into what a run is handed, or the holder that keeps it from running. */
export type LoginStep<L> = (harness: string, plan: Exclude<LoginPlan, { reason: string }>) => Promise<{ login: L } | { reason: string }>;

type Selected<L> = { harness: string; profile: ExecutionProfile; login: L } & LoginEvidence;

/** Availability checks return no credential material. */
export const availableLogin = (available: (harness: string, fallback?: boolean) => Promise<RunnerSecretAvailability>): LoginStep<true> => async (harness, plan) => {
  const result = plan.kind === 'worker-login' ? true : await available(harness, plan.fallback);
  return result === true ? { login: true } : { reason: credentialUnavailable(harness, result || undefined) };
};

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

/** One way a job could run on a runner: an agent and the login it would use. A stored key tried first is its own candidate. */
export interface Candidate { agent: string; login: RunnerSignInSource }
/** A candidate passed over, with the coded reason (a holder `holdSentence` words). */
export interface PassedCandidate extends Candidate { reason: string }
/** One evaluation: the candidate chosen, if any, and every candidate passed over before it, in order. */
export interface Evaluation<L> { selected: Selected<L> | null; passed: PassedCandidate[] }

/**
 * The agents a task is tried on, in order, from today's settings: the agent chosen for it, then each fallback; with
 * none named, every agent the runner offers in the order it offers them.
 */
export function candidateAgents(task: string, settings: ReadonlyMap<string, string>, offers: readonly OfferedHarness[]): string[] {
  const { preferred, fallback, override } = harnessPreference(settings, task);
  // A task fixed to one agent runs on that agent alone: no other agent is a candidate for it.
  const fixed = fixedTaskHarness(task);
  if (fixed !== null) return [fixed];
  const wanted = [override ?? preferred, ...fallback].filter((id): id is string => typeof id === 'string' && id.length > 0);
  const order = wanted.length > 0 ? wanted : offers.map(offer => offer.id);
  return [...new Set(order)].filter(id => !retiredRunnerHarness(id) || wanted.length > 0);
}

/** The login a candidate agent uses on a runner under its sign-in choice, before anything is opened. */
const firstLogin = (agent: string, choices?: StoredRunnerCredentialChoices): RunnerSignInSource =>
  choices?.[agent] === 'stored' || choices?.[agent] === 'stored-first' ? 'stored' : 'own';

/**
 * Whether each candidate can run `task` on one runner, walked in order until one can: installed, launchable, signed in,
 * able to do the task, a model it can use, and a login it may use. The first that can is chosen; every one passed over
 * keeps its coded reason. Admission (budget, pauses, limits, a busy runner) is asked separately, afterwards.
 */
export async function evaluateExecution<L>(task: string, offers: readonly OfferedHarness[], settings: ReadonlyMap<string, string>, login: LoginStep<L>, choices?: StoredRunnerCredentialChoices, retry?: FallbackRetry, facts: RunnerFacts = {}): Promise<Evaluation<L>> {
  const preference = harnessPreference(settings, task);
  const passed: PassedCandidate[] = [];
  if (preference.retiredHold !== null) return { selected: null, passed: [{ agent: preference.override ?? preference.preferred ?? '', login: 'own', reason: preference.retiredHold }] };
  // A runner without what the task needs can't take it on any agent.
  const lacking = missingCapability(task, facts.capabilities);
  if (lacking !== null) return { selected: null, passed: [{ agent: '', login: 'own', reason: lacking }] };
  for (const harness of candidateAgents(task, settings, offers)) {
    const pass = (reason: string, using: RunnerSignInSource = firstLogin(harness, choices)) => { passed.push({ agent: harness, login: using, reason }); };
    const offer = offers.find(entry => entry.id === harness);
    if (offer === undefined || !offersAgentInstalled(offer, harness) || retiredRunnerHarness(harness)) {
      pass(harness === preference.override && !Object.hasOwn(PROFILE_HARNESSES, harness) ? profileUnsupported(harness) : agentMissing(harness));
      continue;
    }
    if (offer.unavailableReason === 'installation_refused') { pass(installationRefused(harness), 'own'); continue; }
    if (choices?.[harness] === null) { pass(credentialUnavailable(harness)); continue; }
    if (!runnerAgentLoginReady(offer, choices)) { pass(choices?.[harness] === 'stored' ? credentialUnavailable(harness) : agentSignedOut(harness)); continue; }
    if (REQUIRED_REPOSITORY_TASKS.includes(task) && !canReadSource(HARNESS_ASKING[harness])) { pass(sourceReadUnavailable(harness)); continue; }
    const resolved = resolveExecutionProfile(task, harness, offer.profile, settings);
    if (!('profile' in resolved)) { pass(resolved.reason); continue; }
    const plan = loginPlan(harness, resolved.profile.model, choices, retry);
    const defaults = resolved.profile.sources.model === 'default';
    const needed = DEFAULTS_NEED_CAPABILITY[harness];
    if (defaults && needed !== undefined && facts.capabilities !== undefined && !facts.capabilities.includes(needed)) { pass(runnerUpdateNeeded(harness)); continue; }
    const listed = facts.models?.[harness];
    // The runner's own sign-in, however it is reached: signed in, and given a default model its own list names.
    const ownRefusal = (): string | null => !runnerOwnSignInReady(offer) ? agentSignedOut(harness)
      : defaults && needed !== undefined && listed !== undefined && !listed.includes(resolved.profile.model) ? modelNotOffered(harness, resolved.profile.model) : null;
    const own = async (): Promise<{ login: L } | { reason: string }> => {
      const refused = ownRefusal();
      return refused === null ? login(harness, { kind: 'worker-login' }) : { reason: refused };
    };
    let opened = 'reason' in plan ? plan : plan.kind === 'worker-login' ? await own() : await login(harness, plan);
    const fallback = !('reason' in plan) && plan.kind === 'deployment' && plan.fallback;
    const refusal = 'reason' in opened ? opened.reason : null;
    const failure = credentialHoldReason(refusal);
    const useFallback = fallback && refusal !== null;
    if (useFallback) {
      pass(refusal, 'stored');
      opened = await own();
    }
    if ('login' in opened) {
      const payer = !('reason' in plan) && plan.kind === 'deployment' && !useFallback ? 'stored' : 'own';
      const retryChoice = retry === undefined ? undefined : choices?.[harness] ?? 'own';
      const fallbackReason = useFallback ? isStoredKeyFailure(failure) ? failure : 'no_key'
        : retryChoice === 'stored-first' && retry?.failedAgent === harness ? retry.reason : undefined;
      const named = [preference.override ?? preference.preferred, ...preference.fallback];
      const moved = passed.find(candidate => candidate.agent !== harness && named.includes(candidate.agent));
      return { selected: { harness, profile: resolved.profile, login: opened.login, payer, ...(moved === undefined ? {} : { movedFrom: moved.reason }),
        ...(fallbackReason === undefined ? {} : { fallbackReason }), ...(fallback && payer === 'stored' ? { allowFallback: true } : {}),
        ...(choices === undefined ? {} : { observedChoice: choices[harness] ?? 'own' }) }, passed };
    }
    pass(opened.reason, 'reason' in plan || plan.kind === 'worker-login' || useFallback ? 'own' : 'stored');
  }
  return { selected: null, passed };
}

/** Resolve a task against one worker's offers in preference order: the chosen execution, and the first reason any candidate was passed over. */
export async function selectExecution<L>(task: string, offers: readonly OfferedHarness[], settings: ReadonlyMap<string, string>, login: LoginStep<L>, choices?: StoredRunnerCredentialChoices, retry?: FallbackRetry, facts?: RunnerFacts): Promise<{ selected: Selected<L> | null; reason: string | null; passed: PassedCandidate[] }> {
  const evaluation = await evaluateExecution(task, offers, settings, login, choices, retry, facts);
  return { selected: evaluation.selected, reason: evaluation.selected === null ? evaluation.passed[0]?.reason ?? null : null, passed: evaluation.passed };
}

/** One worker's latest report: the agents it offers and the capabilities it carries, and whether a runner made it. */
export interface FleetReport { offers: readonly OfferedHarness[]; capabilities: readonly string[]; runner?: boolean; credentialChoices?: StoredRunnerCredentialChoices; models?: RunnerFacts['models'] }

/** What a report tells the evaluator about its runner beside its offers. */
const reportFacts = (report: FleetReport): RunnerFacts => ({ capabilities: report.capabilities, ...(report.models === undefined ? {} : { models: report.models }) });

/** The login step each report resolves its selection through. */
type ReportLogin<L> = (report: FleetReport) => LoginStep<L>;

/**
 * What `reports` would run `task` under at a claim now: the execution the first
 * report able to take it resolves, else null with the holder a queued run of it
 * waits under, the alphabetically first refusal among the reports that carry
 * the task's capabilities, or the ordinary wait for a worker when none refused.
 */
export async function fleetSelection<L>(task: string, reports: readonly FleetReport[], settings: ReadonlyMap<string, string>, login: ReportLogin<L>): Promise<{ selected: Selected<L> | null; holder: string }> {
  const hold = taskExecutionHold(task, settings);
  if (hold !== null) return { selected: null, holder: hold };
  const reasons: string[] = [];
  for (const report of reports) {
    // A runner without the task's capabilities is not asked: capability holds are recorded beside the queue.
    if (missingCapability(task, report.capabilities) !== null) continue;
    const result = await selectExecution(task, report.offers, settings, login(report), report.runner ? report.credentialChoices ?? {} : undefined, undefined, reportFacts(report));
    if (result.selected !== null) return { selected: result.selected, holder: 'worker' };
    if (result.reason !== null) reasons.push(result.reason);
  }
  return { selected: null, holder: reasons.sort()[0] ?? 'worker' };
}

/** One worker heard from lately, as a preview reads it: its report, and which credential it reported under. */
interface PreviewReport extends FleetReport { credentialId: string }

/** One way a start now could run: the agent and profile, and the workers heard from lately that would run it so. */
export interface PreviewExecution { harness: string; profile: ExecutionProfile; credentialIds: string[]; payers: Map<string, RunnerSignInSource> }

/**
 * What a run of `task` started now would run under, judged worker by worker:
 * every distinct agent and profile a worker heard from lately resolves it to,
 * through the same selection a claim makes: whichever of them asks next takes
 * it. Empty, with what a queued run would wait under, when none could take it
 * now.
 */
export async function previewSelection(task: string, reports: readonly PreviewReport[], settings: ReadonlyMap<string, string>, login: ReportLogin<true>): Promise<{ executions: PreviewExecution[]; heldBy: string | null }> {
  const hold = taskExecutionHold(task, settings);
  if (hold !== null) return { executions: [], heldBy: hold };
  if (reports.length === 0) return { executions: [], heldBy: 'worker' };
  const required = capabilitiesRequiredBy(task);
  const able = reports.filter((report) => missingCapability(task, report.capabilities) === null);
  if (able.length === 0) {
    const missing = CAPABILITY_HOLDS.find((hold) => required.includes(hold) && !reports.some((report) => report.capabilities.includes(hold)));
    return { executions: [], heldBy: missing ?? 'worker' };
  }
  const executions = new Map<string, PreviewExecution>();
  const reasons: string[] = [];
  for (const report of able) {
    const { selected, reason } = await selectExecution(task, report.offers, settings, login(report), report.runner ? report.credentialChoices ?? {} : undefined, undefined, reportFacts(report));
    if (selected === null) { if (reason !== null) reasons.push(reason); continue; }
    const { tier, model, effort } = selected.profile;
    const key = JSON.stringify([selected.harness, tier, model, effort]);
    const known = executions.get(key);
    if (known === undefined) executions.set(key, { harness: selected.harness, profile: selected.profile,
      credentialIds: [report.credentialId], payers: new Map([[report.credentialId, selected.payer]]) });
    else {
      known.credentialIds.push(report.credentialId);
      known.payers.set(report.credentialId, selected.payer);
    }
  }
  return executions.size > 0 ? { executions: [...executions.values()], heldBy: null } : { executions: [], heldBy: reasons.sort()[0] ?? 'worker' };
}
