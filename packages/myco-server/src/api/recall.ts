import { captureMask } from '../core/capture-mask.js';
import { retainRenderedReceipts } from '../db/context/rendered.js';
import { discardContextReceipt } from '../db/context/discard.js';
/**
 * The recall surface: what a member's hooks are served for one prompt, and for
 * one session or subagent start.
 *
 * A session start may name the repository's git remote. Binding it here costs
 * one idempotent write on a call the member already makes, and it is what lets
 * a later tool call name this Project by its remote rather than by an id the
 * agent has no way to know.
 *
 * The route answers within the hook's own budget, so it composes and answers in
 * one call and holds no state of its own beyond the records `core/recall.ts`
 * writes. `skipped` names, for every contributor that served nothing, the gate
 * it closed on — or the contributor alone when it failed — so a caller reads an
 * empty block as a named decision rather than a silence.
 */
import { machineBlockFor } from '../core/machine-settings.js';
import type { ServerEnv } from '../core/adapters.js';
import type { RouteContext } from '../context.js';
import { composePromptContext, composeSessionContext, readRecallLeaves } from '../core/recall.js';
import { parseSessionContextIdentity, type SessionContextIdentity } from '@goondocks/myco-shared/recall';
import { resolveSemanticSearch } from '../core/search.js';
import { settingsWriter } from '../core/settings.js';
import { classify, emit, refusal } from '../telemetry.js';
import { turnStartedAt, turnStartedAtAsk } from '../ingest/turns.js';
import { commit } from '../db/index.js';
import { startTurn } from '../db/sessions/turns.js';
import { refused } from '../ingest/events.js';
import { sessionWriteAdmission } from '../ingest/projections.js';
import type { AskNaming } from '../core/injection.js';
import { ASK_IDENTITY_MARKER, isPromptIdScheme, isPromptScopeReason, type PromptIdScheme } from '@goondocks/myco-shared/prompt-identity';
import { sharesSessionScheme } from '../ingest/prompt-scheme.js';
import { recordProjectRemote } from '../core/remotes.js';
import { connectAfterBinding } from '../core/github-app-connect.js';
import { MAX_REMOTE_CHARS, normalizeRemote } from '@goondocks/myco-shared/member-protocol';

const MAX_SESSION_CHARS = 384;
const MAX_PROMPT_ID_CHARS = 192;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
/** The prompt text, bounded already: the pipeline caps the whole body in bytes before this handler runs. */
const promptText = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

function parseBody(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const BAD_BODY = refusal('body is not an object', 'parse');

/**
 * Open the session's turn, past the answer: the prompt asking for context is the turn's start, and the answer never
 * waits on the write. It is registered before anything is composed, so a compose that is slow, fails, or is cut off
 * by a client that stopped waiting still leaves the turn open: the deferral outlives the request on both targets.
 * Nothing the answer does waits on it: on the hosted target the write runs beside the compose, and on the
 * self-hosted target, where deferred work starts at once, it is one keyed UPDATE ahead of the compose's reads. A
 * write that fails, or cannot be deferred, is reported and leaves the answer as it is; the session then reads as
 * working only while its receipts are recent.
 */
export function noteTurnStarted(env: ServerEnv, ctx: RouteContext, sessionId: string, promptId: string | null, askedAt: number | null = null): void {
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

/** The ask's own instant, where it names one: a non-negative safe integer of milliseconds on the member's clock. */
const instant = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);

/**
 * How an ask names its prompt. A `v1` ask (`identity` is the marker) carries its own instant and exactly one of the
 * prompt's id and why it names none, and with an id, from a member of a Deployment that names `prompt-scheme`, the
 * scheme it derived that id by; an ask without the marker is an older member's, which names the id its hook minted and
 * is recorded as sent.
 */
function askNaming(body: Record<string, unknown>): { ok: true; naming: AskNaming; scheme: PromptIdScheme | null } | { ok: false; reason: string } {
  const promptId = str(body.promptId, MAX_PROMPT_ID_CHARS);
  const askedAt = instant(body.at);
  if (body.identity === undefined) {
    return promptId === null ? { ok: false, reason: 'prompt context requires sessionId, promptId and text' }
      : { ok: true, naming: { promptId, scopeReason: null, askProtocol: 'legacy', askedAt }, scheme: null };
  }
  if (body.identity !== ASK_IDENTITY_MARKER) return { ok: false, reason: `prompt context names identity ${ASK_IDENTITY_MARKER} or none` };
  if (askedAt === null) return { ok: false, reason: 'a prompt context ask with identity names its own instant (at)' };
  const scopeReason = body.scopeReason === undefined ? null : isPromptScopeReason(body.scopeReason) ? body.scopeReason : undefined;
  if (scopeReason === undefined) return { ok: false, reason: 'prompt context scopeReason is not a reason recorded here' };
  if ((promptId === null) === (scopeReason === null)) return { ok: false, reason: 'a prompt context ask with identity names promptId or scopeReason, not both' };
  const scheme = body.promptScheme === undefined ? null : isPromptIdScheme(body.promptScheme) ? body.promptScheme : undefined;
  if (scheme === undefined) return { ok: false, reason: 'prompt context promptScheme is not a scheme named here' };
  if (scheme !== null && promptId === null) return { ok: false, reason: 'a prompt context ask names promptScheme only with promptId' };
  return { ok: true, naming: { promptId, scopeReason, askProtocol: 'v1', askedAt }, scheme };
}

export async function handlePromptContext(env: ServerEnv, ctx: RouteContext): Promise<Response> {
  const body = parseBody(ctx.body);
  if (!body) return Response.json(refused(ctx, BAD_BODY));

  const sessionId = str(body.sessionId, MAX_SESSION_CHARS);
  const text = promptText(body.text);
  const named = askNaming(body);
  const rendered = body.rendered === undefined ? [] : body.rendered;
  if (!Array.isArray(rendered) || !rendered.every(id => str(id, MAX_PROMPT_ID_CHARS) !== null)) {
    return Response.json(refused(ctx, refusal('rendered must be an array of receipt ids', 'parse')));
  }
  if (sessionId === null || text === null || !named.ok) {
    return Response.json(refused(ctx, refusal(named.ok ? 'prompt context requires sessionId, promptId and text' : named.reason, 'parse')));
  }
  // Registered first and never awaited: the turn opens whatever becomes of the compose below. It opens only a turn of a
  // session this machine holds (`startTurn`).
  noteTurnStarted(env, ctx, sessionId, named.naming.promptId, named.naming.askProtocol === 'v1' ? named.naming.askedAt : null);
  // Records naming a session are written only by the machine that holds it, as its events are: read here, and held
  // again on every write the compose below makes.
  const admission = sessionWriteAdmission(ctx, sessionId);
  const unwritable = await admission.refusal(env.db);
  if (unwritable !== null) return Response.json(refused(ctx, unwritable));
  await retainRenderedReceipts(env.db, { project: ctx.projectId, session: sessionId, receipts: rendered, machine: ctx.machineId });
  // A prompt id derived under a scheme the session's prompts are not named by names no prompt of it: the ask is
  // recorded as session-scoped for that reason.
  const naming: AskNaming = named.scheme !== null && !(await sharesSessionScheme(env.db, ctx.projectId, sessionId, named.scheme))
    ? { ...named.naming, promptId: null, scopeReason: 'scheme' } : named.naming;
  const [leaves, capabilityOn] = await Promise.all([
    readRecallLeaves(env.db),
    settingsWriter(env.db).capabilityEnabled(ctx.projectId, 'cortex'),
  ]);
  const served = await composePromptContext(env.db, { projectId: ctx.projectId }, leaves, capabilityOn, {
    sessionId, text: (await captureMask(env))(text), now: ctx.now, admission, agent: body.agent, ...naming,
  }, () => resolveSemanticSearch(env), env.platform?.classifyError, ctx.contextTimings);
  if (served.refusal !== undefined) return Response.json(refused(ctx, served.refusal));
  return Response.json({ persisted: true, ...served });
}

/** Release a prompt selection that the member did not render. */
export async function handleDiscardContext(env: ServerEnv, ctx: RouteContext): Promise<Response> {
  const body = parseBody(ctx.body);
  const sessionId = body === null ? null : str(body.sessionId, MAX_SESSION_CHARS);
  const receiptId = body === null ? null : str(body.receiptId, MAX_PROMPT_ID_CHARS);
  if (sessionId === null || receiptId === null) return Response.json(refused(ctx, refusal('discard context requires sessionId and receiptId', 'parse')));
  const admission = sessionWriteAdmission(ctx, sessionId);
  const unwritable = await admission.refusal(env.db);
  if (unwritable !== null) return Response.json(refused(ctx, unwritable));
  await discardContextReceipt(env.db, { project: ctx.projectId, session: sessionId, receipt: receiptId, now: ctx.now, machine: ctx.machineId });
  return Response.json({ persisted: true });
}

/** A sub-agent's block is recorded under its name, which every reader of the Project sees: the name is masked first, as a prompt's text is. */
async function maskedIdentity(env: ServerEnv, identity: SessionContextIdentity): Promise<SessionContextIdentity> {
  const { agentId, agentType } = identity;
  if (identity.kind !== 'subagent' || (agentId === undefined && agentType === undefined)) return identity;
  const mask = await captureMask(env);
  return { ...identity, agentId: agentId && mask(agentId), agentType: agentType && mask(agentType) };
}

export async function handleSessionContext(env: ServerEnv, ctx: RouteContext): Promise<Response> {
  const body = parseBody(ctx.body);
  if (!body) return Response.json(refused(ctx, BAD_BODY));

  // A preview names no session: the block is composed for a member about to have sessions, and nothing is recorded.
  const preview = body.preview === true;
  const sessionId = preview ? null : str(body.sessionId, MAX_SESSION_CHARS);
  const identity = parseSessionContextIdentity(body);
  if ((sessionId === null && !preview) || (preview && body.sessionId !== undefined) || identity === null) {
    const reason = preview
      ? 'a session context preview names no sessionId, and kind "start" or "subagent"'
      : body.kind === 'compact'
        ? 'compact context requires sessionId and a positive safe-integer compaction ordinal'
        : 'session context requires sessionId and kind "start" or "subagent"';
    return Response.json(refused(ctx, refusal(reason, 'parse')));
  }
  // A block is recorded only for a session this machine may write, as its events are: read here, and held again on
  // the record's own write. A preview records nothing.
  const admission = preview || sessionId === null ? null : sessionWriteAdmission(ctx, sessionId);
  const unwritable = admission === null ? null : await admission.refusal(env.db);
  if (unwritable !== null) return Response.json(refused(ctx, unwritable));

  // A session start is where a member first names its repository, and the
  // binding is what lets a later tool call address this Project by remote.
  //
  // A remote past the bound is a fault of the caller's own making and is
  // refused. A remote this Deployment cannot normalize is DROPPED:
  // the member sends whatever `git remote get-url origin` prints, and a
  // checkout whose origin is a filesystem path is an ordinary clone rather than
  // a malformed request. Refusing it would cost that repository its whole
  // session block — the Project line, the instructions, everything — on every
  // session, to bind a name no caller looks up.
  // A preview binds nothing: no session start has named this repository yet.
  const named = preview ? undefined : body.remote;
  if (named !== undefined) {
    if (typeof named !== 'string' || named.length > MAX_REMOTE_CHARS) {
      return Response.json(refused(ctx, refusal(`remote must be a string of at most ${MAX_REMOTE_CHARS} characters`, 'parse')));
    }
    const remote = normalizeRemote(named);
    if (remote !== null && await recordProjectRemote(env.db, ctx.projectId, remote, ctx.now, ctx.memberId)) {
      connectAfterBinding(env, { projectId: ctx.projectId, remote, boundBy: ctx.memberId }, ctx.clock ?? (() => ctx.now));
    }
  }

  const asked = await maskedIdentity(env, identity);
  const [leaves, capabilityOn] = await Promise.all([
    readRecallLeaves(env.db),
    settingsWriter(env.db).capabilityEnabled(ctx.projectId, 'cortex'),
  ]);
  const [served, machine] = await Promise.all([
    composeSessionContext(env.db, { projectId: ctx.projectId }, leaves, capabilityOn, { sessionId: sessionId ?? '', ...asked, now: ctx.now },
      { ...(admission === null ? { preview: true as const } : { admission }), classifyError: env.platform?.classifyError }),
    // The machine's own settings, where the member asking claims it; a machine keeps them from its session start.
    machineBlockFor(env.db, ctx.memberId, ctx.machineId, ctx),
  ]);
  if (served.refusal !== undefined) return Response.json(refused(ctx, served.refusal));
  return Response.json({ persisted: true, ...served, ...(machine === null ? {} : { machine }) });
}
