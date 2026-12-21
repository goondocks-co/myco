import type { FallbackRetry } from './runs.js';
import { isStoredKeyFailure } from '@goondocks/myco-shared/run-diagnostic';
import type { HarnessSignInFailure } from '@goondocks/myco-shared/runner-fleet';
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
import { capabilitiesRequiredBy, REQUIRED_REPOSITORY_TASKS } from '@goondocks/myco-shared/repository';
import { CAPABILITY_HOLDS, credentialHoldReason, credentialUnavailable, profileUnsupported, sourceReadUnavailable } from '@goondocks/myco-shared/run-holds';
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import { PROFILE_HARNESSES, HARNESS_ASKING, canReadSource, type ExecutionProfile, type ProfileCapability } from '@goondocks/myco-shared/execution-profile';
import { retiredRunnerHarness, retiredRunnerHold, type RetiredRunnerHold, runnerAgentLoginReady, runnerOwnSignInReady, type RunnerCredentialChoice, type RunnerFallbackReason, type RunnerSignInSource, type StoredRunnerCredentialChoices } from '@goondocks/myco-shared/runner-fleet';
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
  unavailableReason?: 'login_missing';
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

/**
 * Which harness runs this task: the Deployment's preference and fallback order,
 * intersected with what the worker actually has logged in. A per-task override
 * is read out of the `agent.tasks` document, the same way a provider override
 * is; there is no dotted-path leaf for it.
 *
 * A Deployment that names nothing takes whatever the worker offers. Settings
 * narrow the choice; their absence is not a refusal, so a machine with a
 * logged-in harness runs work the moment it attaches and an operator configures
 * a preference only to override that.
 *
 * Ids are matched against what the worker offers. A matching harness must also
 * carry a profile this Deployment can resolve and the worker can apply.
 * A preference nobody offers yields no run rather than a substitute, so an operator who
 * misspells a preference reads an unrun queue instead of work quietly sent to
 * another vendor on another vendor's key.
 */
export function chooseHarness(preferred: string | null, fallback: readonly string[], override: string | null, offered: readonly OfferedHarness[]): string | null {
  const choice = override ?? preferred;
  if (retiredRunnerHarness(choice)) return null;
  const ready = offered.filter((h) => h.authenticated && !retiredRunnerHarness(h.id)).map((h) => h.id);
  const wanted = [choice, ...fallback].filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (wanted.length === 0) return ready[0] ?? null;
  for (const id of wanted) if (ready.includes(id)) return id;
  return null;
}

export function harnessPreference(byLeaf: ReadonlyMap<string, string>, task: string): { preferred: string | null; fallback: string[]; override: string | null; retiredHold: RetiredRunnerHold | null } {
  const fallbackLeaf = parseLeaf(byLeaf.get('worker.harness_fallback'));
  const preferred = str(parseLeaf(byLeaf.get('worker.harness')));
  const pin = str(taskOverride(byLeaf, task).harness);
  const fixed = fixedTaskHarness(task);
  const fallback = Array.isArray(fallbackLeaf) ? fallbackLeaf.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : [];
  const chosen = pin ?? preferred;
  // A fixed task runs its own harness, so a retired choice it ignores does not hold it. With nothing chosen, a
  // fallback order of retired agents only still narrows the choice: it holds rather than widening to any agent.
  const retiredHold = RUNTIME_SERVED_TASKS.includes(task) || fixed !== null ? null
    : chosen !== null ? retiredRunnerHold(chosen)
    : fallback.length > 0 && fallback.every(retiredRunnerHarness) ? retiredRunnerHold(fallback[0]) : null;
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
export type LoginEvidence = { payer: RunnerSignInSource; fallbackReason?: RunnerFallbackReason; allowFallback?: boolean; observedChoice?: RunnerCredentialChoice };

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

/** Resolve a task against one worker's offers in preference order. */
export async function selectExecution<L>(task: string, offers: readonly OfferedHarness[], settings: ReadonlyMap<string, string>, login: LoginStep<L>, choices?: StoredRunnerCredentialChoices, retry?: FallbackRetry): Promise<{ selected: Selected<L> | null; reason: string | null }> {
  const preference = harnessPreference(settings, task);
  if (preference.retiredHold !== null) return { selected: null, reason: preference.retiredHold };
  let remaining = [...offers];
  let reason: string | null = null;
  for (;;) {
    const harness = chooseHarness(preference.preferred, preference.fallback, preference.override, remaining.map(offer => ({ ...offer, authenticated: runnerAgentLoginReady(offer, choices) })));
    if (harness === null) return { selected: null, reason: reason ?? (preference.override !== null && !Object.hasOwn(PROFILE_HARNESSES, preference.override) ? profileUnsupported(preference.override) : null) };
    if (REQUIRED_REPOSITORY_TASKS.includes(task) && !canReadSource(HARNESS_ASKING[harness])) {
      reason ??= sourceReadUnavailable(harness);
      remaining = remaining.filter((entry) => entry.id !== harness);
      continue;
    }
    const offer = remaining.find((entry) => entry.id === harness)!;
    const resolved = resolveExecutionProfile(task, harness, offer.profile, settings);
    if ('profile' in resolved) {
      const plan = loginPlan(harness, resolved.profile.model, choices, retry);
      const ownReady = runnerOwnSignInReady(offer);
      let opened = 'reason' in plan ? plan : plan.kind === 'worker-login' && !ownReady ? null : await login(harness, plan);
      const fallback = !('reason' in plan) && plan.kind === 'deployment' && plan.fallback;
      const refusal = opened !== null && 'reason' in opened ? opened.reason : null;
      const failure = credentialHoldReason(refusal);

      const useFallback = fallback && refusal !== null && ownReady;
      if (useFallback) opened = await login(harness, { kind: 'worker-login' });
      if (opened !== null && 'login' in opened) {
        const payer = !('reason' in plan) && plan.kind === 'deployment' && !useFallback ? 'stored' : 'own';
        const retryChoice = retry === undefined ? undefined : choices?.[harness] ?? 'own';
        const fallbackReason = useFallback ? isStoredKeyFailure(failure) ? failure : 'no_key'
          : retryChoice === 'stored-first' && retry?.failedAgent === harness ? retry.reason : undefined;
        return { selected: { harness, profile: resolved.profile, login: opened.login, payer,
          ...(fallbackReason === undefined ? {} : { fallbackReason }), ...(fallback && payer === 'stored' ? { allowFallback: true } : {}),
          ...(choices === undefined ? {} : { observedChoice: choices[harness] ?? 'own' }) }, reason: null };
      }
      reason ??= opened?.reason ?? null;
    } else reason ??= resolved.reason;
    remaining = remaining.filter((entry) => entry.id !== harness);
  }
}

/** One worker's latest report: the agents it offers and the capabilities it carries, and whether a runner made it. */
export interface FleetReport { offers: readonly OfferedHarness[]; capabilities: readonly string[]; runner?: boolean; credentialChoices?: StoredRunnerCredentialChoices }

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
  const required = capabilitiesRequiredBy(task);
  const reasons: string[] = [];
  for (const report of reports) {
    if (!required.every((capability) => report.capabilities.includes(capability))) continue;
    const result = await selectExecution(task, report.offers, settings, login(report), report.runner ? report.credentialChoices ?? {} : undefined);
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
  const able = reports.filter((report) => required.every((capability) => report.capabilities.includes(capability)));
  if (able.length === 0) {
    const missing = CAPABILITY_HOLDS.find((hold) => required.includes(hold) && !reports.some((report) => report.capabilities.includes(hold)));
    return { executions: [], heldBy: missing ?? 'worker' };
  }
  const executions = new Map<string, PreviewExecution>();
  const reasons: string[] = [];
  for (const report of able) {
    const { selected, reason } = await selectExecution(task, report.offers, settings, login(report), report.runner ? report.credentialChoices ?? {} : undefined);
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
