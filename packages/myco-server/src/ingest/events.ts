import { planTextRefusal, type HeldSegment } from '@goondocks/myco-shared/member-protocol';
import { refusalFinal } from '@goondocks/myco-shared/refusal-subject';
import { captureMask, type CaptureEnv } from '../core/capture-mask.js';
import { ContentTextInvalid } from '../core/registered-content.js';
import { blobRegistered, classifyBlob, contentRegistration } from '../db/storage/content-lifecycle.js';
import { provePlans, proveAttachments } from '../db/documents/session-rows.js';
import { planSections } from '../core/search-sections.js';
import { sectionWrites } from '../db/search/sections.js';
import { uuidv5 } from '../hash.js';
import { canonicalRecordId } from '@goondocks/myco-shared/record-identity';
import { resolveToolDeliveries } from '../db/capture/tool-delivery-links.js';
import { establishesLiveSource } from '../db/documents/lifecycle.js';
import { DOCUMENT_EVENT_KINDS } from '../db/document-tables.js';

import type { RunResult, ServerEnv } from '../core/adapters.js';
import { sha256Hex, sha256HexOf, utf8 } from '../hash.js';
import { emit, refusal, StorageContractError, type Classifier, type Refusal } from '../telemetry.js';
import { parseEnvelope, type CaptureEnvelope, type Refused } from './envelope.js';
import { blobFields, kindSpec, parsePayload, promptReferenceFields, type KindSpec, type Payload } from './kinds.js';
import { searchBlobsDue } from '../db/search/blob-index.js';
import { TRANSCRIPT_PARSE_ADAPTER } from '../constants.js';
import { RecordSchemeError } from './record-scheme.js';
import { checkRefusal, planKind, type KindPlan, type ReadRows, type WriteContext } from './projections.js';
import { DOCUMENT_TEXT_FIELDS, carriesText, documentText, maskPayload, textAttachment } from './document-text.js';

import {
  CONTEXT_DELIVERED_KIND,
  isDeliveredSessionRecord,
  isPromptIdScheme,
  type PromptScopeReason,
} from '@goondocks/myco-shared/prompt-identity';
import { endsTurn, turnStartFrom } from './turns.js';
import { endTurn, startTurnFromEvent } from '../db/sessions/turns.js';
import { commit, first, namedBatch, type Bound } from '../db/index.js';
import { captureChecks, eventAdmitted, rawEventInsert, type CaptureFacts } from '../db/capture/admission.js';
import { deliverAnswer, deliverInjection, deliverSessionRecord, type Delivered } from '../db/capture/deliveries.js';
import { commitSessionWrite, chargeStoredBytes, existingSessionWrite, queueDocumentEvent, sessionReceipt, storedEvent } from '../db/capture/event-write.js';

import { EVENT_INLINE_PAYLOAD_BYTES, retainedEventPayload } from './event-payload.js';
import { prepareBody, prepareEventPayload, settleUnstoredEventBody } from '../core/event-body.js';
import { uploadSettlement } from '../db/storage/object-lifecycle.js';
import { eventBodyHeldRead, eventBodyStatements, type EventBody } from '../db/events/body.js';

/** The held size and segment count of a transcript, answered on every outcome of a `transcript.segment`. On an overlap also the segments held from the offset sent, a page at a time, which a member compares with its own file, and where the last one starts, which a member that predates them sends again. */
interface TranscriptExtra {
  transcript?: { size: number; segmentCount: number; lastOffset?: number; held?: HeldSegment[] };
}

/** Stored (projected, or a duplicate), stored but not projected (a conflict with its stable `code`), or refused with its stable `code`: a refusal or a conflict without a `code` cannot be built. */
export type IngestResult =
  | ({ persisted: true; duplicate?: boolean; projected?: true } & TranscriptExtra)
  | ({ persisted: true; projected: false; code: Classifier; reason: string } & TranscriptExtra)
  | ({ persisted: false; code: Classifier; final: boolean; reason: string } & TranscriptExtra);

/**
 * Who is writing.
 *
 * `member` is a credentialed caller: the store it writes through holds its
 * authority to each commit, and its bytes are counted on its credential for
 * reporting. `server` is the Deployment writing from bytes it has already
 * accepted and already counted — a transcript it parsed — so it is counted
 * nothing and writes through the Deployment's own store, which consults no
 * credential's liveness. A member's credential rotates; the events derived from
 * the bytes that credential shipped must not stop landing when it does.
 */
type WriteOrigin = 'member' | 'server';

export interface IngestContext {
  projectId: string;
  machineId: string;
  tokenId: string;
  bodyBytes: number;
  now: number;
  /** The member's send clock; absent on requests from older members. */
  sentAt?: number;
  writeOrigin?: WriteOrigin;
  /** The member acting through a server-origin write, where a projection records who acted; absent for a member's own capture and for derived events. */ actor?: string;
}

/** A terminal refusal of the caller's own request: 200 `{persisted:false, code, final, reason}` plus one `ingest_refused` event carrying the refusal's classifier only. */
export function refused(
  ctx: Pick<IngestContext, 'projectId' | 'tokenId'>,
  { reason, classifier }: Refusal,
): IngestResult {
  emit({ kind: 'ingest_refused', projectId: ctx.projectId, tokenId: ctx.tokenId, reason: classifier });
  return { persisted: false, code: classifier, final: refusalFinal(classifier), reason };
}

/** Digest of the whole envelope: session, kind, caller time, channel, producer, and the serialized payload. */
async function envelopeHash(e: CaptureEnvelope): Promise<string> {
  const header = utf8(
    `${JSON.stringify([e.sessionId, e.kind, e.createdAt, e.channel, e.producer.adapter, e.producer.version])}\n`,
  );
  const bytes = new Uint8Array(header.byteLength + e.payloadBytes.byteLength);
  bytes.set(header, 0);
  bytes.set(e.payloadBytes, header.byteLength);
  return sha256HexOf(bytes);
}

/** The content hash a text-bearing kind records: sha256 of the inline text, or the blob key when spilled. */
async function contentHashOf(spec: KindSpec, p: Payload): Promise<string | null> {
  const inline = spec.exactlyOne?.[0];
  if (inline === undefined) return null;
  if (typeof p[inline] === 'string') return sha256Hex(p[inline] as string);
  return typeof p.blob === 'string' ? (p.blob as string) : null;
}

/** The blob key holding a kind's spilled text field, when the text travelled as a blob. */
function spilledKey(spec: KindSpec, p: Payload): string | null {
  const pair = spec.exactlyOne ?? spec.atMostOne;
  return pair && pair[1] === 'blob' && typeof p.blob === 'string' ? (p.blob as string) : null;
}

/**
 * A delivery's effect on the rows it names, through the modules that own them: each is marked delivered at the event's
 * own instant, in its own session, once, and only when this request stored the event.
 */
async function deliveryStatements(ctx: WriteContext, e: CaptureEnvelope, p: Payload): Promise<Bound[]> {
  if (e.kind !== CONTEXT_DELIVERED_KIND) return [];
  const delivered: Delivered = {
    projectId: ctx.projectId,
    sessionId: e.sessionId,
    at: e.createdAt,
    promptId: typeof p.renderedIn === 'string' ? p.renderedIn : null,
    scopeReason: typeof p.renderedScopeReason === 'string' ? (p.renderedScopeReason as PromptScopeReason) : null,
    scheme: isPromptIdScheme(p.renderedScheme) ? p.renderedScheme : null,
    eventId: e.eventId,
    nonce: ctx.nonce,
    toolCallId: typeof p.renderedToolCallKey === 'string' ? await canonicalRecordId(uuidv5, { kind: 'tool-call', sessionId: e.sessionId, source: { key: p.renderedToolCallKey, block: 0 } }) : null,
  };
  // The session record by its own key; from a member that names only the answer, through the answer while it is held.
  const record = isDeliveredSessionRecord(p.sessionRecord)
    ? deliverSessionRecord(delivered, p.sessionRecord)
    : typeof p.answerId === 'string'
      ? deliverSessionRecord(delivered, 'plan-nudge', p.answerId)
      : [];
  return [
    ...(typeof p.receiptId === 'string' ? deliverInjection(delivered, p.receiptId) : []),
    ...(typeof p.answerId === 'string' ? deliverAnswer(delivered, p.answerId) : []),
    ...record,
    ...(delivered.toolCallId === null ? [] : resolveToolDeliveries(ctx.projectId, e.sessionId, [delivered.toolCallId])),
  ];
}

/** Stores one event in a single transaction. The writer's authority is the store's to hold. The raw insert carries every other admission precondition (never a volume: capture is not refused for the bytes a credential has stored) — the shared checks derived from the catalogue and the kind's declared identities (session identity, the continued rows the kind names, referenced blobs present, referenced prompts owned by this machine — in that order) and the kind's own — so a refused event leaves no row and no count; the byte count, the session receipt, and the kind's projections apply only to the raw row this request wrote, named by a per-request nonce; same-batch reads decide the response. A stored event is read through its session's machine, so a duplicate or a conflict is answered only to the machine that wrote it and another machine's event id is refused like any other unstored one. */
export async function ingestEvent(
  env: CaptureEnv,
  ctx: IngestContext,
  body: unknown,
): Promise<IngestResult> {
  const planned = await planEventWrite(env, ctx, body);
  if (!planned.ok) return refused(ctx, planned);
  try {
    const { write } = planned;
    const { batch, results } = await commitSessionWrite(write, write.guarded, candidate => commit(env.db, ...candidate.statements));
    return batch.interpret(results);
  } finally {
    await planned.write.settleBody?.();
  }
}

const readRows = (group: RunResult[]): ReadRows => group.map(row => row.results as Record<string, unknown>[]);

/** The statements one event needs, run as one batch, and how to read their answers. */
interface EventBatch {
  statements: Bound[];
  interpret(results: readonly RunResult[]): IngestResult;
}

interface EventWrite extends EventBatch {
  /** Standalone capture can retry a refused guard. Composed batches use the unconditional form. */
  guarded?: EventBatch;
  /** Consumes a body's upload authority when its event did not store it; the caller runs it on every exit. */
  settleBody?: () => Promise<void>;
}

type PlannedWrite = { ok: true; write: EventWrite } | Refused;

/** The facts one event is admitted, read and refused by: every condition its raw insert carries is set from these. */
function captureFacts(spec: KindSpec, write: WriteContext, e: CaptureEnvelope, p: Payload, plan: KindPlan): CaptureFacts {
  const named = (fields: string[]) => fields.map((field) => (typeof p[field] === 'string' ? (p[field] as string) : null));
  return {
    project: write.projectId, session: e.sessionId, machine: write.machineId, token: write.tokenId, event: e.eventId,
    imported: e.channel === 'import', processing: write.processing === true,
    identities: plan.identities,
    blobs: named(blobFields(spec)),
    retainedPlan: spec.name === 'plan' && typeof p.planKey === 'string' ? p.planKey : null,
    prompts: named(promptReferenceFields(spec)),
    segment: plan.segment ?? null,
  };
}

export async function planEventWrite(env: CaptureEnv, ctx: IngestContext, body: unknown): Promise<PlannedWrite> {
  const bodies: EventBody[] = [];
  try { return await planPreparedWrite(env, ctx, body, bodies, Date.now()); }
  catch (error) {
    for (const unstored of bodies) await settleUnstoredEventBody(env.settle ?? uploadSettlement(env.db), unstored, ctx.now);
    throw error;
  }
}

/** Plans one write; each body it puts in the store joins `bodies`, which the caller settles when planning fails. */
async function planPreparedWrite(env: CaptureEnv, ctx: IngestContext, body: unknown, bodies: EventBody[], started: number): Promise<PlannedWrite> {
  const { db } = env;
  const requestClock = ctx.sentAt ?? ctx.now;
  const clockSource = ctx.sentAt === undefined ? 'server' : 'member';
  const parsed = parseEnvelope(body, requestClock, clockSource);
  if (!parsed.ok) return parsed;
  const e = parsed.value;
  // The transcript parser adapter is reserved for server-origin writes.
  if (e.producer.adapter === TRANSCRIPT_PARSE_ADAPTER && (ctx.writeOrigin ?? 'member') === 'member') {
    return {
      ok: false,
      ...refusal(
        `producer.adapter ${TRANSCRIPT_PARSE_ADAPTER} is reserved for the Deployment's transcript parser`,
        'invalid_field',
      ),
    };
  }
  const spec = kindSpec(e.kind);
  if (!spec) return { ok: false, ...refusal(`unknown kind ${e.kind}`, 'unknown_kind') };
  const payload = parsePayload(spec, e.payload, requestClock, clockSource);
  if (!payload.ok) return payload;
  // Document-only events are admitted as text after their referenced bodies have been hydrated.
  const deferred = spec.projection === 'raw' || (spec.projection !== 'plans' && DOCUMENT_EVENT_KINDS.includes(e.kind));
  let mask = deferred || !carriesText(e.kind, payload.value) ? null : await captureMask(env);
  const p = mask === null ? payload.value : maskPayload(mask, e.kind, payload.value);
  if (e.kind === 'session.start' && p.launchParentSessionId === e.sessionId) return { ok: false, ...refusal('launchParentSessionId must name a different session; nothing was stored. Next call: POST /events with a different launchParentSessionId or omit it.', 'invalid_field') };

  const write: WriteContext = {
    projectId: ctx.projectId,
    tokenId: ctx.tokenId,
    machineId: ctx.machineId,
    now: ctx.now,
    nonce: crypto.randomUUID(),
    actor: ctx.actor ?? null,
    processing: ctx.writeOrigin === 'server' && e.producer.adapter === TRANSCRIPT_PARSE_ADAPTER,
  };
  const digest = await envelopeHash(e);
  const contentHash = await contentHashOf(spec, p);
  let plan: KindPlan;
  try {
    plan = planKind(spec, { ctx: write, e, p, contentHash, envelopeHash: digest });
  } catch (error) {
    if (!(error instanceof RecordSchemeError) || error.code !== 'record_identity_scheme_unsupported') throw error;
    return { ok: false, ...refusal('Record identity scheme is unsupported', error.code) };
  }
  // A server-origin write is counted nothing: the bytes it derives from were
  // accepted and counted when the member shipped them.
  const charged = (ctx.writeOrigin ?? 'member') === 'member';
  const facts = captureFacts(spec, write, e, p, plan);
  const textKeys = Object.keys(DOCUMENT_TEXT_FIELDS[e.kind] ?? {}).flatMap(field => typeof p[field] === 'string' ? [p[field] as string] : []);
  const overCeiling = e.payloadBytes.byteLength > EVENT_INLINE_PAYLOAD_BYTES;
  const attachment = spec.projection === 'attachments';
  if (attachment) textKeys.push(p.blob as string);
  const bodyProof: Bound[] = [];
  const bodySource = { projectId: ctx.projectId, sessionId: e.sessionId, eventId: e.eventId, tokenId: ctx.tokenId, envelopeHash: digest, nonce: write.nonce };
  let prepared = true;
  let eventBody: EventBody | undefined;
  let maskedCopy: EventBody | undefined;
  if (textKeys.length > 0 || overCeiling) {
    const permitted = await first(db, eventAdmitted(spec, facts));
    prepared = permitted !== null;
    if (prepared) {
      for (const key of new Set(textKeys)) {
        const registered = await contentRegistration(db, ctx.projectId, key);
        if (registered === null) throw new StorageContractError('Admitted capture body is missing');
        if (spec.projection === 'plans') {
          const limit = planTextRefusal(registered.size);
          if (limit) return { ok: false, ...refusal(limit.reason, limit.code) };
        }
        if (attachment) bodyProof.push(blobRegistered.bind(ctx.projectId, key, registered.generation, registered.size));
        let text: string | null = null;
        if (!attachment || registered.utf8 !== 0) {
          try { text = await documentText(env, ctx.projectId, key, registered); }
          catch (error) {
            if (!(error instanceof ContentTextInvalid)) throw error;
            if (registered.utf8 === 1) throw new StorageContractError('Registered UTF-8 content is invalid');
          }
        }
        if (attachment && registered.utf8 === null) {
          bodyProof.push(classifyBlob.bind(ctx.projectId, key, registered.generation, registered.size, text === null ? 0 : 1));
        }
        if (text === null) {
          if (attachment && !textAttachment(registered.media_type)) continue;
          return { ok: false, ...refusal('Referenced document text must be valid UTF-8', 'invalid_field') };
        }
        if (spec.projection !== 'plans' && !attachment) continue;
        mask ??= await captureMask(env);
        const shared = mask(text);
        if (shared === text) continue;
        // The raw event retains the upload's digest and authority. Only the projected record names the derived bytes.
        maskedCopy = await prepareBody(env, { ...bodySource, source: { kind: 'document', id: e.kind + ':' + e.eventId }, payload: utf8(shared) }, ctx.now);
        bodies.push(maskedCopy);
        plan = planKind(spec, { ctx: write, e, p: { ...p, blob: maskedCopy.key }, contentHash: maskedCopy.key, envelopeHash: digest });
        const proof = attachment ? proveAttachments : provePlans;
        bodyProof.push(proof.bind(ctx.projectId, JSON.stringify([{ key: attachment ? p.attachmentId : p.planKey, id: e.eventId, blob: maskedCopy.key }])));
      }
      // A refused or duplicate event never reaches here: only an event about to be stored puts bytes in the store.
      if (overCeiling) eventBody = await prepareEventPayload(env, { ...bodySource, payload: e.payloadBytes as Uint8Array<ArrayBuffer> }, ctx.now) ?? undefined;
      if (eventBody !== undefined) bodies.push(eventBody);
    }
  }

  // Authority is judged at the time the commit runs: the request's clock moved on by what preparing took.
  const liveAt = ctx.now + Math.max(0, Date.now() - started);
  const raw = rawEventInsert(spec, facts, {
    prepared, kind: e.kind, channel: e.channel, payload: eventBody === undefined ? e.payloadJson : retainedEventPayload(e.payload),
    payloadFormat: eventBody === undefined ? 'inline' : 'blob', envelopeHash: digest, createdAt: e.createdAt, receivedAt: ctx.now,
    producerAdapter: e.producer.adapter, producerVersion: e.producer.version, blobKey: spilledKey(spec, p), payloadBytes: e.payloadBytes.byteLength,
    nonce: write.nonce, actor: write.actor,
  }, eventBody === undefined ? null : { key: eventBody.key, size: eventBody.size, generation: eventBody.generation, reservation: eventBody.upload?.reservation ?? null });

  const counted = chargeStoredBytes(charged, ctx.bodyBytes, ctx.tokenId);
  const queue = queueDocumentEvent(ctx.projectId, e.eventId, e.kind, e.producer.adapter, write.nonce);

  // A receipt records when a MEMBER last made contact. The Deployment reading
  // its own stored bytes is not contact: a parse advancing the stamp would date
  // a month-old backfilled session to now, and would hold the Deployment awake
  // on its own housekeeping. A server write still opens a session row that is
  // absent, so a derived event is never refused for want of one.
  const writer = { project: ctx.projectId, session: e.sessionId, machine: ctx.machineId, token: ctx.tokenId, event: e.eventId, nonce: write.nonce };
  const start = e.kind === 'session.start';
  const receipt = {
    charged, now: ctx.now, createdAt: e.createdAt, agent: start ? (p.agent as string) : null,
    live: !facts.imported, start,
    activityAt: ctx.sentAt === undefined ? ctx.now : Math.min(e.createdAt + (ctx.now - ctx.sentAt), ctx.now),
  };

  // The nonce, not a change count, decides whether THIS write stored the row: reading it back asks the store what
  // happened instead of asking the driver.
  const stored = storedEvent(ctx.projectId, e.eventId, ctx.machineId);
  const checks = captureChecks(spec, facts);
  const priors = plan.priors ?? [];
  const bodyReads = eventBody === undefined ? [] : [eventBodyHeldRead(eventBody)];
  // Beside the projections in the batch, outside the evidence a conflict is read from.
  // A turn's end moves the session's last turn end and closes its open turn, unless the turn started after it.
  const turnEnd = endsTurn(e, p)
    ? [endTurn({ projectId: ctx.projectId, sessionId: e.sessionId, eventId: e.eventId, endedAt: e.createdAt, nonce: write.nonce })]
    : [];
  // A turn start opens the session's turn at its own instant, after the receipt has opened the session row it names.
  const startedAt = turnStartFrom(e, p, ctx.now);
  const turnStart = startedAt === null
    ? []
    : [startTurnFromEvent({ projectId: ctx.projectId, sessionId: e.sessionId, machineId: ctx.machineId, at: startedAt, eventId: e.eventId, nonce: write.nonce })];
  const incidental = [
    ...(e.kind === 'plan' && typeof p.content === 'string' ? sectionWrites({
      project: ctx.projectId, plan: p.planKey as string, event: e.eventId, hash: contentHash,
    }, await planSections(p.planKey as string, typeof p.title === 'string' ? p.title : null, p.content)) : []),
    ...turnEnd,
    ...turnStart,
    ...await deliveryStatements(write, e, p),
    ...(eventBody === undefined ? [] : eventBodyStatements(eventBody, ctx.now, liveAt)),
  ];
  const { lifecycle, continuation } = plan;
  const existing = existingSessionWrite(writer, receipt, {
    dates: lifecycle !== undefined, turn: lifecycle?.turn !== undefined,
    establishesLive: establishesLiveSource(e.kind),
    transcript: continuation?.transcriptId ?? null,
  });
  const batch = (narrow: typeof existing) => namedBatch({
    guard: narrow ? [narrow.guard] : [],
    raw, counted, queue, receipt: narrow?.receipt ?? sessionReceipt(writer, receipt), priors,
    maskedCopy: maskedCopy === undefined ? [] : eventBodyStatements(maskedCopy, ctx.now, liveAt),
    projections: narrow && continuation ? continuation.projections : plan.projections,
    bodyProof,
    lifecycle: narrow || !lifecycle ? [] : [lifecycle.dates, ...(lifecycle.turn ? [lifecycle.turn] : [])],
    incidental, stored,
    checks: checks.map(c => c.read),
    reads: plan.reads,
    body: bodyReads,
  });

  const full = batch(null);
  let landed = false;
  const interpret = (answer: ReturnType<typeof full.group>): IngestResult => {
    const storedRow = answer.stored.results[0];
    const reads = readRows(answer.reads);
    const extra = plan.extra ? plan.extra(reads) : {};

    if (storedRow?.ingest_nonce === write.nonce) {
      landed = true;
      if (answer.projections.length > 0 && answer.projections.every((r) => r.results.length === 0)) {
        const reason = plan.conflict ? plan.conflict(reads) : 'projection did not apply';
        emit({ kind: 'projection_conflict', projectId: ctx.projectId, tokenId: ctx.tokenId, eventKind: e.kind });
        return { persisted: true, projected: false, code: 'projection_conflict', reason, ...extra };
      }
      plan.landed?.(readRows(answer.priors));
      return answer.projections.length > 0 || DOCUMENT_EVENT_KINDS.includes(e.kind)
        ? { persisted: true, projected: true, ...extra }
        : { persisted: true, ...extra };
    }
    if (storedRow) {
      if (storedRow.envelope_hash === digest) {
        return { persisted: true, duplicate: true, ...extra };
      }
      emit({ kind: 'ingest_conflict', projectId: ctx.projectId, tokenId: ctx.tokenId });
      return { persisted: false, code: 'event_id_conflict', final: refusalFinal('event_id_conflict'), reason: 'event id conflict', ...extra };
    }
    // A body verified and then lost to the release owner or expiry can land on a retry, which this answer asks for.
    if (eventBody !== undefined && answer.body[0]?.results[0]?.held !== 1) throw new Error('event_body_authority_lost');
    if (plan.heldDuplicate && plan.heldDuplicate(reads)) {
      return { persisted: true, duplicate: true, ...extra };
    }
    const sharedRows = readRows(answer.checks);
    const sharedRefusal = checks.map((c, i) => checkRefusal(c.check, ctx.machineId, sharedRows[i]?.[0])).find((r) => r !== null) ?? null;
    return { ...refused(ctx, sharedRefusal ?? plan.refusal(reads)), ...extra };
  };

  const prepare = ({ statements, group }: typeof full): EventBatch => ({
    statements, interpret: results => interpret(group(results)),
  });
  return {
    ok: true,
    write: {
      ...prepare(full),
      guarded: existing ? prepare(batch(existing)) : undefined,
      settleBody: async () => {
        if (landed) return;
        for (const unstored of bodies) await settleUnstoredEventBody(env.settle ?? uploadSettlement(db), unstored, ctx.now);
      },
    },
  };
}

/** The kind whose projected arrival, on any channel but import, asks for its session's title. */
const SESSION_END_KIND = 'session.end';
/** The channel a member ships pre-existing bytes on; an end arriving over it asks for no title. */
const IMPORT_CHANNEL = 'import';
/** The kind whose projected arrival leaves the Deployment bytes to read. */
const TRANSCRIPT_SEGMENT_KIND = 'transcript.segment';

/**
 * Stores one event a member's machine shipped, and nudges the clock for the work it leaves. `envelope` is undefined
 * where the body was not JSON. Each nudge is work of its own: one that fails changes no answer.
 */
export async function captureEvent(env: CaptureEnv & Pick<ServerEnv, 'afterResponse' | 'wake'>, ctx: IngestContext, envelope: unknown): Promise<IngestResult> {
  if (envelope === undefined) return refused(ctx, refusal('body must be JSON', 'parse'));
  const result = await ingestEvent(env, ctx, envelope);
  if (!result.persisted || result.projected !== true) return result;
  const { kind, channel, payload } = envelope as { kind: string; channel: string; payload: { blob?: unknown } };
  const nudge = (failed: 'search_wake_failed' | 'transcript_wake_failed' | 'title_wake_failed', due?: () => Promise<boolean>) => env.afterResponse(async () => {
    try { if (due === undefined || await due()) await env.wake?.(); }
    catch { emit({ kind: failed, projectId: ctx.projectId }); }
  });
  if (typeof payload.blob === 'string') nudge('search_wake_failed', () => searchBlobsDue(env.db, Date.now()));
  // Segment bytes are unread until a pass reads them: the rows appear on the next wake, not at the next idle cadence.
  if (kind === TRANSCRIPT_SEGMENT_KIND) nudge('transcript_wake_failed');
  // A live end asks for a title, which a wake takes once the session has settled: a Deployment asleep wakes into the
  // active cadence and takes it then, rather than at its floor.
  if (kind === SESSION_END_KIND && channel !== IMPORT_CHANNEL) nudge('title_wake_failed');
  return result;
}
