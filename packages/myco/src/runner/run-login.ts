/**
 * Which login a claimed job or test runs on.
 *
 * A job that names no login runs as its credential says: on the key the Deployment handed, or on the machine's own
 * sign-in where it handed none. A job that names one runs on that login or not at all: a sealed login that came without
 * its value, a runner sign-in this runner does not hold and a kind this runner does not know are refused, and none of
 * them ever falls to the person's own sign-in.
 */
import { LOGIN_KINDS, type JobLogin } from '@goondocks/myco-shared/agents-list';
import { driverFor } from './drivers/registry.js';
import type { RunLogin } from './events.js';
import { credentialFile, type Harness } from './harnesses.js';
import type { RunnerLogins } from './runner-logins.js';

/** What a claim names: a login, none, or one this runner can't read. */
export type NamedLogin = JobLogin | 'unreadable' | undefined;

export function namedLoginOf(value: unknown): NamedLogin {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object') return 'unreadable';
  const { id, kind } = value as Record<string, unknown>;
  const known = LOGIN_KINDS.find((candidate) => candidate === kind);
  return typeof id === 'string' && id !== '' && known !== undefined ? { id, kind: known } : 'unreadable';
}

/** What a harness is started with, and the login file the start takes its turn on, or null where it takes none. */
export interface ResolvedLogin { credentialEnv: Record<string, string>; login?: RunLogin; turnOn: string | null }

/** The machine's own login file where this harness's logins are used one at a time. */
export function sharedLoginFile(harness: Harness): string | null {
  return harness.credential.kind === 'file' && harness.credential.oneAtATime === true ? credentialFile(harness) : null;
}

/** Resolve a job's login, or null where it can't run on the one it names. */
export function resolveLogin(harness: Harness, named: NamedLogin, credentialEnv: Record<string, string>, logins: RunnerLogins): ResolvedLogin | null {
  const handed = Object.values(credentialEnv).some((value) => value !== '');
  if (named === undefined) return { credentialEnv, turnOn: handed ? null : sharedLoginFile(harness) };
  if (named === 'unreadable') return null;
  switch (named.kind) {
    case 'token':
    case 'api-key':
      return handed ? { credentialEnv, login: { source: 'stored' }, turnOn: null } : null;
    case 'machine-sign-in':
      return { credentialEnv: {}, login: { source: 'machine' }, turnOn: sharedLoginFile(harness) };
    case 'runner-sign-in': {
      const file = driverFor(harness.id)?.signIn === undefined ? null : logins.file(harness.id, named.id);
      return file === null ? null : { credentialEnv: {}, login: { source: 'runner', file }, turnOn: file };
    }
  }
}
