import { repositoriesNeeded } from '../../../read/repository-requirements.js';
import { repositoryFailuresRetrying } from '../../outcome-retry.js';
import type { Declared } from '../contract.js';

/** Repositories Myco reads code from. */
export const REPOSITORY_SIGNALS: Declared<'repository_preparation_failed' | 'repository_missing'> = {
  repository_preparation_failed: {
    check: async ({ env, now, repositoriesNotPrepared }) => repositoryFailuresRetrying(env, await repositoriesNotPrepared(), now),
    affects: 'learning', tone: 'warn',
    repair: { tried: ({ retrying, failures }) => retrying ? { tries: failures, since: null } : null, limit: 'owner' },
    step: 'try_again',
  },
  repository_missing: {
    async check({ env }) {
      const { overflow, projects } = await repositoriesNeeded(env, { kind: 'unrestricted' });
      if (overflow) throw new Error('Repository notices exceed the dashboard read limit');
      return [...projects];
    },
    affects: null, tone: 'warn',
    step: 'connect_repository',
  },
};
