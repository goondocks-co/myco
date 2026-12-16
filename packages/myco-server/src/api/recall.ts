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
import { contextOperation, machineOperation, type ContextMachine } from '../auth/operation-handler.js';
import { dashboardPolicies } from '../auth/http-authorization.js';
import { composePromptContext, composeSessionContext, readRecallLeaves } from '../core/recall.js';
import { parseSessionContextIdentity, type SessionContextIdentity } from '@goondocks/myco-shared/recall';
import { settingsWriter } from '../core/settings.js';
import { refusal } from '../telemetry.js';
import { sessionWriteAdmission } from '../ingest/projections.js';
import type { AskNaming } from '../core/injection.js';
import { ASK_IDENTITY_MARKER, isPromptIdScheme, isPromptScopeReason, type PromptIdScheme } from '@goondocks/myco-shared/prompt-identity';
import { sharesSessionScheme } from '../ingest/prompt-scheme.js';
import { MAX_REMOTE_CHARS, normalizeRemote } from '@goondocks/myco-shared/member-protocol';

const MAX_SESSION_CHARS = 384;
const MAX_PROMPT_ID_CHARS = 192;

const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
/** The prompt text, bounded already: the pipeline caps the whole body in bytes before this handler runs. */
const promptText = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

const BAD_BODY = refusal('body is not an object', 'parse');

/** The Deployment's recall leaves, and whether the Project serves recall at all. */
const recallPolicy = ({ db, projectId }: ContextMachine) => Promise.all([readRecallLeaves(db), settingsWriter(db).capabilityEnabled(projectId, 'cortex')]);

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

export const handlePromptContext = contextOperation(async (machine, request) => {
  if (request.form !== 'object') return machine.refuse(BAD_BODY);
  const { db, projectId, machineId, now } = machine, body = request.fields;

  const sessionId = str(body.sessionId, MAX_SESSION_CHARS);
  const text = promptText(body.text);
  const named = askNaming(body);
  const rendered = body.rendered === undefined ? [] : body.rendered;
  if (!Array.isArray(rendered) || !rendered.every(id => str(id, MAX_PROMPT_ID_CHARS) !== null)) {
    return machine.refuse(refusal('rendered must be an array of receipt ids', 'parse'));
  }
  if (sessionId === null || text === null || !named.ok) {
    return machine.refuse(refusal(named.ok ? 'prompt context requires sessionId, promptId and text' : named.reason, 'parse'));
  }
  // Registered first and never awaited: the turn opens whatever becomes of the compose below. It opens only a turn of a
  // session this machine holds (`startTurn`).
  machine.startTurnLater(sessionId, named.naming.promptId, named.naming.askProtocol === 'v1' ? named.naming.askedAt : null);
  // Records naming a session are written only by the machine that holds it, as its events are: read here, and held
  // again on every write the compose below makes.
  const admission = sessionWriteAdmission(machine, sessionId);
  const unwritable = await admission.refusal(db);
  if (unwritable !== null) return machine.refuse(unwritable);
  await retainRenderedReceipts(db, { project: projectId, session: sessionId, receipts: rendered, machine: machineId });
  // A prompt id derived under a scheme the session's prompts are not named by names no prompt of it: the ask is
  // recorded as session-scoped for that reason.
  const naming: AskNaming = named.scheme !== null && !(await sharesSessionScheme(db, projectId, sessionId, named.scheme))
    ? { ...named.naming, promptId: null, scopeReason: 'scheme' } : named.naming;
  const [leaves, capabilityOn] = await recallPolicy(machine);
  const served = await composePromptContext(db, { projectId }, leaves, capabilityOn, {
    sessionId, text: (await machine.mask())(text), now, admission, agent: body.agent, ...naming,
  }, machine.semantic, machine.classifyError, machine.timings);
  return served.refusal !== undefined ? machine.refuse(served.refusal) : Response.json({ persisted: true, ...served });
});

/** Release a prompt selection that the member did not render. */
export const handleDiscardContext = machineOperation(dashboardPolicies.machineMemory, async (machine, body) => {
  const sessionId = body.form !== 'object' ? null : str(body.fields.sessionId, MAX_SESSION_CHARS);
  const receiptId = body.form !== 'object' ? null : str(body.fields.receiptId, MAX_PROMPT_ID_CHARS);
  if (sessionId === null || receiptId === null) return machine.refuse(refusal('discard context requires sessionId and receiptId', 'parse'));
  const { db, projectId, machineId, now } = machine;
  const unwritable = await sessionWriteAdmission(machine, sessionId).refusal(db);
  if (unwritable !== null) return machine.refuse(unwritable);
  await discardContextReceipt(db, { project: projectId, session: sessionId, receipt: receiptId, now, machine: machineId });
  return Response.json({ persisted: true });
});

/** A sub-agent's block is recorded under its name, which every reader of the Project sees: the name is masked first, as a prompt's text is. */
async function maskedIdentity(machine: ContextMachine, identity: SessionContextIdentity): Promise<SessionContextIdentity> {
  const { agentId, agentType } = identity;
  if (identity.kind !== 'subagent' || (agentId === undefined && agentType === undefined)) return identity;
  const mask = await machine.mask();
  return { ...identity, agentId: agentId && mask(agentId), agentType: agentType && mask(agentType) };
}

export const handleSessionContext = contextOperation(async (machine, request) => {
  if (request.form !== 'object') return machine.refuse(BAD_BODY);
  const { db, projectId, now } = machine, body = request.fields;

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
    return machine.refuse(refusal(reason, 'parse'));
  }
  // A block is recorded only for a session this machine may write, as its events are: read here, and held again on
  // the record's own write. A preview records nothing.
  const admission = preview || sessionId === null ? null : sessionWriteAdmission(machine, sessionId);
  const unwritable = admission === null ? null : await admission.refusal(db);
  if (unwritable !== null) return machine.refuse(unwritable);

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
      return machine.refuse(refusal(`remote must be a string of at most ${MAX_REMOTE_CHARS} characters`, 'parse'));
    }
    const remote = normalizeRemote(named);
    if (remote !== null) await machine.bindRemote(remote);
  }

  const asked = await maskedIdentity(machine, identity);
  const [leaves, capabilityOn] = await recallPolicy(machine);
  const [served, settings] = await Promise.all([
    composeSessionContext(db, { projectId }, leaves, capabilityOn, { sessionId: sessionId ?? '', ...asked, now },
      { ...(admission === null ? { preview: true as const } : { admission }), classifyError: machine.classifyError }),
    // The machine's own settings, where the member asking claims it; a machine keeps them from its session start.
    machine.settings(),
  ]);
  return served.refusal !== undefined ? machine.refuse(served.refusal)
    : Response.json({ persisted: true, ...served, ...(settings === null ? {} : { machine: settings }) });
});
