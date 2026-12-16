/**
 * What a tool call runs with: the storage, the principal the credential
 * names, and the Project the call addresses.
 *
 * Three principals reach the tool surface. A member, whose credential is
 * Deployment-wide: its call reads the request's header Project unless it
 * names another with `project`, and a named Project is the decision's to
 * resolve — one the Deployment has never seen is answered as absent, never
 * created. A run, whose credential the dispatcher minted for one
 * run: its call reads that run's Project and no other, and may call only the
 * `(tool, op)` pairs its task declares (`run-surface.ts`). An External Agent
 * grant, whose row names one Project: its call reads and records into that
 * Project and no other, and names no session — it cites a pull request or a
 * commit instead. `project` is judged before any handler runs
 * (`server.ts callTool`), and no handler receives it.
 *
 * A write names the principal behind it twice: `agent_id` is the actor class —
 * the built-in `user` agent for a member, the run's agent for a run, the
 * grant's own agent row for a grant — and `author` is the instance, a member
 * id, a run id or a grant id. The writer that stores the change derives both
 * from whom its call was decided for (`core/tool-changes.ts`).
 */
import type { ProtocolAdmission, ToolDecisions } from '../auth/authorization.js';
import type { ServerEnv } from '../core/adapters.js';
import { recordRunCall, recordRunReads, type RunCallFailure } from '../db/runs/evidence.js';
import { sessionNamedByRun } from '../db/runs/lifecycle.js';
import { classify, emit } from '../telemetry.js';
import { taskTools } from '../core/task-catalogue.js';
import { readWindowFor, type ReadWindow } from '../core/read-window.js';
import { runAllowlist, type RunAllowlist } from './run-allowlist.js';
import { unknownTool } from './validate.js';

interface MemberPrincipal {
  kind: 'member';
  memberId: string;
  machineId: string;
  tokenId: string;
}

interface GrantPrincipal {
  kind: 'grant';
  grantId: string;
}

export interface RunPrincipal {
  kind: 'run';
  dryRun?: boolean;
  runId: string;
  task: string | null;
  /** The agent the run dispatched under; every write it makes carries it as `agent_id`. */
  agentId: string;
  /** The session the run's dispatch named, or null; the only session a run may write against. */
  sessionId: string | null;
  /** The context the dispatch recorded, as stored; the run tools parse what they need from it and never take it from arguments. */
  runContext: string | null;
  /** The model the run's claim named, or null. */
  model: string | null;
  tokenId: string;
  allow: RunAllowlist;
  /** How much of the Project one pass of this run may read. */
  window: ReadWindow;
}

type Principal = MemberPrincipal | GrantPrincipal | RunPrincipal;

/** One admitted call: the Project it was decided for, over the store that carries its writes. */
export interface ToolContext {
  env: ServerEnv;
  projectId: string;
  principal: Principal;
  now: number;
}

/** Whom a request was admitted as, before any call of it is decided. It holds no store: `decisions` judges each of that caller's calls afresh, and no one else's. */
export interface ProtocolContext {
  env: Omit<ServerEnv, 'db'>;
  decisions: ToolDecisions;
  /** The Project a call that names none addresses; null for a member whose request named none. */
  projectId: string | null;
  principal: Principal;
  now: number;
  /** The server clock at each write. */
  clock: () => number;
}

/** A domain refusal the tool answers as a result rather than an error, the shape the member-side handlers answer. */
export interface ToolFailure {
  ok: false;
  error: string;
}

export const failure = (error: string): ToolFailure => ({ ok: false, error });

/** The run's surface is its task's declared tools mapped onto MCP; a dry run keeps the reads and loses every write. */
export function protocolContext(env: ProtocolContext['env'], { principal, decisions }: ProtocolAdmission,
  { projectId, now, clock }: { projectId?: string; now: number; clock: () => number }): ProtocolContext {
  const request = { env, decisions, now, clock };
  if (principal.kind === 'member') return { ...request, projectId: projectId ?? null, principal };
  if (principal.kind === 'grant') return { ...request, projectId: principal.projectId, principal: { kind: 'grant', grantId: principal.grantId } };
  const { run, tokenId } = principal;
  return {
    ...request, projectId: run.projectId,
    principal: {
      kind: 'run', dryRun: run.dryRun === 1, runId: run.id, task: run.task, agentId: run.agentId, sessionId: sessionNamedByRun(run),
      runContext: run.runContext, model: run.model, tokenId,
      allow: runAllowlist(taskTools(run.task), { dryRun: run.dryRun === 1 }),
      window: readWindowFor(run.task),
    },
  };
}

/**
 * Record one MCP tool call a run's credential made, against the run.
 *
 * Only a run principal is recorded: a member's call is the dashboard's own
 * traffic and a grant's is its own surface, and neither is work a run owes.
 *
 * Only a call the surface admitted is recorded, answered or failed; a failed
 * one carries what its failure said. A refused call writes nothing at all —
 * the one rule that keeps a credential from turning calls it may not make into
 * rows — and it is named in telemetry instead.
 */
export async function recordRunToolCall(
  ctx: ToolContext,
  call: { tool: string; op: string; durationMs: number; failure?: RunCallFailure },
): Promise<void> {
  const p = ctx.principal;
  if (p.kind !== 'run') return;
  await recordRunCall(ctx.env.db, { projectId: ctx.projectId }, {
    runId: p.runId, toolName: call.tool, op: call.op, durationMs: call.durationMs, recordedAt: ctx.now,
    ...(call.failure === undefined ? {} : { failure: call.failure }),
  });
}

/**
 * Note the sessions served to a run's call, to be recorded against the run once the answer is sent.
 *
 * Only a run principal is noted: a member's and a grant's reads are no run's work. The record is written after the
 * answer and settles its own failure, so a read is answered whether or not its record lands, and never waits on it;
 * a record that fails is named in telemetry and the run's record lacks that read.
 */
export function noteRunReads(ctx: ToolContext, sessionIds: readonly string[]): void {
  const p = ctx.principal;
  if (p.kind !== 'run' || sessionIds.length === 0) return;
  const { env, projectId, now } = ctx;
  const unrecorded = (err: unknown) => emit({ kind: 'run_reads_unrecorded', runId: p.runId, projectId, error: classify(err) });
  try {
    env.afterResponse(async () => {
      try {
        await recordRunReads(env.db, { projectId }, { runId: p.runId, tokenId: p.tokenId, sessionIds, receivedAt: now });
      } catch (err) {
        unrecorded(err);
      }
    });
  } catch (err) {
    unrecorded(err);
  }
}

/** The code a refusal that names none of its own is answered, counted and recorded under. */
export const TOOL_REFUSED = 'tool_failure';

/** A tool's refusal — the `{ ok: false, error }` it answered — as its code and message; null for any other answer. */
export function refusalOf(result: unknown): RunCallFailure | null {
  if (typeof result !== 'object' || result === null) return null;
  const { ok, error, code } = result as { ok?: unknown; error?: unknown; code?: unknown };
  if (ok !== false || typeof error !== 'string') return null;
  return { code: typeof code === 'string' && code.length > 0 ? code : TOOL_REFUSED, message: error };
}

/** The identifiers telemetry names the principal by. */
export function principalFields(ctx: Pick<ToolContext, 'principal'>): Record<string, string> {
  const p = ctx.principal;
  if (p.kind === 'member') return { memberId: p.memberId, tokenId: p.tokenId };
  if (p.kind === 'run') return { runId: p.runId, tokenId: p.tokenId };
  return { grantId: p.grantId };
}

/** The run behind a call on the run-only surface. Only a run principal reaches those tools; any other is refused as a tool that does not exist. */
export function runOf(ctx: ToolContext, tool: string): RunPrincipal {
  if (ctx.principal.kind !== 'run') throw unknownTool(tool);
  return ctx.principal;
}
