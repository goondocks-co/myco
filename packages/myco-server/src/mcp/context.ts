/**
 * Whom a tool surface answers: the principal the credential names, and the
 * Project a call that names none addresses.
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
import type { RunCallFailure } from '../db/runs/evidence.js';
import { taskTools } from '../core/task-catalogue.js';
import { MAX_PAGE } from '../read/scope.js';
import { runAllowlist, type RunAllowlist } from './run-allowlist.js';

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

interface RunPrincipal {
  kind: 'run';
  runId: string;
  task: string | null;
  tokenId: string;
  allow: RunAllowlist;
}

type Principal = MemberPrincipal | GrantPrincipal | RunPrincipal;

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

/** Why a list cannot be read with this `limit`, or null when it can: one it would not keep to is refused, never replaced by the default. */
export const limitRefusal = (limit: unknown): string | null => typeof limit !== 'number' || (limit >= 1 && limit <= MAX_PAGE) ? null
  : `limit ${limit} is outside 1–${MAX_PAGE}; nothing was read. Repeat the call with a limit in that range, or none.`;

/** The run's surface is its task's declared tools mapped onto MCP; a dry run keeps the reads and loses every write. */
export function protocolContext(env: ProtocolContext['env'], { principal, decisions }: ProtocolAdmission,
  { projectId, now, clock }: { projectId?: string; now: number; clock: () => number }): ProtocolContext {
  const request = { env, decisions, now, clock };
  if (principal.kind === 'member') return { ...request, projectId: projectId ?? null, principal };
  if (principal.kind === 'grant') return { ...request, projectId: principal.projectId, principal: { kind: 'grant', grantId: principal.grantId } };
  const { run, tokenId } = principal;
  return {
    ...request, projectId: run.projectId,
    principal: { kind: 'run', runId: run.id, task: run.task, tokenId, allow: runAllowlist(taskTools(run.task), { dryRun: run.dryRun === 1 }) },
  };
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
export function principalFields(ctx: Pick<ProtocolContext, 'principal'>): Record<string, string> {
  const p = ctx.principal;
  if (p.kind === 'member') return { memberId: p.memberId, tokenId: p.tokenId };
  if (p.kind === 'run') return { runId: p.runId, tokenId: p.tokenId };
  return { grantId: p.grantId };
}
