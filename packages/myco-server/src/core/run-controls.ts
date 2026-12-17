import { runStatus, finishedRun, terminalRun } from '@goondocks/myco-shared/vocabulary';
import { runControlRefusalCode } from '@goondocks/myco-shared/run-control';
import { claimRun, runReference } from '../db/runs/claim.js';
import { recordRunCall, RUN_CALL_RESULT_CHARS, runCallResult } from '../db/runs/evidence.js';
import { getRun, recordRunControlRefusal, type HeldRun, type RunCaller, type RunUpdate } from '../db/runs/lifecycle.js';
import type { RunTransition } from '../db/runs/live-run-write.js';
import { classify, emit } from '../telemetry.js';
import type { RelationalStore, ServerEnv } from './adapters.js';
import { maskWrite } from './capture-mask.js';
import { advanceEmbedding } from './embedding/step.js';
import { closeErrorCode, diagnosticErrorCode } from './reader-codes.js';
import { commitRunUpdate } from './release.js';
import { attemptOf } from './run-deadline.js';
import { decideRunEnd, emitLateHarnessError, endedAnswer, recordReport, REPORT_TEXT_FIELDS, runEndingContext } from './run-postconditions.js';
import { RunWorkOff, RunWriteExpired } from './run-write-store.js';
import type { ClaimOutcome, RunInsert } from './runs.js';

/** The calls a run makes to drive itself, each served at `/runs/<name>`. */
export type RunControlName = RunTransition | 'embedding-step';

/** A run at the one control its request was admitted to. `env` writes as that attempt, and only where the control may. */
export interface ControlledRun {
  env: ServerEnv;
  run: Readonly<HeldRun>;
  caller: RunCaller;
  now: number;
  /** Spends the capacity an ended run frees. The Deployment does it: the run that freed it holds nothing by then. */
  drain: () => Promise<unknown>;
}

/** What a transition did, or null where the run had already passed on when it was written. */
async function unlessPassed<T>(transition: Promise<T>): Promise<T | null> {
  try { return await transition; } catch (error) {
    if (error instanceof RunWriteExpired) return null;
    throw error;
  }
}

/** What becomes of the run the update ends, and what the runtime is told when its task does not support that ending. */
async function settledUpdate({ env, run, now }: ControlledRun, update: RunUpdate) {
  if (!finishedRun(update.status)) return { update, unmet: null, context: undefined };
  const error = typeof update.error === 'string' ? update.error : null;
  const { status, unmet, endedNote } = await decideRunEnd(env.db, run, run, update.status, error);
  return { unmet, context: runEndingContext(endedNote, error), update: unmet === null
    ? { ...update, status, ...(endedNote === null ? {} : { error: null }) }
    : { ...update, status: runStatus.key.failed, completed_at: now, error: unmet } };
}

export const runControls = {
  /** Starts the run its dispatch recorded. Nothing a claim sends chooses another run, task or instruction. */
  async claim({ env, run, caller, now }: ControlledRun, offer: Pick<RunInsert, 'harness' | 'provider' | 'model' | 'startedAt'>): Promise<ClaimOutcome> {
    const { id, agentId, task, runContext } = run;
    const embeddingConfigured = env.vectors !== undefined && (await env.embeddingProvider?.()) != null;
    return await unlessPassed(claimRun(env.db, run, { id, agentId, task, runContext, ...offer, instruction: null, dryRun: run.dryRun === 1, dispatchedBy: caller.tokenId },
      { taskName: task ?? '', admission: { kind: 'embedding' }, dispatchedOnly: true, embeddingConfigured, caller }, now))
      ?? { claimed: false, running: await runReference(env.db, run, id) };
  },

  /**
   * Applies a partial update, and ends the run where it names an ending. A close the task's evidence does not support is
   * recorded as a failure with what is missing. The ending and the retirement of the run's credential commit together,
   * so the authority that close is written under ends with it.
   *
   * The first ending stands. An update that moved nothing is answered from what the run says by then: under another
   * dispatch, that it is no longer this caller's; under an ending, whether that is the one this close had come to.
   */
  async update(held: ControlledRun, { refusalId, update: offered }: { refusalId: string | null; update: RunUpdate }) {
    const { env, run, caller, now, drain } = held;
    const { update, unmet, context } = await settledUpdate(held, offered);
    const changed = await unlessPassed(commitRunUpdate(env, run, run.id, update, {
      now, context, errorCode: unmet === null ? diagnosticErrorCode(typeof update.error === 'string' ? update.error : null) : closeErrorCode(unmet),
      caller: { ...caller, ...(unmet === null && refusalId !== null ? { refusalId } : {}) },
    })) ?? 0;
    if (changed === 1) {
      try {
        emitLateHarnessError(run.projectId, run, context);
        if (terminalRun(update.status)) await drain();
      } catch (error) {
        emit({ kind: 'run_close_followup_failed', runId: run.id, error_class: classify(error) });
      }
    } else {
      const row = await getRun(env.db, run, run.id);
      if (row?.dispatchedBy !== caller.tokenId || attemptOf(row) !== attemptOf(run)) return { stale: true } as const;
      const ended = 'status' in update ? endedAnswer(row.status, update.status) : null;
      if (ended !== null) return ended;
    }
    return { changed, applied: changed === 1 && unmet === null, ...(unmet === null ? {} : { reason: 'postcondition' as const }) };
  },

  async report({ env, run, caller, now }: ControlledRun, offer: { agentId: string; action: string; summary: string; details: string | null; audit: unknown }): ReturnType<typeof recordReport> {
    const masked = await maskWrite(env, offer, REPORT_TEXT_FIELDS);
    return await unlessPassed(recordReport(env.db, run, { ...masked, runId: run.id, createdAt: now }, caller)) ?? { recorded: false, reason: 'unheld' };
  },

  /** Advances the index of the run's Project by one bounded step, or answers null once the Project stopped that work. */
  async 'embedding-step'({ env, run, now }: ControlledRun, _asksNothing: object) {
    if (run.dryRun === 1) return { phase: 'settled', processed: 0 };
    try { return await advanceEmbedding(env, run.projectId, now); } catch (error) {
      if (error instanceof RunWorkOff) return null;
      throw error;
    }
  },
};

export type ControlAnswer = Readonly<Record<string, unknown>>;

/** The fields of a control's answer that say whether it was admitted, never what it did. */
const ANSWER_ENVELOPE: ReadonlySet<string> = new Set(['persisted', 'held', 'claimed', 'applied', 'phase']);

/**
 * Credits an answered control to the attempt it was admitted for. A call that did something is recorded with what it
 * answered, a step's `phase` as its operation; a refused one keeps the receipt its run may close with. `db` writes for
 * that attempt alone, ended or not, so neither reaches a dispatch that replaced it.
 */
export async function creditControl(db: RelationalStore, { run, tokenId, control, now, durationMs }:
  { run: Readonly<HeldRun>; tokenId: string; control: RunControlName; now: number; durationMs: number }, answer: ControlAnswer): Promise<ControlAnswer> {
  const { persisted, claimed, applied, changed, phase } = answer;
  if (persisted === true && claimed !== false && !(applied === false && changed === 0)) {
    await recordRunCall(db, run, { runId: run.id, toolName: `/runs/${control}`, op: typeof phase === 'string' && phase.length > 0 ? phase.slice(0, RUN_CALL_RESULT_CHARS) : null,
      durationMs, recordedAt: now, result: runCallResult(answer, ANSWER_ENVELOPE) });
  }
  const code = persisted === false ? runControlRefusalCode(answer.code) : null;
  const refusalId = code === null ? null : await unlessPassed(recordRunControlRefusal(db, tokenId, code, run));
  return refusalId === null ? answer : { ...answer, refusalId };
}
