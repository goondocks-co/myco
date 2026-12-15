import { captureMask, maskFields } from './capture-mask.js';
import { admitAgentLine, agentLineNotation, agentLineTaskState } from './agent-line.js';
import { OPTIONAL_TEXT_BOUNDS, MAX_SPORE_ID_CHARS, MAX_SPORE_TAG_CHARS, MAX_FILE_PATH_CHARS, PROVENANCE_REF_MAX, COMMIT_REF_MIN_CHARS, COMMIT_REF_MAX_CHARS } from './spore-input-contract.js';
import { runRefusal } from './run-tool-contract.js';
import { memberWriteStore, MemberWriteRefused } from '../auth/member-write-store.js';
import { SPORE_STATUSES, MAX_SPORE_CONTENT_BYTES, type ResolutionAction, type SporeProvenance, type SporeStatus } from './spores.js';
import { consolidateSpores, resolveSpore, restoreSpore, type ResolveOutcome, type SporeExpectation } from '../db/spores/lifecycle.js';
import { eraseSpore, type EraseOutcome } from '../db/spores/erase.js';
import { importRefused, getSpore, insertSpore, repairImportedSporeSource } from '../db/spores/records.js';
import { mintSporeId, overSporeCap, planSporeConsolidation, planSporeResolution, SPORE_CAP_REASON, sporeTags, sporeExpectations } from './spore-writes.js';
import { dispatchedBeforeLedger, servedSessionStore, ServedSessionRefused, SESSION_NOT_SERVED } from '../db/runs/served.js';
import { extractionSourceSession } from '../db/documents/prompt-locator.js';
import { turns_promptInSession as promptInSession } from '../read/catalog/turns.js';
import {
  sessions_projectHoldsSession as projectHoldsSession,
  sessions_sessionHeldByMachine as sessionHeldByMachine,
} from '../read/catalog/sessions.js';
import { EXTRACTION_TASK } from './task-catalogue.js';
import { AGENT_LINE_GUIDANCE } from './injection.js';
import { nearSpores, SAVE_NEAR_MATCHES } from './spore-near-matches.js';
import { USER_AGENT_ID } from '../constants.js';
import { importPolicy, sporeImportEnabled, SPORE_IMPORT_DISABLED, SPORE_IMPORT_NOT_ADMIN, SPORE_IMPORT_MACHINE_REQUIRED } from './import-policy.js';
import { authorize, memberSubject } from '../auth/authorization.js';
import type { Classifier, Refusal } from '../telemetry.js';
import { ensureAgent } from '../db/runs/state.js';
import type { RelationalStore, ServerEnv } from './adapters.js';
import type { ProjectKey } from '../read/scope.js';

/** A member writes from a machine, or from the dashboard with none (`machineId: null`), where no session can be cited. */
type SporePrincipal = { kind: 'member'; memberId: string; machineId: string | null } | { kind: 'grant'; grantId: string }
  | { kind: 'run'; runId: string; task: string | null; agentId: string; sessionId: string | null };
interface SporeWriteContext { env: ServerEnv; projectId: string; principal: SporePrincipal; now: number; saveId?: string }
type SporeWriteInput = Record<string, unknown>;
type SporeWriteFailure = { ok: false; error: string; code?: string; classifier?: Classifier; spore_id?: string; repair?: string; repairCall?: {tool:string;op:string;page?:number;id?:string} };
const failure = (error: string, repairCall?: SporeWriteFailure['repairCall']): SporeWriteFailure => ({ ok: false, error, ...(repairCall === undefined ? {} : {repairCall}) });
const importFailure = (refused: Refusal): SporeWriteFailure => ({ ...failure(refused.reason), classifier: refused.classifier });
const SESSION_NOT_FOUND = 'session_id not found';
/** The code of a write refused because its source was erased, on every surface; an erased spore takes no further change. */
export const SPORE_ERASED = 'spore_erased' satisfies Classifier;
const erasedFailure = (id: string): SporeWriteFailure => ({ ...failure('this spore was erased and takes no further change: it cannot be retired, replaced, merged or made current again. Nothing was saved.',
  { tool: 'myco_spores', op: 'get', id }), code: SPORE_ERASED, classifier: SPORE_ERASED });

const writerOf = (ctx: SporeWriteContext) => {
  const p = ctx.principal;
  return p.kind === 'member' ? { agentId: USER_AGENT_ID, author: p.memberId }
    : p.kind === 'grant' ? { agentId: p.grantId, author: p.grantId } : { agentId: p.agentId, author: p.runId };
};
async function sessionOf(ctx: SporeWriteContext, scope: ProjectKey, input: SporeWriteInput): Promise<{ ok: true; sessionId: string | null } | SporeWriteFailure> {
  const named = typeof input.session_id === 'string' && input.session_id.length > 0 ? input.session_id : undefined;
  const p = ctx.principal;
  if (p.kind === 'grant') return named === undefined ? { ok: true, sessionId: null } : failure(SESSION_NOT_FOUND);
  if (p.kind === 'run') {
    if (named !== undefined && named !== p.sessionId) return failure(`session_id ${JSON.stringify(named)} is invalid for this run; ${p.sessionId === null ? 'no session id is valid: omit session_id' : 'valid session_id is '+JSON.stringify(p.sessionId)}`);
    return { ok: true, sessionId:p.sessionId !== null && await projectHoldsSession(ctx.env.db,scope,p.sessionId) ? p.sessionId : null };
  }
  if (named !== undefined && (p.machineId === null || !await sessionHeldByMachine(ctx.env.db, scope, named, p.machineId))) return failure(SESSION_NOT_FOUND);
  return { ok: true, sessionId: named ?? null };
}
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined);

/** The session citation of a new spore, admitted for its principal. */
async function sourceOf(input: SporeWriteInput, ctx: SporeWriteContext, scope: ProjectKey): Promise<{ ok: true; sessionId: string | null; db: RelationalStore } | SporeWriteFailure> {
  const promptId = str(input.prompt_id);
  if (ctx.principal.kind === 'run' && ctx.principal.task === EXTRACTION_TASK) {
    if (!(await dispatchedBeforeLedger(ctx.env.db, scope, ctx.principal.runId)) || (promptId === undefined && str(input.session_id) !== undefined)) {
      const sessionId = str(input.session_id);
      if (sessionId === undefined) return failure('session_id is missing; extraction requires the supporting session served in material',{tool:'myco_run_learning',op:'material',page:1});
      const db = await servedSessionStore(ctx.env.db, scope, ctx.principal.runId, sessionId);
      if (db === null) return failure(`${SESSION_NOT_SERVED}; requested session_id ${JSON.stringify(sessionId)}`,{tool:'myco_run_learning',op:'material',page:1});
      return { ok: true, sessionId, db };
    }
    if (promptId === undefined) return failure('prompt_id is required for extraction spore writes');
    const sessionId = await extractionSourceSession(ctx.env.db, scope.projectId, promptId);
    if (sessionId === null) return failure('prompt_id not found in exactly one live session; call again without prompt_id, with the session_id served with its material');
    const named = str(input.session_id);
    if ((named !== undefined && named !== sessionId) || (ctx.principal.sessionId !== null && ctx.principal.sessionId !== sessionId)) return failure(SESSION_NOT_FOUND);
    return { ok: true, sessionId, db: ctx.env.db };
  }
  const session = await sessionOf(ctx, scope, input);
  if (!session.ok) return session;
  if (input.prompt_id !== undefined && (promptId === undefined || session.sessionId === null || !(await promptInSession(ctx.env.db, scope, session.sessionId, promptId)))) return failure('prompt_id not found');
  return { ...session, db: ctx.env.db };
}

const PROVENANCE_KINDS: ReadonlySet<string> = new Set(['pr', 'commit']);
/** The agent line a write carries, or the one thing wrong with it; a line carries no code notation, and a run's line states no task's state. */
function agentLineOf(input: SporeWriteInput, principal: SporePrincipal): { ok: true; agentLine: string } | SporeWriteFailure {
  const admitted = admitAgentLine(input.agent_line);
  if ('error' in admitted) return failure(admitted.error + '. ' + AGENT_LINE_GUIDANCE);
  const again = { tool: 'myco_spores', op: String(input.op) };
  const notation = agentLineNotation(admitted.line);
  if (notation !== null) return failure(`agent_line contains code notation ${JSON.stringify(notation)}; nothing was saved. Say the situation and guidance in plain words, keep the path, flag or symbol in the body, and call myco_spores op "${again.op}" again.`, again);
  const taskState = principal.kind === 'run' ? agentLineTaskState(admitted.line) : null;
  return taskState === null ? { ok: true, agentLine: admitted.line }
    : failure(`agent_line states the state of a task, ${JSON.stringify(taskState)}; nothing was saved. A branch to check or a pull request's merge status is wrong once the task ends. Write what stays true afterwards: the situation and its lesson, with any branch or pull request only in content as where it was observed, and call myco_spores op "${again.op}" again; when no lesson remains, save nothing.`, again);
}
const COMMIT_REF = new RegExp(`^[0-9a-f]{${COMMIT_REF_MIN_CHARS},${COMMIT_REF_MAX_CHARS}}$`);

/** One refusal for every malformed citation, so a caller learns the shape and nothing about the store. */
const PROVENANCE_REASON = 'provenance_kind and provenance_ref are given together: kind "pr" with an https URL, or kind "commit" with a sha';

/** What a write cites in place of a session, none, or the one thing wrong with the citation. */
function provenanceOf(input: SporeWriteInput): { ok: true; provenance: SporeProvenance | null } | SporeWriteFailure {
  const kind = str(input.provenance_kind);
  const ref = str(input.provenance_ref);
  if (input.provenance_kind === undefined && input.provenance_ref === undefined) return { ok: true, provenance: null };
  if (kind === undefined || ref === undefined || !PROVENANCE_KINDS.has(kind)) return failure(`${PROVENANCE_REASON}; kind is ${JSON.stringify(kind) ?? 'missing'}, ref is ${ref === undefined ? 'missing' : ref.length+' characters'}`);
  if (new TextEncoder().encode(ref).byteLength > PROVENANCE_REF_MAX) return failure(`provenance_ref is ${new TextEncoder().encode(ref).byteLength} UTF-8 bytes; the limit is ${PROVENANCE_REF_MAX}`);
  if (kind === 'commit' && !COMMIT_REF.test(ref)) return failure(`provenance_ref is ${ref.length} characters; commit requires ${COMMIT_REF_MIN_CHARS}–${COMMIT_REF_MAX_CHARS} hexadecimal characters`);
  if (kind === 'pr' && !ref.startsWith('https://')) return failure(`provenance_ref is ${ref.length}-character text without an https:// prefix; pr requires an https URL`);
  return { ok: true, provenance: { kind: kind as SporeProvenance['kind'], ref } };
}

/** What a successor problem reads as: a grant sees only its own spores, so another writer's spore reads as absent. */
function successorFailure(ctx: SporeWriteContext, state: string, newSporeId: string | null): SporeWriteFailure {
  if (ctx.principal.kind === 'grant') return failure('spore_id not found');
  if (state === 'missing') return failure('new_spore_id not found');
  if (state === 'self') return failure('new_spore_id names the same spore as the source; a spore cannot replace itself. Name a different active spore.');
  const id = newSporeId === null ? {} : { id: newSporeId };
  const next = ctx.principal.kind !== 'run' ? { tool: 'myco_spores', op: 'get', ...id }
    : { tool: 'myco_run_spores', op: 'get', ...id };
  return failure(`new_spore_id ${JSON.stringify(newSporeId)} is ${state}, not active; it cannot take the source's place. Nothing was saved. Reread it and name its active successor.`, next);
}

type ResolveInput = { sporeId: string; status: SporeStatus; action: ResolutionAction; newSporeId: string | null; reason: string | null; sessionId: string | null; provenance: SporeProvenance | null; expect: SporeExpectation; eventId?: string };

async function resolve(ctx: SporeWriteContext, scope: ProjectKey, input: ResolveInput): Promise<Settled> {
  const by = writerOf(ctx);
  const { sporeId, status, action, newSporeId, reason, sessionId, provenance, expect, eventId } = input;
  const outcome = await resolveSpore(ctx.env.db, scope, {
    status, now: ctx.now, expect, authority: ctx.principal,
    event: { id: eventId ?? crypto.randomUUID(), agentId: by.agentId, author: by.author, sporeId, action, newSporeId, reason, sessionId, provenance, createdAt: ctx.now },
  });
  return settled(ctx, sporeId, newSporeId, outcome);
}

type Settled = true | 'duplicate' | SporeWriteFailure | (SporeWriteFailure & { status: string; revision: number; reason: string });

/** A lifecycle commit's outcome as the writer reads it: done, a replay, or the refusal naming what to reread. */
function settled(ctx: SporeWriteContext, sporeId: string, newSporeId: string | null, outcome: ResolveOutcome): Settled {
  if (typeof outcome === 'object') {
    if (outcome.error === 'successor') return successorFailure(ctx, outcome.state, newSporeId);
    const repair = ctx.principal.kind === 'run' ? {} : { repair: 'Nothing was saved. Reread it, then decide again.' };
    return { ...failure(outcome.error, { tool: 'myco_spores', op: 'get', id: sporeId }), status: outcome.status, revision: outcome.revision, reason: outcome.reason, spore_id: sporeId, ...repair };
  }
  if (outcome === false || outcome === 'import_disabled') return failure('spore_id not found');
  if (outcome === 'erased') return erasedFailure(sporeId);
  return outcome === 'duplicate' ? 'duplicate' : true;
}

function sporeMetadataError(input: SporeWriteInput): string | null {
  if (input.channel === 'import' && input.file_path != null && (typeof input.file_path !== 'string' || !input.file_path || input.file_path.length > MAX_FILE_PATH_CHARS)) return `file_path must be nonempty text of at most ${MAX_FILE_PATH_CHARS} characters`;
  for (const [field, max] of Object.entries(OPTIONAL_TEXT_BOUNDS)) {
    const value = input[field];
    if (value !== undefined && value !== null && (typeof value !== 'string' || value.length === 0 || value.length > max)) return `${field} is ${typeof value === 'string' ? value.length : 'not text'} characters; expected nonempty text of at most ${max} characters`;
  }
  if (input.tags !== undefined && input.tags !== null) {
    if (!Array.isArray(input.tags)) return `tags is ${typeof input.tags}; expected an array of strings`;
    const malformed = input.tags.findIndex(tag => typeof tag !== 'string');
    if (malformed !== -1) return `tags[${malformed}] is ${typeof input.tags[malformed]}; expected a string`;
    const chars = sporeTags(input.tags)?.length ?? 0;
    if (chars > MAX_SPORE_TAG_CHARS) return `serialized tags is ${chars} characters; the limit is ${MAX_SPORE_TAG_CHARS}`;
  }
  return null;
}

/** An erase as the one operation that offers it asks for it; it carries no text. */
interface SporeEraseInput { op: 'erase'; id: string; expect_revision: number }
/** What an erase answers; `not_admin` when the caller is not an administrator as the write lands. */
export type SporeEraseResult = EraseOutcome | 'not_admin';
const isErase = (input: SporeWriteInput | SporeEraseInput): input is SporeEraseInput => input.op === 'erase';

/** Erase one spore under the administrator's authority as the store holds it when the write lands. */
async function eraseSporeWrite({ id, expect_revision: revision }: SporeEraseInput, { env, projectId, principal, now }: SporeWriteContext): Promise<SporeEraseResult> {
  if (principal.kind !== 'member') return 'not_admin';
  try {
    return await eraseSpore(memberWriteStore(env.db, principal.memberId, 'admin'), { projectId }, { id, revision, actor: principal.memberId, now });
  } catch (error) {
    if (error instanceof MemberWriteRefused) return 'not_admin';
    throw error;
  }
}

export async function writeSpore(input: SporeWriteInput | SporeEraseInput, ctx: SporeWriteContext): Promise<unknown> {
  if (isErase(input)) return eraseSporeWrite(input, ctx);
  const result = await admittedSporeWrite(maskFields(await captureMask(ctx.env), input, [
    'content', 'consolidated_content', 'agent_line', 'context', 'tags', 'properties', 'file_path', 'reason',
    'provenance_ref', 'type', 'observation_type', 'content_hash',
  ]), ctx);
  if (ctx.principal.kind !== 'run' || result === null || typeof result !== 'object' || !('ok' in result) || result.ok !== false || !('error' in result)) return result;
  const { repairCall, ...refused } = result as SporeWriteFailure;
  const stale = result.error === 'stale';
  const id = (stale && 'spore_id' in result && typeof result.spore_id === 'string' ? result.spore_id : undefined)
    ?? input.id ?? input.old_spore_id ?? (Array.isArray(input.source_spore_ids) ? (input.source_spore_ids[0]?.id ?? input.source_spore_ids[0]) : undefined);
  return {
    ...refused,
    ...runRefusal({
      what: `myco_spores op ${String(input.op)}${typeof id === 'string' ? ' for ' + JSON.stringify(id) : ''}`,
      actual: stale && 'reason' in result ? String(result.reason) : String(result.error),
      next: stale ? { tool: 'myco_run_spores', op: 'get', id } : (repairCall ?? { tool: 'myco_spores', op: String(input.op) }),
      repair: stale ? 'Re-read the source and reassess its current status and revision before deciding again.' : 'Correct the named input and retain the same sources.',
    }),
  };
}

async function admittedSporeWrite(input: SporeWriteInput, ctx: SporeWriteContext): Promise<unknown> {
  const invalid = sporeMetadataError(input);
  if (invalid !== null) return failure(invalid);
  try { return await admitSporeWrite(input, ctx); }
  catch (error) {
    if (input.channel === 'import') {
      if (error instanceof MemberWriteRefused) return importFailure(SPORE_IMPORT_NOT_ADMIN);
      if (importRefused(error)) return importFailure(SPORE_IMPORT_DISABLED);
    }
    if (error instanceof ServedSessionRefused) return failure(SESSION_NOT_SERVED,{tool:'myco_run_learning',op:'material',page:1});
    throw error;
  }
}

async function admitSporeWrite(input: SporeWriteInput, ctx: SporeWriteContext): Promise<unknown> {
  const scope = { projectId: ctx.projectId };
  const { db } = ctx.env;
  const op = input.op;
  if (input.status !== undefined && !(SPORE_STATUSES as readonly unknown[]).includes(input.status)) return failure(`status is ${JSON.stringify(input.status)}; expected ${SPORE_STATUSES.join(', ')}`);
  if (input.channel === 'import') return importSporeWrite(input, ctx);
  if (op === 'save') {
    const content = str(input.content);
    const type = str(input.type);
    if (content === undefined) return failure('content is required for op: save');
    if (type === undefined || type.length > MAX_SPORE_ID_CHARS) return failure(`type is ${type === undefined ? 'missing or not text' : type.length+' characters'}; expected nonempty text of at most ${MAX_SPORE_ID_CHARS} characters`);
    if (overSporeCap(content)) return failure(`${SPORE_CAP_REASON}; content is ${new TextEncoder().encode(String(input.content ?? input.consolidated_content ?? '')).length} UTF-8 bytes`);
    const by = writerOf(ctx);
    const cited = provenanceOf(input);
    if (!cited.ok) return cited;
    const lined = agentLineOf(input, ctx.principal);
    if (!lined.ok) return lined;
    const session = await sourceOf(input, ctx, scope);
    if (!session.ok) return session;
    const spore = await insertSpore(session.db, scope, {
      id: ctx.saveId ?? mintSporeId(type), agentId: by.agentId, sessionId: session.sessionId, observationType: type,
      content, context: str(input.context) ?? null, filePath: null, tags: sporeTags(input.tags), contentHash: str(input.content_hash) ?? null, properties: str(input.properties) ?? null, importance: int(input.importance),
      author: by.author, provenance: cited.provenance, agentLine: lined.agentLine, createdAt: ctx.now,
    });
    if (spore === null) return ctx.saveId === undefined ? failure('Spore was not recorded') : { id: ctx.saveId, duplicate: true };
    const curating = ctx.principal.kind === 'run' && ctx.principal.task === EXTRACTION_TASK;
    return {
      id: spore.id, observation_type: spore.observationType, status: spore.status, created_at: spore.createdAt, revision: spore.revision,
      near_matches: await nearSpores(ctx.env, scope, spore.id, lined.agentLine, curating ? undefined : SAVE_NEAR_MATCHES),
    };
  }

  const expectations = ['supersede', 'obsolete', 'consolidate'].includes(String(op))
    ? sporeExpectations(input.op === 'consolidate' && input.new_spore_id !== undefined ? { ...input, op: 'resolve' } : input, ctx.principal.kind === 'run' ? ctx.principal.runId : undefined)
    : { ok: true as const, expect: {} };
  if (!expectations.ok) return failure(expectations.reason);

  if (op === 'supersede' || (op === 'consolidate' && input.new_spore_id !== undefined)) {
    const planned = planSporeResolution({
      action: op === 'supersede' ? 'supersede' : 'consolidate', sporeId: str(input.old_spore_id) ?? str(input.id), newSporeId: str(input.new_spore_id), reason: str(input.reason),
    });
    if (!planned.ok) return failure(planned.reason);
    const plan = planned.plan;
    const cited = provenanceOf(input);
    if (!cited.ok) return cited;
    const session = await sessionOf(ctx, scope, input);
    if (!session.ok) return session;
    const outcome = await resolve(ctx, scope, { sporeId: plan.sporeId, status: plan.status, action: plan.action, newSporeId: plan.newSporeId, reason: plan.reason, sessionId: session.sessionId, provenance: cited.provenance, expect: expectations.expect, eventId: str(input.event_id) });
    if (outcome !== true && outcome !== 'duplicate') return outcome;
    return { old_spore: plan.sporeId, new_spore: plan.newSporeId, status: plan.status, ...(outcome === 'duplicate' ? { duplicate: true } : {}) };
  }

  if (op === 'obsolete') {
    const planned = planSporeResolution({ action: 'obsolete', sporeId: str(input.id), reason: str(input.reason) });
    if (!planned.ok) return failure(planned.reason);
    const plan = planned.plan;
    const cited = provenanceOf(input);
    if (!cited.ok) return cited;
    const session = await sessionOf(ctx, scope, input);
    if (!session.ok) return session;
    const outcome = await resolve(ctx, scope, { sporeId: plan.sporeId, status: plan.status, action: 'obsolete', newSporeId: null, reason: plan.reason, sessionId: session.sessionId, provenance: cited.provenance, expect: expectations.expect, eventId: str(input.event_id) });
    if (outcome !== true && outcome !== 'duplicate') return outcome;
    return { spore: plan.sporeId, status: plan.status, ...(outcome === 'duplicate' ? { duplicate: true } : {}) };
  }

  if (op === 'consolidate') {
    const planned = planSporeConsolidation({
      sources: 'sources' in expectations ? expectations.sources : [],
      content: str(input.consolidated_content),
      observationType: str(input.observation_type),
      reason: str(input.reason),
    });
    if (!planned.ok) return failure(planned.reason);
    const plan = planned.plan;
    const by = writerOf(ctx);
    const cited = provenanceOf(input);
    if (!cited.ok) return cited;
    const lined = agentLineOf(input, ctx.principal);
    if (!lined.ok) return lined;
    const session = await sourceOf(input, ctx, scope);
    if (!session.ok) return session;
    const { wisdom, consolidated, stale } = await consolidateSpores(session.db, scope, {
      wisdom: {
        id: mintSporeId(plan.observationType), agentId: by.agentId, sessionId: session.sessionId, observationType: plan.observationType,
        content: plan.content, context: null, filePath: null, tags: sporeTags(input.tags), contentHash: null, properties: null,
        author: by.author, provenance: cited.provenance, agentLine: lined.agentLine, createdAt: ctx.now,
      },
      sources: plan.sources,
      event: { agentId: by.agentId, author: by.author, reason: plan.reason, sessionId: session.sessionId, provenance: cited.provenance, createdAt: ctx.now },
      now: ctx.now, authority: ctx.principal,
    });
    if (stale !== undefined) {
      if (stale.erased) return erasedFailure(stale.id);
      if (stale.status === null) return failure(ctx.principal.kind === 'grant' ? 'spore_id not found' : `source_spore_id not found: ${stale.id}`);
      const wanted = `active${stale.expected === null ? '' : ` at revision ${stale.expected}`}`;
      return { ...failure('stale', { tool: 'myco_spores', op: 'get', id: stale.id }), spore_id: stale.id, status: stale.status, revision: stale.revision,
        reason: `source ${stale.id} is ${stale.status} at revision ${stale.revision}; expected ${wanted}. Nothing was saved: no wisdom spore was stored and no source moved. `
          + `Reread ${stale.id}, then consolidate again with the sources that are still active at their current revisions.` };
    }
    return { new_spore_id: wisdom.id, sources_consolidated: consolidated, status: 'consolidated', created_at: wisdom.createdAt };
  }

  if (op === 'restore') {
    const id = str(input.id);
    if (id === undefined) return failure('id is required for op: restore');
    const restoring = sporeExpectations({ expect_revision: input.expect_revision });
    if (!restoring.ok) return failure(restoring.reason);
    const by = writerOf(ctx);
    const outcome = settled(ctx, id, null, await restoreSpore(db, scope, {
      now: ctx.now, revision: restoring.expect.revision, authority: ctx.principal,
      event: { id: crypto.randomUUID(), agentId: by.agentId, author: by.author, sporeId: id, reason: str(input.reason) ?? null, sessionId: null, provenance: null, createdAt: ctx.now },
    }));
    if (outcome !== true && outcome !== 'duplicate') return outcome;
    return { spore: id, status: 'active' };
  }

  return failure('unknown spore operation');
}

/** Admins import their own history while the Deployment explicitly admits spore import. */
async function importSporeWrite(input: SporeWriteInput, ctx: SporeWriteContext): Promise<unknown> {
  const p = ctx.principal;
  if (p.kind !== 'member') return importFailure(SPORE_IMPORT_NOT_ADMIN);
  const subject = await memberSubject(ctx.env.db, p.memberId, 'http');
  if (!authorize(subject, 'admin', { kind: 'project', deploymentId: subject.deploymentId, projectId: ctx.projectId, exists: true })) return importFailure(SPORE_IMPORT_NOT_ADMIN);
  if (p.machineId === null) return importFailure(SPORE_IMPORT_MACHINE_REQUIRED);
  if (!(await sporeImportEnabled(ctx.env.db)) || !(await importPolicy(ctx.env.db)).enabled) return importFailure(SPORE_IMPORT_DISABLED);
  ctx = { ...ctx, env: { ...ctx.env, db: memberWriteStore(ctx.env.db, p.memberId, 'admin') } };
  const scope = { projectId: ctx.projectId };
  const session = await sessionOf(ctx, scope, input);
  if (!session.ok) return session;
  const cited = provenanceOf(input);
  if (!cited.ok) return cited;
  const agentId = str(input.agent_id);
  if (agentId === undefined || agentId.length > MAX_SPORE_ID_CHARS) return failure('agentId is required for import');
  await ensureAgent(ctx.env.db, { id: agentId, name: agentId, provider: null, model: null, enabled: true }, ctx.now);
  const at = int(input.created_at) ?? ctx.now;
  if (input.op === 'save') {
    const id = str(input.id), content = str(input.content), type = str(input.type);
    if (id === undefined || content === undefined || type === undefined || overSporeCap(content)) return failure('import requires id, type and bounded content');
    if (input.status !== undefined && !(SPORE_STATUSES as readonly unknown[]).includes(input.status)) return failure('invalid spore status');
    const row = { id, agentId, sessionId: session.sessionId, observationType: type, content, author: p.memberId,
      channel: 'import' as const, provenance: cited.provenance, status: input.status as SporeStatus | undefined, createdAt: at, context: str(input.context) ?? null,
      filePath: str(input.file_path) ?? null, tags: typeof input.tags === 'string' ? input.tags : sporeTags(input.tags),
      contentHash: str(input.content_hash) ?? null, properties: str(input.properties) ?? null, importance: int(input.importance), agentLine: str(input.agent_line) ?? null };
    const saved = await insertSpore(ctx.env.db, scope, row);
    if (saved === null) {
      const source = await repairImportedSporeSource(ctx.env.db, scope, { id, agentId, content, sessionId: session.sessionId, author: p.memberId, createdAt: int(input.created_at) });
      if (await getSpore(ctx.env.db, scope, id) === null) return failure('Spore was not recorded');
      if (source === 'pending') return failure('the existing spore source could not be restored');
      return { id, duplicate: true, ...(source === 'kept' ? { sourceKept: true } : {}) };
    }
    return { id };
  }
  const action = input.op;
  if (action !== 'supersede' && action !== 'obsolete' && action !== 'consolidate') return failure('invalid resolution action');
  const id = str(input.id) ?? str(input.old_spore_id);
  const eventId = str(input.event_id);
  if (id === undefined || eventId === undefined) return failure('import resolution requires source and event id');
  const status = input.status;
  if (!(SPORE_STATUSES as readonly unknown[]).includes(status)) return failure('import resolution requires a known final status');
  const newSporeId = str(input.new_spore_id) ?? null;
  if (action === 'supersede' && newSporeId === null) return failure('supersede requires new_spore_id');
  const expect = sporeExpectations({ ...input, op: 'resolve' });
  if (!expect.ok) return failure(expect.reason);
  const outcome = await resolveSpore(ctx.env.db, scope, { status: status as SporeStatus, now: at, expect: expect.expect, event: { id: eventId, agentId, author: p.memberId, sporeId: id,
    action, newSporeId, reason: str(input.reason) ?? null, sessionId: session.sessionId, provenance: cited.provenance, channel: 'import', createdAt: at } });
  if (outcome === 'import_disabled') return importFailure(SPORE_IMPORT_DISABLED);
  if (typeof outcome === 'object' && outcome.error === 'successor') return failure(`new_spore_id cannot take the source's place: ${outcome.state}`);
  if (typeof outcome === 'object') return { ...failure(outcome.error), status: outcome.status, revision: outcome.revision, reason: outcome.reason };
  if (outcome === 'erased') return erasedFailure(id);
  return { resolved: outcome !== false, ...(outcome === 'duplicate' ? { duplicate: true } : {}) };
}
