import { projectRepositoryNeeded, repositoriesNeeded } from '../../../read/repository-requirements.js';
import { repositoryFailuresRetrying } from '../../outcome-retry.js';
import { repositoriesNotPrepared as notPreparedIn } from '../../repository-failures.js';
import type { Declared } from '../contract.js';

/** Repositories Myco reads code from. */
export const REPOSITORY_SIGNALS: Declared<'repository_preparation_failed' | 'repository_missing'> = {
  repository_preparation_failed: {
    check: async ({ env, now, repositoriesNotPrepared }) => repositoryFailuresRetrying(env, await repositoriesNotPrepared(), now),
    checkProject: async ({ env, now }, { projectId }) => repositoryFailuresRetrying(env, await notPreparedIn(env, projectId), now),
    affects: 'learning', tone: 'warn',
    repair: { goesOn: ({ retrying }) => retrying },
    step: 'try_again',
  },
  repository_missing: {
    async check({ env }) {
      const { overflow, projects } = await repositoriesNeeded(env, { kind: 'unrestricted' });
      if (overflow) throw new Error('Repository notices exceed the dashboard read limit');
      return [...projects];
    },
    async checkProject({ env }, scope) {
      const missing = await projectRepositoryNeeded(env, scope);
      return missing === null ? [] : [missing];
    },
    affects: null, tone: 'warn',
    step: 'connect_repository',
  },
};
