/**
 * What the Deployment records of one admitted call a run made: that it was made, and the sessions it was served.
 *
 * Both are written as the run the call was decided for, and only while that attempt still holds. Neither waits on the
 * Project's switch for the run's work: a call the switch stopped was still made, and still owes its record.
 */
import type { ServerEnv } from './adapters.js';
import { recordRunCall, recordRunReads, type RunCallFailure } from '../db/runs/evidence.js';
import type { ProjectKey } from '../read/scope.js';
import { classify, emit } from '../telemetry.js';

export interface RunAccount {
  /** Records the call, answered or failed; a failed one carries what its failure said. */
  recordCall(call: { tool: string; op: string; durationMs: number; failure?: RunCallFailure }): Promise<void>;
  /**
   * Notes the sessions a call was served, to be recorded once the answer is sent. A record settles its own failure: the
   * read is answered whether or not its record lands and never waits on it, and one that fails is named in telemetry.
   */
  noteReads(sessionIds: readonly string[]): void;
}

export function runAccount(env: Pick<ServerEnv, 'db' | 'afterResponse'>, key: ProjectKey,
  { runId, tokenId }: { runId: string; tokenId: string }, now: number): RunAccount {
  return Object.freeze({
    recordCall: ({ tool, op, durationMs, failure }) => recordRunCall(env.db, key, {
      runId, toolName: tool, op, durationMs, recordedAt: now, ...(failure === undefined ? {} : { failure }),
    }),
    noteReads(sessionIds) {
      if (sessionIds.length === 0) return;
      const unrecorded = (err: unknown) => emit({ kind: 'run_reads_unrecorded', runId, projectId: key.projectId, error: classify(err) });
      try {
        env.afterResponse(async () => {
          try {
            await recordRunReads(env.db, key, { runId, tokenId, sessionIds, receivedAt: now });
          } catch (err) {
            unrecorded(err);
          }
        });
      } catch (err) {
        unrecorded(err);
      }
    },
  } satisfies RunAccount);
}
