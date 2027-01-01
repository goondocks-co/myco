import { resolveLocalPaths } from '@myco/server/local.js';
import { RUNNER_RECORD_VERSION, publishRunnerRecord, withRunnerLock } from '@myco/runner/runner-registry.js';
import { convertManifestCode, signInPendingPath, writeSignInPending } from '@myco/server/github-app.js';

/** Seeds a private pending-conversion artifact for sign-in recovery fixtures. */
export async function convertedBeforeInstall(mycoHome: string, fetchImpl: typeof fetch, url = 'https://setup.invalid') {
  const app = await convertManifestCode('setup-conversion', fetchImpl);
  const paths = resolveLocalPaths(mycoHome);
  const target = { kind: 'local' as const, paths };
  const pending = await writeSignInPending(target, app, url, Date.UTC(2026, 9, 10));
  const file = signInPendingPath(target);
  return { file, pending };
}

/** Enrollment is durable in the runner registry; no service unit is installed. */
export async function enrolledBeforeInstall(mycoHome: string, serverUrl = 'https://setup.invalid') {
  const record = {
    version: RUNNER_RECORD_VERSION, serverUrl, deploymentId: 'fixture-deployment',
    runnerId: 'rn_setup_enrolled', name: 'Fixture runner', token: `mycorun_${'b'.repeat(43)}`,
  };
  await withRunnerLock(serverUrl, (lock) => publishRunnerRecord(lock, record), mycoHome);
  return record;
}
