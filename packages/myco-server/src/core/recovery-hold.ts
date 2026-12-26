/**
 * The recovery hold's lifecycle: this Deployment's own export producer, and an operator's full backup.
 *
 * A hold opens in this Deployment's database before an export is admitted, so every release decided while the export
 * and its object copy run keeps its candidates recorded instead of journaling objects the snapshot names. It is
 * released only on an authoritative answer from the producer (`HoldSettlement`): the attempt carrying it advances no
 * further, or no attempt carries it and the token is retired. There is no interval after which a hold lapses; an
 * answer that never comes keeps the hold, and says so.
 */
import type { ServerEnv } from './adapters.js';
import { acquireRecoveryHold, deferringOperatorHold, openRecoveryHold, readRecoveryHold, releaseOperatorHold, releaseRecoveryHold, type OperatorHoldRelease, type RecoveryHoldSource } from '../db/recovery/holds.js';
import type { HoldSettlement } from './recovery-producer.js';
import { classify, emit } from '../telemetry.js';
import { JobFailure } from './job-failure.js';
import type { JobOutcome } from './jobs-run.js';
import { within } from './recovery-inventory.js';

/** How long settling a hold may wait for the producer's answer before the hold is kept, unverified, for the next pass. */
const HOLD_SETTLE_MS = 30_000;

/** The producer hold open now, if any. An operator hold is not settled here: only its own operator releases it. */
async function openHold(env: Pick<ServerEnv, 'db'>): Promise<string | null> {
  return (await openRecoveryHold(env.db, 'producer'))?.token ?? null;
}

/**
 * Settles the open producer hold against the producer, releasing it on a `closed` or `retired` answer. Answers the
 * settlement, or null when no producer hold is open. An unreachable producer, or a Deployment with none, keeps the
 * hold. An open operator hold is never asked about and never released here.
 */
export async function settleOpenHold(env: Pick<ServerEnv, 'db' | 'recovery'>, now: number, settleMs = HOLD_SETTLE_MS): Promise<HoldSettlement | 'unverified' | null> {
  const token = await openHold(env);
  if (token === null) return null;
  if (env.recovery === undefined) {
    emit({ kind: 'recovery_hold_unverified', reason: 'refused' });
    return 'unverified';
  }
  let settlement: HoldSettlement;
  try {
    const recovery = env.recovery;
    settlement = await within(() => recovery.settleHold(token), settleMs, Date.now);
  } catch (error) {
    emit({ kind: 'recovery_hold_unverified', error_class: classify(error) });
    return 'unverified';
  }
  if (settlement.state !== 'open') {
    await releaseRecoveryHold(env.db, token, now, settlement.state === 'retired' ? 'retired' : `attempt ${settlement.attempt} ${settlement.stage}`);
  }
  return settlement;
}

/**
 * Whether an operator's backup defers this Deployment's own export now: one observed, none, or a read that failed.
 * A union local to this server's own callers, each of which handles every state; it is stored and sent nowhere.
 */
type DeferringHold = { state: 'observed'; acquiredAt: number } | { state: 'absent' } | { state: 'unavailable' };

/** The one read of the operator hold an automatic export waits for. A failed read is its own answer, never "none". */
export async function observeDeferringHold(env: Pick<ServerEnv, 'db'>, now: number): Promise<DeferringHold> {
  try {
    const held = await deferringOperatorHold(env.db, now);
    return held === null ? { state: 'absent' } : { state: 'observed', acquiredAt: held.acquiredAt };
  } catch (error) {
    emit({ kind: 'recovery_operator_hold_unreadable', error_class: classify(error) });
    return { state: 'unavailable' };
  }
}

/**
 * Opens a fresh hold for a new admission. A hold still open is settled first: while its attempt advances, no new hold
 * opens and the caller answers that attempt's progress instead. When the producer cannot admit a new attempt
 * (`mayOpen` false), an open hold is still settled and an advancing attempt still answered, and no hold is opened.
 */
export async function openHoldForAdmission(
  env: Pick<ServerEnv, 'db' | 'recovery'>, now: number, mayOpen = true,
): Promise<{ token: string } | { held: HoldSettlement | 'unverified' } | { refused: true } | { deferred: number }> {
  const token = crypto.randomUUID();
  if (mayOpen && await acquireRecoveryHold(env.db, token, now)) return { token };
  // A hold still open is this Deployment's own attempt, which is answered first: its progress is what the caller reads.
  const settled = await settleOpenHold(env, now);
  if (settled !== null && settled !== 'unverified' && settled.state === 'open') return { held: settled };
  if (settled === 'unverified') return { held: settled };
  // With none of its own open, an operator backup opened lately holds the database: this Deployment's own export
  // waits for it. The statement that opens the hold decides that; this read only names it, so one the paused database
  // refuses names nothing and leaves the decision to the statement below.
  const operator = await observeDeferringHold(env, now);
  switch (operator.state) {
    case 'observed': return { deferred: operator.acquiredAt };
    case 'absent':
    case 'unavailable': break;
  }
  if (!mayOpen) return { refused: true };
  if (await acquireRecoveryHold(env.db, token, now)) return { token };
  return { held: 'unverified' };
}

/**
 * Whether a producer hold is waiting to be settled, for the engine's own depth assertion.
 *
 * A hold opens before an attempt and is released once the producer answers for it. Nothing else releases one, so
 * a Deployment with an open producer hold has work whatever its traffic says, and is held no deeper than sleep,
 * where the job that settles it runs. One read of its own table decides it, and the assertion drops with the
 * hold.
 */
export async function holdSettlementDue(env: Pick<ServerEnv, 'db'>): Promise<boolean> {
  return await openHold(env) !== null;
}

/** The tick job: settle the open hold, if any. Answers 1 when this pass released a hold, and a failure when no producer answered for it. */
export async function recoveryHoldRelease(env: ServerEnv, now: number): Promise<number | JobOutcome> {
  const settled = await settleOpenHold(env, now);
  if (settled === 'unverified') return { changed: 0, more: false, failure: new JobFailure('recovery_hold_unverified') };
  return settled !== null && settled.state !== 'open' ? 1 : 0;
}

/**
 * An operator's full backup holds every object its snapshot names until its artifact completes. The hold is the
 * backup's own: nothing settles it against a producer, no age releases it, and the operator releases it when its
 * artifact completes or when it gives the attempt up. While it is open, deletion defers, and for its first day
 * (`OPERATOR_HOLD_DEFERS_MS`) this Deployment admits none of its own exports.
 */
type OperatorHoldState = 'open' | 'released' | 'absent' | 'producer';

interface OperatorHold {
  state: OperatorHoldState;
  acquiredAt: number | null;
  releasedAt: number | null;
  releaseReason: string | null;
  /** The Deployment that answered for this hold, read in the same statement, or null when it named none. */
  source: RecoveryHoldSource | null;
}

/** Opens the operator hold `token`, answering whether this call opened it. Retrying the same token never opens a second. */
export async function acquireOperatorHold(env: Pick<ServerEnv, 'db'>, token: string, now: number): Promise<boolean> {
  return acquireRecoveryHold(env.db, token, now, 'operator');
}

/**
 * What the table holds for `token`: an open or released operator hold, a token no hold carries, or a token that is a
 * producer hold, which an operator never releases.
 */
export async function inspectOperatorHold(env: Pick<ServerEnv, 'db'>, token: string): Promise<OperatorHold> {
  const { hold, source } = await readRecoveryHold(env.db, token);
  if (hold === null) return { state: 'absent', acquiredAt: null, releasedAt: null, releaseReason: null, source };
  const held = { acquiredAt: hold.acquiredAt, releasedAt: hold.releasedAt, releaseReason: hold.releaseReason, source };
  if (hold.holder !== 'operator') return { state: 'producer', ...held };
  return { state: hold.releasedAt === null ? 'open' : 'released', ...held };
}

/** Releases the operator hold `token`, answering whether this call released it. A released hold stays released. */
export async function settleOperatorHold(env: Pick<ServerEnv, 'db'>, token: string, now: number, reason: OperatorHoldRelease): Promise<boolean> {
  return releaseOperatorHold(env.db, token, now, reason);
}

/** The operator hold open on this Deployment, if any: what a status answer reports and an operator command refuses against. */
export async function openOperatorHold(env: Pick<ServerEnv, 'db'>): Promise<{ token: string; acquiredAt: number } | null> {
  const row = await openRecoveryHold(env.db, 'operator');
  return row === null ? null : { token: row.token, acquiredAt: row.acquiredAt };
}
