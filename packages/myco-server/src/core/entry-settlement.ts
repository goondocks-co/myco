import type { ExecutionProfile } from '@goondocks/myco-shared/execution-profile';
import type { LoginFailure } from '@goondocks/myco-shared/run-diagnostic';
import type { Bound } from '../db/index.js';
import { prove, recoverLogin, standDown, type LoginVersion } from '../db/agents/health.js';

/** The entry a finished run or test used: `holder` is the attempt's or the test's own id. */
export interface UsedEntry { holder: string; agent: string; login: LoginVersion; runner: string; agentVersion: string | null }
export interface EntryOutcome { worked: boolean; failure: LoginFailure | null; modelRefused: boolean; resetsAt?: number }

/** What a finished run or test says of its login, model and agent, as writes that settle with its end. */
export const entrySettlement = (used: UsedEntry, profile: Pick<ExecutionProfile, 'model' | 'effort'>, outcome: EntryOutcome) => (now: number): Bound[] => [
  ...(outcome.failure === null ? [] : [standDown(used.holder, used.login, outcome.failure, now, outcome.resetsAt)]),
  ...(outcome.worked ? [recoverLogin(used.holder, used.login, now)] : []),
  ...(outcome.worked || outcome.modelRefused ? [prove(used.holder, { runner: used.runner, login: used.login.login, agent: used.agent, model: profile.model, effort: profile.effort,
    version: used.login.version, agentVersion: used.agentVersion, worked: outcome.worked }, now)] : []),
];
