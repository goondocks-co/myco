import { terminalRun } from '@goondocks/myco-shared/vocabulary';
import { type RunCaller, type RunUpdate } from '../db/runs/lifecycle.js';
import { commitRunChange, runUpdateStatement } from '../db/runs/change.js';
import type { RunErrorCode } from './reader-codes.js';
import { emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import type { ProjectKey } from '../read/scope.js';
import { revokeCredentialOfMember } from '../auth/tokens.js';
import { retireEndedAttemptCredentialWrite } from '../db/identity/member-credential-retirement.js';
import { drainQueue } from './harness.js';
import { HARNESS_MEMBER_ID } from '../constants.js';

interface ReleasableRun {
  id: string;
  dispatchedBy: string | null;
}

/**
 * End the run's container hold and revoke its credential. A run a schedule
 * recorded without a credential has nothing to revoke; a hold that has already
 * ended is left to its own deadline.
 */
export async function releaseRun(env: ServerEnv, _scope: ProjectKey, run: ReleasableRun, now: number, options: { drain: boolean } = { drain: true }): Promise<void> {
  if (run.dispatchedBy !== null) await revokeCredentialOfMember(env.db, HARNESS_MEMBER_ID, run.dispatchedBy, now);
  // The capacity this run held is spent at once on the queue; the sweep passes false and leaves it to the tick that runs it.
  if (options.drain) await drainAfterRelease(env, now);
}

/** Spends released capacity on the queue at once; a drain that fails is left to the next wake. */
export async function drainAfterRelease(env: ServerEnv, now: number): Promise<void> {
  try { await drainQueue(env, now); } catch { /* the next wake drains */ }
}

/** A runtime ending and retirement of its dispatch credential commit in the same transaction. */
export async function commitRunUpdate(env: ServerEnv, scope: ProjectKey, runId: string, update: RunUpdate,
  options: { caller: RunCaller; now: number; errorCode: RunErrorCode; context?: Readonly<Record<string, string>> },
): Promise<number> {
  const statement = runUpdateStatement(scope, runId, update, { errorCode: options.errorCode, context: options.context, caller: options.caller });
  if (statement === null) return 0;
  const terminal = terminalRun(update.status);
  const { changed, following } = await commitRunChange(env.db, statement, terminal ? [
    retireEndedAttemptCredentialWrite(options.now, HARNESS_MEMBER_ID, { tokenId: options.caller.tokenId, projectId: scope.projectId, runId }),
  ] : []);
  const retired = following[0];
  if (retired !== undefined) emit({ kind: 'credential_revoked', tokenId: options.caller.tokenId, revokedBy: HARNESS_MEMBER_ID, revoked: retired.results.length === 1 });
  return changed;
}
