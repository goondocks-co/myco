import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import { projectRepositoryNeeded, repositoriesNeeded } from '../../../read/repository-requirements.js';
import { repositoryFailuresRetrying } from '../../outcome-retry.js';
import { capabilityOf } from '../../worker-selection.js';
import { repositoriesNotPrepared as notPreparedIn } from '../../repository-failures.js';
import { failsMore, type Declared } from '../contract.js';
import { startTask } from '../repairs.js';

/** Repositories Myco reads code from. */
export const REPOSITORY_SIGNALS: Declared<'repository_preparation_failed' | 'repository_missing'> = {
  repository_preparation_failed: {
    about: ['projectId', 'task'], keeps: ['failures', 'code'],
    check: async ({ env, now, repositoriesNotPrepared }) => repositoryFailuresRetrying(env, await repositoriesNotPrepared(), now),
    checkProject: async ({ env, now }, { projectId }) => repositoryFailuresRetrying(env, await notPreparedIn(env, projectId), now),
    affects: 'learning', tone: 'warn',
    repair: { goesOn: ({ retrying }) => retrying },
    step: 'try_again',
    approve: { run: startTask },
    leave: { worse: ({ failures, code, okAt }, was, leftAt) => okAt > leftAt || code !== was.code || failsMore(failures, was.failures!) },
    turnsOff: ({ task }) => capabilityOf(task),
  },
  repository_missing: {
    about: ['projectId'], keeps: ['codeMap'],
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
    // Without the code map, several switches can need the repository, so none is named here.
    turnsOff: ({ codeMap = true }) => codeMap ? capabilityOf(MAP_TASK) : null,
  },
};
