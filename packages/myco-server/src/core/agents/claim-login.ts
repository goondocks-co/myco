/** The step of a claim that opens an entry's login for the runner taking the work. */
import { credentialEnvFor } from '@goondocks/myco-shared/harness-providers';
import type { LoginKind } from '@goondocks/myco-shared/agents-list';
import { credentialUnavailable } from '@goondocks/myco-shared/run-holds';
import type { ServerEnv } from '../adapters.js';
import { deploymentSecretStore, sealedKind } from '../secrets.js';
import type { LoginStep } from '../worker-selection.js';

/**
 * What a chosen entry's run is handed: nothing for a sign-in, else its login's value, opened here and nowhere else, or
 * the holder when the value can't be opened or its agent does not take it.
 */
type ClaimLogin = { credentialEnv: Record<string, string>; kind: LoginKind; version: string };

export const claimLogin = (env: ServerEnv): LoginStep<ClaimLogin> => {
  const store = deploymentSecretStore(env.db, env.wrappingKey);
  return async ({ agent, login }) => {
    if (login.sealedName === null) return { login: { credentialEnv: {}, kind: login.kind ?? 'machine-sign-in', version: '' } };
    const opened = await store.login(login.sealedName);
    const credentialEnv = opened === null ? {} : credentialEnvFor(agent, opened.value);
    return opened === null || Object.keys(credentialEnv).length === 0 ? { reason: credentialUnavailable(agent) }
      : { login: { credentialEnv, kind: sealedKind(opened.value), version: opened.version } };
  };
};
