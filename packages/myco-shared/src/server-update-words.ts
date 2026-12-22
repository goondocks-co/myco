/** The words of a server update and how two releases compare, with no schema library, so the dashboard's bundle can carry them. */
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
export const servingRelease = (version: string) => isDevelopmentVersion(version) ? 'source' : version;

/** Whether a release a machine reported is older than the serving one, or null where either names no release to compare. */
export function olderThanServing(reported: string, serving: string): boolean | null {
  const held = servingRelease(reported) === 'source' ? null : releaseKey(reported);
  const current = servingRelease(serving) === 'source' ? null : releaseKey(serving);
  return held === null || current === null ? null : compareReleaseKeys(held, current) < 0;
}
