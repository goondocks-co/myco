/** The words of a server update and how two releases compare, with no schema library, so the dashboard's bundle can carry them. */
import type { OperatorTarget } from './github-app-setup.js';
import { compareReleaseKeys, isDevelopmentVersion, releaseKey } from './release-policy.mjs';

export const SERVER_UPDATE_STATES = ['pending', 'accepted', 'cancelled', 'settled'] as const;
export const SERVER_UPDATE_RESULTS = ['updated', 'no_update', 'refused', 'failed', 'recovery_needed', 'abandoned'] as const;
export const SERVER_UPDATE_STEPS = {
  manual_update: 'Update this server with myco server update on its machine.',
  invalid_release: 'Choose a published release.',
  older_release: 'Choose the serving release or a newer one.',
  wrong_channel: 'Choose a release on the server’s channel.',
  invalid_serving_release: 'Check the serving release on the operator machine.',
  unsupported_protocol: 'Update the operator machine.',
  unavailable: 'Check that the release is published for this machine.',
  login_required: "Renew this machine's login and try again.",
  missing_permission: 'Check that the operator machine’s account may update this server.',
  verification_failed: 'Verify the release and its checksums on the operator machine.',
  update_failed: 'Run myco server update on the operator machine. It installs a newer release, or tries this one again.',
  recovery_required: 'Run myco server update on the operator machine. It installs a newer release, or resumes this one.',
  abandoned: 'Run myco server update on the operator machine to update again.',
} as const;
export type UpdateReason = keyof typeof SERVER_UPDATE_STEPS;

export const SERVER_TARGETS = ['local', 'cloudflare'] as const satisfies readonly OperatorTarget[];
/** The target a server says it is, or null where it says none this build knows. */
export const serverTarget = (said: unknown): OperatorTarget | null => SERVER_TARGETS.find((target) => target === said) ?? null;
/** A server command as it is typed on the operator machine, bare only where the target is not known. */
export const serverCommand = (verb: 'update' | 'status', target: OperatorTarget | null): string => `myco server ${verb}${target === null ? '' : ` --target ${target}`}`;
/** What a runner newer than its server says of itself: in its own log and status, and on its contact, which carries 128 characters. */
export const runnerAheadWords = (target: OperatorTarget | null): string =>
  `Newer than its server, so it takes no work. Run ${serverCommand('update', target)} on the machine that manages it.`;
/** A stored next step as the server answers it, its command naming the target: a machine that keeps two servers refuses the bare one. */
export const targetedStep = (step: string, target: OperatorTarget | null): string =>
  step.replace(serverCommand('update', null), serverCommand('update', target));
/** Every next step a server can send. */
export const SERVER_UPDATE_STEP_WORDS: readonly string[] = [...new Set(Object.values(SERVER_UPDATE_STEPS)
  .flatMap((step) => [null, ...SERVER_TARGETS].map((target) => targetedStep(step, target))))];
export const runningJobs = (count: number): string => `${count} running ${count === 1 ? 'job' : 'jobs'}`;
/** What an update says of the jobs it stopped. */
export const stoppedJobsWords = (count: number): string => count === 1
  ? '1 running job was stopped for this update. It starts again by itself after the update.'
  : `${runningJobs(count)} were stopped for this update. They start again by themselves after the update.`;

/**
 * How long an accepted update may go without a result before it is said to be possibly stuck: about a minute of work,
 * up to three for running jobs to finish and up to ten of Worker retries.
 */
export const UPDATE_OVERDUE_MS = 15 * 60_000;

/** Whether an update was accepted so long ago, with no result, that it may be stuck: its machine may have stopped before it began. */
export const possiblyStuck = ({ state, result, acceptedAt }: { state: unknown; result: unknown; acceptedAt: number | null }, now: number): boolean =>
  state === 'accepted' && result === null && acceptedAt !== null && now - acceptedAt > UPDATE_OVERDUE_MS;

export const servingRelease = (version: string) => isDevelopmentVersion(version) ? 'source' : version;

/** Whether a release a machine reported is older than the serving one, or null where either names no release to compare. */
export function olderThanServing(reported: string, serving: string): boolean | null {
  const held = servingRelease(reported) === 'source' ? null : releaseKey(reported);
  const current = servingRelease(serving) === 'source' ? null : releaseKey(serving);
  return held === null || current === null ? null : compareReleaseKeys(held, current) < 0;
}
