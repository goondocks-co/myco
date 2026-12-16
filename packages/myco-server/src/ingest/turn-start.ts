import type { ServerEnv } from '../core/adapters.js';
import { commit } from '../db/index.js';
import { startTurn } from '../db/sessions/turns.js';
import { classify, emit } from '../telemetry.js';
import { turnStartedAt, turnStartedAtAsk } from './turns.js';

/**
 * Open the session's turn, past the answer: the prompt asking for context is the turn's start, and the answer never
 * waits on the write. It is registered before anything is composed, so a compose that is slow, fails, or is cut off
 * by a client that stopped waiting still leaves the turn open: the deferral outlives the request on both targets.
 * Nothing the answer does waits on it: on the hosted target the write runs beside the compose, and on the
 * self-hosted target, where deferred work starts at once, it is one keyed UPDATE ahead of the compose's reads. A
 * write that fails, or cannot be deferred, is reported and leaves the answer as it is; the session then reads as
 * working only while its receipts are recent.
 */
export function noteTurnStarted(env: Pick<ServerEnv, 'db' | 'afterResponse'>, ctx: { projectId: string; machineId: string; tokenId: string; now: number }, sessionId: string, promptId: string | null, askedAt: number | null = null): void {
  const unrecorded = (err: unknown) => emit({ kind: 'turn_start_unrecorded', projectId: ctx.projectId, tokenId: ctx.tokenId, error: classify(err) });
  try {
    env.afterResponse(async () => {
      try {
        const at = askedAt !== null ? turnStartedAtAsk(askedAt, ctx.now) : promptId === null ? null : turnStartedAt(promptId, ctx.now);
        if (at !== null) await commit(env.db, startTurn({ projectId: ctx.projectId, sessionId, machineId: ctx.machineId, at }));
      } catch (err) {
        unrecorded(err);
      }
    });
  } catch (err) {
    unrecorded(err);
  }
}
