/**
 * What can hold a queued run, and each as one sentence in the reader's words.
 *
 * A value both the server and the dashboard read at RUNTIME, so it lives in the
 * shared package rather than in either. The dashboard's build stage carries this
 * package whole; it carries the server's own source only by a hand-listed file,
 * so a runtime import reaching into the server cannot resolve in the container
 * image. A type-only import can, having been erased before the bundler looks.
 *
 * Three are limits an owner sets, one is the size of what the operator
 * deployed, `runtime` is a runtime that will not take a run at this instant,
 * and `worker` is the ordinary state of a run that no front door launches: it
 * waits in the claim queue for a worker to take it. The worker capabilities
 * (`repository.ts`) hold a run that only a worker reporting one can take,
 * while no worker heard from lately reports it.
 */
import { isStoredKeyFailure, type StoredKeyFailure } from './run-diagnostic.js';
import { RETIRED_RUNNER_HOLD_PREFIX, RETIRED_RUNNER_HOLD_WORDS, type RetiredRunnerHold } from './retired-runner-harnesses.js';
import { agentHasStoredKey, storedKeyFailureWords } from './runner-fleet.js';
import { RUNNER_HARNESSES } from './runner-harnesses.generated.js';
import { HARNESS_CREDENTIALS } from './harness-providers.js';
import { harnessName, PROFILE_HARNESSES } from './execution-profile.js';
import { REPOSITORY_CHECKOUT_CAPABILITY, REPOSITORY_DIGESTS_CAPABILITY } from './repository.js';

export const CARDS_PENDING_HOLD = 'cards_pending';

export type HeldBy = RetiredRunnerHold | 'concurrent_runs' | 'task_concurrent_runs' | 'task_runs_per_hour' | 'fleet' | 'runtime' | 'worker' | 'budget' | 'admission_building' | 'queue_building' | typeof CARDS_PENDING_HOLD | CapabilityHold;

/** A run held for a worker capability is held by the capability's own name. */
export type CapabilityHold = typeof REPOSITORY_CHECKOUT_CAPABILITY | typeof REPOSITORY_DIGESTS_CAPABILITY;

/** Every holder that names a capability, in the order a run is checked for them. */
export const CAPABILITY_HOLDS: readonly CapabilityHold[] = [REPOSITORY_CHECKOUT_CAPABILITY, REPOSITORY_DIGESTS_CAPABILITY];

/**
 * Each holder as one sentence a reader meets wherever a run waits: in a run's
 * panel, on its line after a start, in the confirmation before one and beside
 * a task's model. Whole sentences, in the reader's words, naming an agent by
 * its name and never by its id.
 */
export const HELD_BY_WORDS: Readonly<Record<HeldBy, string>> = {
  ...RETIRED_RUNNER_HOLD_WORDS,
  concurrent_runs: 'Waiting for a free slot: this server is already running as many tasks at once as it allows.',
  task_concurrent_runs: 'Waiting for another run of this task to finish first.',
  task_runs_per_hour: 'Waiting until this task’s hourly limit allows another run.',
  fleet: 'Waiting for a free machine: every machine that runs tasks is busy.',
  runtime: 'This server isn’t taking runs right now.',
  budget: 'Waiting until the daily budget has room for this run.',
  queue_building: 'Waiting for the work queue to be ready.',
  admission_building: 'Measuring recent spend: automatic work waits until the server has counted the last day’s runs.',
  worker: 'Waiting for a machine to pick it up.',
  [CARDS_PENDING_HOLD]: 'Waiting for this session’s turns to be summarized.',
  [REPOSITORY_CHECKOUT_CAPABILITY]: 'Waiting for a machine that can read the repository. None that checked in lately can.',
  [REPOSITORY_DIGESTS_CAPABILITY]: 'Waiting for an up-to-date machine. The machines that checked in lately run a Myco too old to run it, so update Myco there.',
};

/** A capability hold on one runner, said of that runner. */
const PLACED_CAPABILITY_WORDS: Readonly<Record<CapabilityHold, (runner: string) => string>> = {
  [REPOSITORY_CHECKOUT_CAPABILITY]: (runner) => `${runner} can’t read the repository, so it can’t do this.`,
  [REPOSITORY_DIGESTS_CAPABILITY]: (runner) => `${runner} runs a Myco too old for this. Update Myco there.`,
};

/** Whether an agent lets a run choose its model at all. */
const choosesModel = (harness: string): boolean => (PROFILE_HARNESSES[harness]?.allowedEfforts.length ?? 0) > 0;

const profileUnsupportedHold = {
  key: 'profile_unsupported',
  words: (harness: string) => choosesModel(harness)
    ? `That machine’s Myco is too old to use the chosen model with ${harnessName(harness)}. Update it.`
    : `${harnessName(harness)} can’t use a chosen model, so it won’t run this task.`,
};
const invalidTaskTierHold = {
  key: 'invalid_task_tier',
  words: () => 'This task’s tier setting isn’t valid. Correct it in Settings, or reset the task’s tier.',
};
const noModelForTierHold = {
  key: 'no_model_for_tier',
  words: (value: string) => {
    const [harness = '', tier = ''] = value.split(':');
    return `${harnessName(harness)} has no model chosen for the ${tier} tier. Choose one in Settings.`;
  },
};
const credentialUnavailableHold = {
  key: 'credential_unavailable',
  words: (value: string) => {
    const [harness = '', failure] = value.split(':');
    return isStoredKeyFailure(failure) ? storedKeyFailureWords(failure, HARNESS_CREDENTIALS[harness]?.slot ?? undefined)
      : `${harnessName(harness)} has no sign-in this server can use. Add one in Settings.`;
  },
};
export const CREDENTIAL_HOLD_PREFIX = `${credentialUnavailableHold.key}:`;

const sourceReadUnavailableHold = {
  key: 'source_read_unavailable',
  words: (harness: string) => `${harnessName(harness)} cannot safely read repository source. Choose another agent for this task.`,
};

/** Where a reason is said: the runner it concerns and that runner's system, where the reader knows them. */
export interface HoldPlace { runner?: string; os?: string | null }

const onRunner = (place: HoldPlace | undefined): string => place?.runner === undefined ? 'its runner' : place.runner;

/** The sign-in step an agent's manifest gives, for the runner's system where it gives one, naming the runner where it is known. */
export function agentSignInStep(harness: string, place?: HoldPlace): string | null {
  const hint = RUNNER_HARNESSES.find((entry) => entry.id === harness)?.signInHint as { default: string; darwin?: string } | undefined;
  if (hint === undefined) return null;
  return ((place?.os === 'darwin' ? hint.darwin : undefined) ?? hint.default).replaceAll('{runner}', place?.runner ?? 'this runner');
}

/** Where an agent's payment is chosen: the one place that asks for a key and applies the choice. */
export const PAID_BY_PLACE = 'Settings → Models → Paid by';

/**
 * Why an agent is not signed in on a runner's own sign-in, in words that a working terminal there does not contradict:
 * the background service is what has no working sign-in. The step is the manifest's, and a stored key is offered where
 * the agent takes one.
 */
export function agentSignedOutWords(harness: string, place?: HoldPlace): string {
  const step = agentSignInStep(harness, place);
  const key = agentHasStoredKey(harness) ? ` Or have Myco pay with a stored key instead, under ${PAID_BY_PLACE}.` : '';
  return `The background service on ${onRunner(place)} has no working sign-in for ${harnessName(harness)}. A terminal there can still look signed in.${step === null ? '' : ` ${step}`}${key}`;
}

const agentMissingHold = {
  key: 'agent_missing',
  words: (harness: string, place?: HoldPlace) => `${harnessName(harness)} isn’t installed on ${onRunner(place)}. Install it there, or choose another agent in Settings.`,
};
const agentSignedOutHold = { key: 'agent_signed_out', words: agentSignedOutWords };
const installationRefusedHold = {
  key: 'installation_refused',
  words: (harness: string, place?: HoldPlace) => `Myco won’t run ${harnessName(harness)} from where it is installed on ${onRunner(place)}. Install it somewhere narrower, then check myco runner status there.`,
};
const modelNotOfferedHold = {
  key: 'model_not_offered',
  words: (value: string, place?: HoldPlace) => {
    const [harness = '', ...model] = value.split(':');
    return `${harnessName(harness)} on ${onRunner(place)} doesn’t list ${model.join(':')}, the model Myco uses for it by default. Choose a model for ${harnessName(harness)} in Settings.`;
  },
};
const runnerUpdateNeededHold = {
  key: 'runner_update_needed',
  words: (harness: string, place?: HoldPlace) => `The Myco on ${onRunner(place)} is too old to run ${harnessName(harness)} with its default models. Update Myco there, or choose a model for ${harnessName(harness)} in Settings.`,
};

const PROFILE_HOLDS = [profileUnsupportedHold, invalidTaskTierHold, noModelForTierHold, credentialUnavailableHold, sourceReadUnavailableHold,
  agentMissingHold, agentSignedOutHold, installationRefusedHold, modelNotOfferedHold, runnerUpdateNeededHold] as const;
const prefixOf = (hold: typeof PROFILE_HOLDS[number]) => `${hold.key}:`;

/** Prefixes of profile and credential holds that can be released when a worker's offer changes. */
export const PROFILE_HOLD_PREFIXES: readonly string[] = [...PROFILE_HOLDS.map(prefixOf), RETIRED_RUNNER_HOLD_PREFIX];

const profileHold = (hold: typeof PROFILE_HOLDS[number], ...parts: string[]) => `${prefixOf(hold)}${parts.join(':')}`;

export const profileUnsupported = (harness: string): string => profileHold(profileUnsupportedHold, harness);
export const invalidTaskTier = (task: string): string => profileHold(invalidTaskTierHold, task);
export const noModelForTier = (harness: string, tier: string): string => profileHold(noModelForTierHold, harness, tier);
export const sourceReadUnavailable = (harness: string): string => profileHold(sourceReadUnavailableHold, harness);
export const agentMissing = (harness: string): string => profileHold(agentMissingHold, harness);
export const agentSignedOut = (harness: string): string => profileHold(agentSignedOutHold, harness);
export const installationRefused = (harness: string): string => profileHold(installationRefusedHold, harness);
export const modelNotOffered = (harness: string, model: string): string => profileHold(modelNotOfferedHold, harness, model);
export const runnerUpdateNeeded = (harness: string): string => profileHold(runnerUpdateNeededHold, harness);
/** The agent a coded reason concerns, or null where it names none. */
export function holdAgent(holder: string): string | null {
  const hold = PROFILE_HOLDS.find((candidate) => candidate !== invalidTaskTierHold && holder.startsWith(prefixOf(candidate)));
  return hold === undefined ? null : holder.slice(prefixOf(hold).length).split(':')[0] || null;
}
export const credentialUnavailable = (harness: string, failure?: StoredKeyFailure): string =>
  profileHold(credentialUnavailableHold, harness, ...(failure === undefined ? [] : [failure]));

export function credentialHoldReason(holder: string | null): 'credential_unavailable' | StoredKeyFailure | null {
  if (!holder?.startsWith(CREDENTIAL_HOLD_PREFIX)) return null;
  const failure = holder.split(':')[2];
  return isStoredKeyFailure(failure) ? failure : 'credential_unavailable';
}

export function credentialHoldSlot(holder: string | null) {
  if (!isStoredKeyFailure(credentialHoldReason(holder))) return undefined;
  return HARNESS_CREDENTIALS[holder!.split(':')[1] ?? '']?.slot ?? undefined;
}

/** Stored sign-in holds are visible only to readers allowed to administer agent sign-in. */
export function visibleRunHolder(holder: string | null, includeSignIn: boolean): string | null {
  return !includeSignIn && signInHold(holder) ? 'worker' : holder;
}

/** Whether a holder tells of a sign-in or a stored key: what only an administrator reads. */
export function signInHold(holder: string | null): boolean {
  return holder !== null && (holder.startsWith(CREDENTIAL_HOLD_PREFIX) || holder.startsWith(`${agentSignedOutHold.key}:`));
}

/** The sentence for a holder a run names, or null when it names none this Deployment knows. */
export function holdSentence(holder: string | null, place?: HoldPlace): string | null {
  if (holder !== null && place?.runner !== undefined && Object.hasOwn(PLACED_CAPABILITY_WORDS, holder)) return PLACED_CAPABILITY_WORDS[holder as CapabilityHold](place.runner);
  if (holder !== null) {
    for (const hold of PROFILE_HOLDS) {
      const prefix = prefixOf(hold);
      if (holder.startsWith(prefix)) return hold.words(holder.slice(prefix.length), place);
    }
  }
  return holder !== null && Object.hasOwn(HELD_BY_WORDS, holder) ? HELD_BY_WORDS[holder as HeldBy] : null;
}
