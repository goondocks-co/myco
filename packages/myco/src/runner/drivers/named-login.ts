/**
 * A start whose job names a login that is not the machine's: it signs in with that login or not at all, so nothing the
 * person signed in with reaches it, and nothing of theirs that says where to sign in. What each harness reads is its
 * manifest's `namedLogin`.
 */
import { join } from 'node:path';
import type { LaunchSpec } from '../events.js';
import type { Harness } from '../harnesses.js';
import { freshRunHome, runHomeName } from './run-home.js';

export const namesAnotherLogin = (spec: Pick<LaunchSpec, 'login'>): boolean => spec.login !== undefined && spec.login.source !== 'machine';

/** The inherited variables a start leaves out: the harness's own list, and where `alone` every other sign-in's. */
export const omittedBy = (harness: Harness, alone: boolean): readonly string[] =>
  [...(harness.omitInherited ?? []), ...(alone ? harness.namedLogin?.omitInherited ?? [] : [])];

/** The variables such a start is given besides its login, its folders made under the run's own; none for any other start. */
export function namedLoginEnv(harness: Harness, spec: LaunchSpec): Record<string, string> {
  if (!namesAnotherLogin(spec) || harness.namedLogin === undefined) return {};
  const { env = {}, folders = {} } = harness.namedLogin;
  const home = Object.keys(folders).length === 0 ? '' : freshRunHome(spec.scratchDir, runHomeName(harness.id));
  return { ...env, ...Object.fromEntries(Object.entries(folders).map(([variable, folder]) => [variable, join(home, folder)])) };
}
