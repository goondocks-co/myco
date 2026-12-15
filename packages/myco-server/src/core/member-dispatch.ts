import type { ServerEnv } from './adapters.js';
import type { MemberWriteActor } from '../auth/member-write-store.js';
import { projectKey, type ReadScope } from '../auth/authorization.js';
import { MAX_WORKER_RUN_SECONDS } from '@goondocks/myco-shared/harness-health';
import { refused } from '../db/index.js';
import { RUN_SESSION_TOMBSTONED, deploymentTaskCeilingWindow } from '../db/runs/claim.js';
import { CeilingReached, DispatchAdmissionRefused, prepareDispatch, dispatchPrepared } from './harness.js';
import { DEFAULT_DISPATCH_TIMEOUT_SECONDS } from './run-deadline.js';
import { RUNTIME_SERVED_TASKS } from './worker-selection.js';
import type { ActorCeiling } from './runs.js';
import { discoverCurationPreview, InvalidCurationContinuation } from './curation-preview.js';
import { memberRunsPerDay } from './schedule-rules.js';
import { curationDailyLimit } from './settings.js';
import { emit } from '../telemetry.js';
import { CURATION_TASK, runTimeoutForTask } from './task-catalogue.js';
import { buildTaskInput } from './task-inputs.js';

interface Viewer { actor: MemberWriteActor; now: number }

const DAY_MS = 86_400_000;

/**
 * The ceiling on a member who is not an admin: `memberRunsPerDay` runs of the task in a rolling day, across every
 * Project, counted by who started them. Curation previews have a separate per-admin, per-Project allowance.
 */
async function memberCeiling(env: ServerEnv, ctx: Viewer, task: string): Promise<ActorCeiling | undefined> {
  if (ctx.actor.authority === 'admin') return undefined;
  return { actor: ctx.actor.memberId, task, perDay: await memberRunsPerDay(env, task), sinceMs: ctx.now - DAY_MS };
}

/** A member's day of runs of a task: how many they may start, how many they have, and when the oldest leaves the window once it is full. */
interface MemberAllowance { perDay: number; used: number; resetsAt: number | null }

async function allowanceOf(env: ServerEnv, ceiling: ActorCeiling): Promise<MemberAllowance> {
  const window = await deploymentTaskCeilingWindow(env.db, ceiling.task, ceiling.sinceMs, ceiling.actor, ceiling.perDay);
  return { perDay: ceiling.perDay, used: window.used, resetsAt: window.pivotAt === null ? null : window.pivotAt + DAY_MS };
}

/** The caller's day of runs of `task`, as the dispatch would count it; null for an uncapped task. */
export async function memberAllowance(env: ServerEnv, ctx: Viewer, task: string): Promise<MemberAllowance | null> {
  const ceiling = await memberCeiling(env, ctx, task);
  return ceiling === undefined ? null : allowanceOf(env, ceiling);
}

export interface MemberDispatch {
  task: string;
  timeoutSeconds?: number;
  dryRun: boolean;
  group?: string;
  continuation?: unknown;
}

/** All dispatch effects use the same admitted Project, actor and spending authority. */
export async function dispatchForMember(env: ServerEnv, scope: ReadScope,
  ctx: Viewer & { origin: string; fresh: boolean }, request: MemberDispatch) {
  const { projectId } = projectKey(scope);
  const { task, dryRun, group } = request;
  const { actor, now, fresh } = ctx;
  const admin = actor.authority === 'admin';
  // An admin's bound, else the task's own budget, else the flat default. A member runs a task on its own budget.
  const timeoutSeconds = admin && request.timeoutSeconds !== undefined && request.timeoutSeconds > 0 && request.timeoutSeconds <= MAX_WORKER_RUN_SECONDS
    ? request.timeoutSeconds
    : runTimeoutForTask(task) ?? DEFAULT_DISPATCH_TIMEOUT_SECONDS;
  // Only the tasks the launch seam serves need one attached. A worker-served task queues whether or not a worker is.
  if (env.harnessLaunch === undefined && RUNTIME_SERVED_TASKS.includes(task)) return { kind: 'unavailable' } as const;
  if (task === CURATION_TASK && !admin) return { kind: 'curation_admin', dryRun } as const;
  const params = task === CURATION_TASK && group !== undefined ? { group } : undefined;
  const prepared = await prepareDispatch(env, task, projectId, { curationPreview: dryRun && admin });
  if (!prepared.ok) return { kind: 'refused', refusal: prepared.refusal, capability: prepared.capability } as const;
  if (task === CURATION_TASK && !dryRun) return { kind: 'preview_only' } as const;
  const ceiling: ActorCeiling | undefined = task === CURATION_TASK
    ? { actor: actor.memberId, task, projectId, perDay: await curationDailyLimit(env.db, projectId), sinceMs: now - DAY_MS }
    : await memberCeiling(env, ctx, task);
  let preview;
  try {
    preview = task === CURATION_TASK ? await discoverCurationPreview(env, { projectId, now, group, continuation: request.continuation }) : null;
  } catch (error) {
    if (!(error instanceof InvalidCurationContinuation)) throw error;
    return { kind: 'invalid_continuation', message: error.message } as const;
  }
  // Unchanged input returns without dispatching a run.
  const built = preview === null ? await buildTaskInput(env, task, projectId, now, { fresh, params, dryRun })
    : preview.input === null ? null : { unchanged: false as const, input: preview.input };
  if (preview !== null && built === null) return { kind: 'no_preview', outcome: preview.outcome, continuation: preview.continuation } as const;
  if (built !== null && built.unchanged) {
    emit({ kind: 'harness_unchanged', task, projectId, actor: actor.memberId });
    return { kind: 'unchanged' } as const;
  }
  const input = built === null ? {}
    : { instruction: built.input.instruction, inputHash: built.input.inputHash, counts: built.input.counts, context: built.input.context };
  try {
    const dispatched = await dispatchPrepared(env, prepared.prepared, { serverUrl: ctx.origin, actor: actor.memberId, timeoutSeconds,
      ...input, params, options: { dryRun, fresh } }, now, { ceiling, actor });
    return { kind: 'started', answer: { ...dispatched, ...(preview === null ? {} : { outcome: preview.outcome, continuation: preview.continuation }) } } as const;
  } catch (error) {
    if (refused(error, RUN_SESSION_TOMBSTONED)) return { kind: 'tombstoned' } as const;
    if (error instanceof CeilingReached && ceiling !== undefined) {
      const resetsAt = task === CURATION_TASK ? null : (await allowanceOf(env, ceiling)).resetsAt;
      return { kind: 'daily_limit', task, perDay: ceiling.perDay, resetsAt, now } as const;
    }
    if (error instanceof DispatchAdmissionRefused) return { kind: 'refused', refusal: error.refusal, capability: error.capability } as const;
    throw error;
  }
}
