import { maskedBytes, memberMask } from './capture-mask.js';
import { recordTranscriptUnavailable } from './capture-health.js';
import { assertMemberTranscriptDestination } from './transcript-routing.js';
/**
 * The transcript as the member ships it: bytes from the server-held offset, in
 * segments, for the session's own file and for the subagent transcripts found
 * beside it. The transcript file on disk is the durable copy: only the pointer
 * (identity, next offset, bytes already read) lives in session-state; no
 * transcript byte is ever spooled.
 *
 * For an agent whose hooks still write its turn rows, the transcript is also
 * read here at Stop for what hooks never delivered — queued and steering
 * prompts, plan-tag plans from assistant turns, and images as attachments.
 * An agent the Deployment parses has none of that derived
 * here: the parse is the one writer of its turns.
 */
import { heldDigestPrefix, type HeldSegment } from '@goondocks/myco-shared/member-protocol';
import { canonicalPromptId } from '@goondocks/myco-shared/prompt-identity';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { CHILD_TOKEN, delegatedTranscript } from '@goondocks/myco-shared/cursor-parser';
import path from 'node:path';
import { extractUserPromptRecordsWithDrops } from '../member/prompt-kind.js';
import { deriveTranscriptId } from '../member/transcript-id.js';
import { HOOK_CONFIG } from '../hooks/hook-config.generated.js';
import { readTranscriptMeta } from '../hooks/transcript-meta.js';
import { planTagEnvelopeRegex } from '../plans/tag-envelopes.js';
import { firstHeading, sha256Text } from './text.js';
import { SymbiontRegistry } from '../symbionts/registry.js';
import type { TranscriptTurn } from '../symbionts/adapter.js';
import { canStartRequest, clippedRequestBudget, type HookBudget } from './budget.js';
import { refusalPermanent, SEND_FLOOR_BYTES, TRANSCRIPT_HEAD_HASH_BYTES, TRANSCRIPT_SLICE_BYTES, type MemberCode } from './constants.js';
import {
  attachmentEvent, blobKeyOf, deriveId, planEvent, planKeyForTag, promptEvent, transcriptSegmentEvent, TEXT_MEDIA_TYPE,
  type EnvelopeContext, type OutboundEvent, type TranscriptRole,
} from './envelope.js';
import { clearRefusalRetry, deferAfterRefusal, readSessionState, updateSessionState, type SessionState, type TranscriptPointer } from './session-state.js';
import type { MemberSpool } from './spool.js';
import { pointerNew, TAIL_IDLE_MS } from './transcript-due.js';
import type { ServerClient } from './transport.js';

let registry: SymbiontRegistry | undefined;
const adapters = (): SymbiontRegistry => (registry ??= new SymbiontRegistry());

/** The code the Deployment answers a segment whose head digest disagrees with the one it holds. */
const REPLACED_CODE: MemberCode = 'transcript_replaced';

/** The parsed JSON object of every line that is one. */
export function parseTranscriptLines(content: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const v: unknown = JSON.parse(line);
      if (v && typeof v === 'object' && !Array.isArray(v)) out.push(v as Record<string, unknown>);
    } catch { /* partial or non-JSON line */ }
  }
  return out;
}

/** Whether `agent` replaces its transcript files whole at each step, rather than appending to them. */
export const rewritesTranscript = (agent: string | undefined): boolean => agent !== undefined && HOOK_CONFIG[agent]?.transcriptWrites === 'rewritten';

const digestOf = (file: Buffer, length: number): string | undefined =>
  length > 0 && length <= file.length ? crypto.createHash('sha256').update(file.subarray(0, length)).digest('hex') : undefined;

/** One version of a file, read whole through one descriptor: a rename between two reads would mix two versions. */
class TranscriptVersion {
  private prefix = { length: 0, hash: crypto.createHash('sha256') };
  private whole?: string;
  private constructor(readonly bytes: Buffer, private readonly stat: fs.Stats) {}

  static read(file: string): TranscriptVersion {
    const fd = fs.openSync(file, 'r');
    try { const stat = fs.fstatSync(fd); return new TranscriptVersion(fs.readFileSync(fd), stat); } finally { fs.closeSync(fd); }
  }

  get mtimeMs(): number { return this.stat.mtimeMs; }

  /** Whether `stat` is still of the file this version was read from, unwritten since. */
  isAt(stat: fs.Stats): boolean {
    return stat.ino === this.stat.ino && stat.size === this.stat.size && stat.mtimeMs === this.stat.mtimeMs && stat.ctimeMs === this.stat.ctimeMs;
  }

  digest(): string | undefined { return this.whole ??= digestOf(this.bytes, this.bytes.length); }

  /** The digest of the first `length` bytes. A longer prefix than the last one asked for hashes only what follows it. */
  prefixDigest(length: number): string | undefined {
    if (length <= 0 || length > this.bytes.length) return undefined;
    if (length < this.prefix.length) this.prefix = { length: 0, hash: crypto.createHash('sha256') };
    this.prefix.hash.update(this.bytes.subarray(this.prefix.length, length));
    this.prefix.length = length;
    return this.prefix.hash.copy().digest('hex');
  }

  /** Whether this version of a rewritten file still starts with the bytes already sent from it. */
  startsAsSent(pointer: TranscriptPointer): boolean {
    return pointer.heldDigest === undefined || this.prefixDigest(pointer.nextOffset) === pointer.heldDigest;
  }
}

/**
 * The transcript that took the place of `pointer`'s at its path. Every hook that sees it derives the same id. Of the
 * ends recorded it takes the one that saw `version`, the one it starts from: the others ended the transcript before it.
 */
const successorPointer = (pointer: TranscriptPointer, machineId: string, version?: TranscriptVersion): TranscriptPointer => ({
  path: pointer.path, inode: pointer.inode, nextOffset: 0, parsedSize: 0,
  settledVersions: version && pointer.settledVersions?.filter((ended) => ended === version.digest()),
  transcriptId: deriveTranscriptId({ machineId, transcriptPath: pointer.path, inode: 0, headHash: pointer.transcriptId }),
});

/**
 * The transcript pointer for a path.
 *
 * Identity is (machine, path, inode, head digest): a new inode (rotation) or
 * a new path starts over at offset 0 under a new id, and so does a file whose
 * first bytes no longer match the ones its pointer was minted over — truncated
 * and rewritten in place, it keeps its path and inode and is a different
 * transcript. A pointer minted before the file had enough bytes for a digest
 * keeps its id and gains the digest once the file is long enough, so an
 * ordinary append never re-mints a live transcript.
 *
 * A file its `agent` rewrites has a new inode at every step, so its identity is
 * (machine, path) for as long as it still starts with the bytes already sent.
 */
export function transcriptPointerFor(transcriptPath: string, machineId: string, previous?: TranscriptPointer, agent?: string, version?: TranscriptVersion): TranscriptPointer | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return null;
  }
  const inode = Number(stat.ino);
  if (rewritesTranscript(agent)) {
    if (previous?.path !== transcriptPath) {
      return { path: transcriptPath, transcriptId: deriveTranscriptId({ machineId, transcriptPath, inode: 0 }), inode, nextOffset: 0, parsedSize: 0 };
    }
    if (previous.heldDigest === undefined) return previous;
    try { return (version ?? TranscriptVersion.read(transcriptPath)).startsAsSent(previous) ? previous : successorPointer(previous, machineId); }
    catch { return null; }
  }
  const headHash = transcriptHeadHash(transcriptPath) ?? undefined;
  if (previous && previous.path === transcriptPath && previous.inode === inode && (previous.headHash === undefined || headHash === undefined || previous.headHash === headHash)) {
    return previous.headHash === undefined && headHash !== undefined ? { ...previous, headHash } : previous;
  }
  return { path: transcriptPath, transcriptId: deriveTranscriptId({ machineId, transcriptPath, inode, headHash }), inode, headHash, nextOffset: 0, parsedSize: 0 };
}

/** What a hook read of a rewritten file, for the pointer its session held just before. */
export interface RewrittenReading {
  previous?: TranscriptPointer;
  next: TranscriptPointer | null;
  /** The digest of the whole version read, for the hook that ends a turn, a subagent or a session to record. */
  digest?: string;
}

/** Read a rewritten file once and decide its pointer, outside the session's lock: the whole file is read to compare it. */
export function readRewritten(transcriptPath: string, machineId: string, previous: TranscriptPointer | undefined, agent: string, ends: boolean): RewrittenReading {
  let version: TranscriptVersion | undefined;
  if (ends) try { version = TranscriptVersion.read(transcriptPath); } catch { /* an absent file has no version to record */ }
  return { previous, next: transcriptPointerFor(transcriptPath, machineId, previous, agent, version), digest: version?.digest() };
}

const sameReach = (a: TranscriptPointer | null | undefined, b: TranscriptPointer | undefined): boolean =>
  a?.transcriptId === b?.transcriptId && a?.nextOffset === b?.nextOffset && a?.heldDigest === b?.heldDigest;

/**
 * The pointer a reading leaves in place of `stored`, or undefined when a delivery moved `stored` after the file was
 * read: that version may be older than the one delivered, so it says nothing of the bytes delivered since.
 */
export function pointerAfterReading(reading: RewrittenReading, stored: TranscriptPointer | undefined): TranscriptPointer | null | undefined {
  if (!sameReach(reading.previous, stored)) return stored !== undefined && sameReach(reading.next, stored) ? stored : undefined;
  return reading.next?.transcriptId === stored?.transcriptId ? stored ?? null : reading.next;
}

/** Whether `next` is a different transcript under the path `previous` named: a rotation, or a file replaced in place. */
export const pointerReplaced = (previous: TranscriptPointer | undefined, next: TranscriptPointer): boolean =>
  previous !== undefined && previous.path === next.path && previous.transcriptId !== next.transcriptId;

/** A fresh pointer for a file the Deployment reports as replaced under its current identity: minted over the bytes the file holds now, from offset 0. */
export function remintedPointer(pointer: TranscriptPointer, machineId: string): TranscriptPointer | null {
  const fresh = transcriptPointerFor(pointer.path, machineId);
  // The same bytes mint the same id: a file too short for a digest has no second identity to offer.
  return fresh !== null && fresh.transcriptId !== pointer.transcriptId ? fresh : null;
}

/**
 * The subagent transcripts written beside a session's own, as the agent's
 * manifest declares their layout: a glob relative to the transcript's
 * directory, `{sessionId}` substituted, `*` matching one path segment.
 */
export function siblingTranscripts(agent: string, sessionId: string, transcriptPath: string): string[] {
  const pattern = HOOK_CONFIG[agent]?.subagentTranscripts;
  if (pattern === undefined) return [];
  const segments = pattern.replaceAll(CHILD_TOKEN, '*').split('/').filter((s) => s.length > 0).map((s) => s.split('{sessionId}').join(sessionId));
  let candidates = [path.dirname(transcriptPath)];
  for (const segment of segments) {
    const next: string[] = [];
    for (const dir of candidates) {
      if (!segment.includes('*')) {
        next.push(path.join(dir, segment));
        continue;
      }
      const matcher = new RegExp(`^${segment.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
      let entries: string[];
      try { entries = fs.readdirSync(dir); } catch { continue; }
      for (const entry of entries) if (matcher.test(entry)) next.push(path.join(dir, entry));
    }
    candidates = next;
  }
  return candidates.filter((file) => {
    if (pattern.includes(CHILD_TOKEN) && delegatedTranscript(file, pattern)?.parentId !== sessionId) return false;
    try { return fs.statSync(file).isFile(); } catch { return false; }
  }).sort();
}

export interface DerivedCapture {
  events: OutboundEvent[];
  /** The last assistant text the parser saw, for a Stop that carried none. */
  lastAssistantText?: string;
  /**
   * The receipts for `events`: the prompt hashes, plan hashes, attachment keys
   * and parsed size that stop them being derived a second time. Returned
   * rather than written, so the caller can apply them with the append — a
   * receipt that outlives its event is an event nothing will ever derive
   * again.
   */
  record: (state: SessionState) => void;
}

/**
 * The complete lines of a transcript past what the member has already read,
 * with the byte the next read starts at: the one after the last newline, so a
 * record still being written is read whole next time rather than dropped as
 * an unparsable fragment. Nothing when no complete line has been added.
 */
export function unreadTranscriptLines(transcriptPath: string, pointer: TranscriptPointer | undefined, scope: { agent: string; sessionId: string }): { lines: Array<Record<string, unknown>>; size: number } | null {
  try {
    const size = fs.statSync(transcriptPath).size;
    const from = pointer && pointer.path === transcriptPath ? pointer.parsedSize : 0;
    if (from >= size) return null;
    const bytes = readSlice(transcriptPath, from, size - from);
    const lastNewline = bytes.lastIndexOf(0x0a);
    if (lastNewline < 0) return null;
    const lines = parseTranscriptLines(bytes.subarray(0, lastNewline + 1).toString('utf-8'));
    const ownsRecord = adapters().getAdapter(scope.agent)?.ownsTranscriptRecord;
    return { lines: ownsRecord === undefined ? lines : lines.filter(line => ownsRecord(line, scope.sessionId)), size: from + lastNewline + 1 };
  } catch {
    return null;
  }
}

/**
 * The events the transcript holds that hooks never delivered, for an agent
 * whose hooks write its turn rows: prompts not yet captured by canonical id,
 * plan-tag plans from assistant turns, and images. `state` is READ — the
 * receipts come back in `record` for the caller to apply with the append. A
 * transcript whose size is unchanged since the last parse yields nothing.
 */
export function deriveTranscriptCapture(ctx: EnvelopeContext, transcriptPath: string, state: SessionState): DerivedCapture {
  const noop = { events: [], record: () => {} };
  let content: string;
  let size: number;
  try {
    size = fs.statSync(transcriptPath).size;
    if (state.transcript && state.transcript.path === transcriptPath && state.transcript.parsedSize === size) return noop;
    content = fs.readFileSync(transcriptPath, 'utf-8');
  } catch {
    return noop;
  }
  const capturedPrompts = new Map<string, string>();
  const knownPrompts = new Set(Object.values(state.prompts));
  const capturedPlans: Array<[string, string]> = [];
  const capturedAttachments: string[] = [];
  let planTagCount = state.planTagCount;
  const { agent, sessionId } = ctx;
  const events: OutboundEvent[] = [];
  const lines = parseTranscriptLines(content);
  const meta = readTranscriptMeta(transcriptPath) ?? undefined;

  // Prompts the hook path did not capture — queued/steering commands, transcript-only prompts.
  const { records } = extractUserPromptRecordsWithDrops(agent, lines, transcriptPath, meta);
  records.forEach((record, position) => {
    const promptId = canonicalPromptId(deriveId, { scheme: 'member-transcript-v1', sessionId, dedupeKey: record.dedupeKey, position });
    if (knownPrompts.has(promptId)) return;
    knownPrompts.add(promptId);
    events.push(promptEvent(ctx, { promptId, text: record.text, origin: record.origin }));
    capturedPrompts.set(promptId, promptId);
  });

  // Plan-tag plans from assistant turns, and images from user turns.
  const adapter = adapters().getAdapter(agent);
  let turns: TranscriptTurn[] = [];
  if (adapter) {
    try { turns = adapter.parseTurns(content); } catch { turns = []; }
  }
  const planTags = HOOK_CONFIG[agent]?.planTags ?? [];
  let lastAssistantText: string | undefined;
  for (const turn of turns) {
    const sourcePrompt = turn.submissionKey === undefined ? undefined
      : canonicalPromptId(deriveId, { scheme: 'member-transcript-v1', sessionId, dedupeKey: turn.submissionKey, position: 0 });
    const promptId = sourcePrompt !== undefined && (knownPrompts.has(sourcePrompt) || capturedPrompts.has(sourcePrompt)) ? sourcePrompt : undefined;
    if (turn.aiResponse) {
      lastAssistantText = turn.aiResponse;
      for (const tag of planTags) {
        const regex = planTagEnvelopeRegex(tag);
        let match: RegExpExecArray | null;
        while ((match = regex.exec(turn.aiResponse)) !== null) {
          const planContent = match[1].trim();
          if (!planContent) continue;
          const hash = sha256Text(planContent);
          if (state.planHashes[hash]) continue;
          const planKey = planKeyForTag(sessionId, tag, planTagCount);
          planTagCount += 1;
          capturedPlans.push([hash, planKey]);
          events.push(planEvent(ctx, { planKey, content: planContent, title: firstHeading(planContent), status: 'active', originPath: `transcript:${tag}`, tags: [tag], promptId }));
        }
      }
    }
    for (const image of turn.images ?? []) {
      let bytes: Buffer;
      try { bytes = Buffer.from(image.data, 'base64'); } catch { continue; }
      if (bytes.byteLength === 0) continue;
      const source = ctx.stage(bytes, image.mediaType);
      if (state.attachmentKeys.includes(source.sha256) || capturedAttachments.includes(source.sha256)) continue;
      capturedAttachments.push(source.sha256);
      events.push(attachmentEvent(ctx, {
        blobSource: source,
        attachmentId: deriveId('attachment', sessionId, source.sha256),
        promptId,
        originPath: transcriptPath,
      }));
    }
  }

  const record = (next: SessionState): void => {
    for (const promptId of capturedPrompts.values()) next.prompts[promptId] = promptId;
    for (const [hash, planKey] of capturedPlans) next.planHashes[hash] = planKey;
    for (const key of capturedAttachments) if (!next.attachmentKeys.includes(key)) next.attachmentKeys.push(key);
    next.planTagCount = Math.max(next.planTagCount, planTagCount);
    if (next.transcript && next.transcript.path === transcriptPath) next.transcript.parsedSize = size;
  };
  return { events, lastAssistantText, record };
}

/**
 * The digest of a transcript's first bytes, or null when it has too few.
 *
 * What the Deployment's integrity gate compares a later segment against: a file
 * truncated and rewritten in place keeps its path and its inode, so it keeps
 * its identity, and only the content of its head says it is a different file.
 *
 * Null below the prefix length rather than a digest of what is there: a digest
 * over a partial head would change as the file grew, and every ordinary append
 * would read as a replacement.
 */
export function transcriptHeadHash(filePath: string): string | null {
  let stat: fs.Stats;
  try { stat = fs.statSync(filePath); } catch { return null; }
  if (stat.size < TRANSCRIPT_HEAD_HASH_BYTES) return null;
  try {
    const head = readSlice(filePath, 0, TRANSCRIPT_HEAD_HASH_BYTES);
    if (head.byteLength < TRANSCRIPT_HEAD_HASH_BYTES) return null;
    return crypto.createHash('sha256').update(head).digest('hex');
  } catch {
    return null;
  }
}

export interface ShipResult {
  shipped: number;
  lossPending?: boolean;
  /**
   * `rejected`: refused for good, and recorded on the pointer. `refused`: refused for now; the same bytes are sent
   * again later. `ordered`: nothing sent, the session's start is still waiting in its journal, and a transcript never
   * reaches the Deployment ahead of the session it belongs to. `held`: the bytes left are a last line still being
   * written, or the last line of a file its agent rewrites; they ship once it ends. `oversize`: one record too large to
   * arrive within a request; it is sent again later. `another-member`: the session names a member who is not signed in.
   */
  endedBy: 'retired' | 'done' | 'budget' | 'retry' | 'slow' | 'deferred' | 'parked' | 'refused' | 'rejected' | 'unauthorized' | 'route_missing' | 'protocol' | 'absent' | 'ordered' | 'held' | 'oversize' | 'another-member';
}

const readSlice = (file: string, offset: number, length: number): Buffer => {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const read = fs.readSync(fd, buf, 0, length, offset);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
};

const LF = 0x0a;

/** A complete last JSON record needs no delimiter. A partial record waits for the harness to finish writing. */
function completeTail(bytes: Buffer): boolean {
  const text = bytes.toString('utf8');
  if (!/^\s*[\[{"]/.test(text)) return true;
  try { JSON.parse(text); return true; }
  catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/** Ends kept per transcript: more than the hooks of one session that can overtake each other. */
export const SETTLED_VERSIONS_KEPT = 4;

/** How much of a rewritten file is final: all of the version its turn, subagent or session ended on, else all but its last line. */
const settledLength = (pointer: TranscriptPointer, version: TranscriptVersion, idle: boolean): number => {
  const { bytes } = version;
  if (idle || (pointer.settledVersions?.length && pointer.settledVersions.includes(version.digest()!))) return bytes.length;
  return bytes.length < 2 ? 0 : bytes.lastIndexOf(LF, bytes.length - 2) + 1;
};

/**
 * How far the segments the Deployment holds, in order from the pointer's offset, are the bytes this version would send:
 * the end of the last one, or of the last one compared before `spent`. Undefined where one is not, or none follows on.
 */
function provenLength(pointer: TranscriptPointer, version: TranscriptVersion, held: readonly HeldSegment[], outgoing: (bytes: Uint8Array) => Uint8Array, spent: () => boolean): number | undefined {
  let at = pointer.nextOffset;
  for (const { baseOffset, length, digestPrefix } of held) {
    if (at > pointer.nextOffset && spent()) break;
    if (baseOffset !== at || at + length > version.bytes.length || heldDigestPrefix(blobKeyOf(outgoing(version.bytes.subarray(at, at + length)))) !== digestPrefix) return undefined;
    at += length;
  }
  return at > pointer.nextOffset ? at : undefined;
}

const lineCount = (bytes: Buffer): number => {
  let lines = bytes.at(-1) === LF ? 0 : 1;
  for (let at = bytes.indexOf(LF); at !== -1; at = bytes.indexOf(LF, at + 1)) lines += 1;
  return lines;
};

/** A slice ends at a record's end, and holds one whole record where the first is longer than `most`. Only a line longer than any slice can cross a slice boundary. */
function transcriptSlice(read: (offset: number, length: number) => Buffer, offset: number, size: number, releaseTail: boolean, most: number): Buffer {
  let bytes = read(offset, Math.min(most, size - offset));
  if (most < TRANSCRIPT_SLICE_BYTES && bytes.length === most) {
    const whole = bytes.lastIndexOf(LF) + 1;
    if (whole > 0) return bytes.subarray(0, whole);
    bytes = read(offset, Math.min(TRANSCRIPT_SLICE_BYTES, size - offset));
    const first = bytes.indexOf(LF) + 1;
    if (first > 0) return bytes.subarray(0, first);
  }
  if (bytes.at(-1) === LF) return bytes;
  const end = bytes.lastIndexOf(LF) + 1;
  if (offset + bytes.length === size && (releaseTail || completeTail(bytes.subarray(end)))) return bytes;
  if (end === 0 && bytes.length === TRANSCRIPT_SLICE_BYTES && offset + bytes.length < size) return bytes;
  return bytes.subarray(0, end);
}

/** Which of a session's transcripts a pass ships: the session's own, or the subagent transcript at a path. */
export type TranscriptSlot = { role: 'primary' } | { role: 'continuation'; path: string } | { role: 'subagent'; path: string };
export const PRIMARY_SLOT: TranscriptSlot = { role: 'primary' };

const slotPointer = (state: SessionState, slot: TranscriptSlot): TranscriptPointer | undefined =>
  slot.role === 'primary' ? state.transcript : slot.role === 'continuation' ? state.continuations?.[slot.path] : state.siblings[slot.path];

const setSlotPointer = (state: SessionState, slot: TranscriptSlot, pointer: TranscriptPointer): void => {
  if (slot.role === 'primary') state.transcript = pointer;
  else if (slot.role === 'continuation') (state.continuations ??= {})[slot.path] = pointer;
  else state.siblings[slot.path] = pointer;
};

/**
 * Ship one of the session's transcripts from its pointer: blob then event per
 * slice (≤ `TRANSCRIPT_SLICE_BYTES`), the server's held size as the next
 * offset, a `reslice` answer re-slicing from the held size, a
 * `transcript_replaced` answer re-minting the pointer over the file's current
 * bytes and starting it over. Stops at the budget, at `until`, or at the first
 * non-ack that is none of those.
 */
export async function shipTranscriptSegments(
  ctx: EnvelopeContext, spool: MemberSpool, client: ServerClient, budget: HookBudget,
  opts: {
    now?: () => number; until?: number; headHash?: string; slot?: TranscriptSlot; machineId?: string;
  } = {},
): Promise<ShipResult> {
  if (!spool.maySend(client, ctx.sessionId)) return { shipped: 0, endedBy: 'another-member' };
  const now = opts.now ?? Date.now;
  const slot = opts.slot ?? PRIMARY_SLOT;
  const rewritten = rewritesTranscript(ctx.agent);
  const { sessionId } = ctx;
  const state = readSessionState(spool.dir, sessionId);
  let pointer = slotPointer(state, slot);
  if (!pointer) return { shipped: 0, endedBy: 'absent' };
  assertMemberTranscriptDestination(pointer.path, spool.routing!, spool.mycoHome);
  if (pointer.refused !== undefined) return { shipped: 0, endedBy: 'rejected' };
  /**
   * Move THIS transcript's offset, computed under the lock against what is
   * stored — never against the snapshot read above. Two rules:
   *
   *   - the stored pointer wins whenever it names another transcript. A
   *     rotation, or a newer pointer another hook commits, describes a
   *     different file; writing this path's offset onto it claims the new
   *     transcript holds bytes that belong to its predecessor.
   *     `transcriptPointerFor` re-detects the new inode and re-ships it from
   *     0 under its own id, which is the correct outcome.
   *   - only `nextOffset` is this path's to write. It takes the value the
   *     server's answer reported and is NOT clamped monotonic: `offset_gap`
   *     moves it BACK to the size the server holds, and that is how a member
   *     that ran ahead recovers.
   *
   * Everything else — the identity fields and `parsedSize`, which the
   * committer owns — is kept as stored, so a stale snapshot cannot regress a
   * value another hook committed while this pass was in flight.
   */
  const persist = (next: TranscriptPointer): boolean => {
    let applied = false;
    updateSessionState(spool, sessionId, (s) => {
      const stored = slotPointer(s, slot);
      // Called on the Deployment's answer for a segment (acknowledged, or resliced to what it holds): a delivery.
      s.lastDeliveryAt = now();
      if (stored?.transcriptId !== next.transcriptId) return;
      setSlotPointer(s, slot, { ...stored, nextOffset: next.nextOffset, ...(rewritten && { heldDigest: next.heldDigest, datedTo: next.datedTo }) });
      applied = true;
    }, now());
    if (applied) pointer = next;
    return applied;
  };
  /** Replace the pointer outright: the file under this identity is not the one the Deployment holds. Only while the stored pointer is still the one that was refused. */
  const replace = (replaced: TranscriptPointer, next: TranscriptPointer): boolean => {
    let applied = false;
    updateSessionState(spool, sessionId, (s) => {
      if (slotPointer(s, slot)?.transcriptId !== replaced.transcriptId) return;
      setSlotPointer(s, slot, next);
      applied = true;
    }, now());
    if (applied) pointer = next;
    return applied;
  };
  /** The version of a rewritten file the pass sends from, kept until the path names another: each answer is checked against the version it was sent from. */
  let version: TranscriptVersion | undefined;
  /**
   * The last segment of a rewritten file held by a Deployment that does not name its segments, sent again as this
   * version holds it. It takes a segment it already holds as a duplicate and refuses any other there: a duplicate
   * carries on from its end, anything else starts a transcript of its own. It is sent from the version that met the
   * overlap, whose first line the Deployment had just compared.
   */
  let proof: { from: number; to: number } | undefined;
  const reached = (nextOffset: number, datedTo?: number): TranscriptPointer =>
    ({ ...pointer!, nextOffset, heldDigest: version?.prefixDigest(nextOffset), datedTo: Math.max(pointer!.datedTo ?? 0, datedTo ?? 0) });
  /** Start the file that took the place of the one sent; false when another hook already moved the pointer. */
  const succeed = (): boolean => {
    proof = undefined;
    lastReslice = -1;
    return opts.machineId !== undefined && replace(pointer!, successorPointer(pointer!, opts.machineId, version));
  };
  const spent = (): boolean => (opts.until !== undefined && now() >= opts.until) || !canStartRequest(budget, now());
  let shipped = 0;
  let lastReslice = -1;
  let reminted = false;
  for (;;) {
    let stat: fs.Stats;
    try { stat = fs.statSync(pointer.path); } catch (error) {
      const recorded = recordTranscriptUnavailable(spool, { sessionId, transcriptId: pointer.transcriptId, at: now(), error });
      return { shipped, endedBy: 'absent', lossPending: !recorded };
    }
    const { size, mtimeMs } = stat;
    if (pointer.nextOffset >= size) return { shipped, endedBy: 'done' };
    if (spent()) return { shipped, endedBy: 'budget' };

    const offset = proof?.from ?? pointer.nextOffset;
    const releaseTail = state.endedAt !== undefined || now() - mtimeMs >= TAIL_IDLE_MS;
    let slice: Buffer;
    try {
      if (rewritten) {
        if (proof === undefined && version?.isAt(stat) !== true) {
          version = undefined;
          version = TranscriptVersion.read(pointer.path);
        }
        if (!version!.startsAsSent(pointer)) {
          if (!succeed()) return { shipped, endedBy: 'done' };
          continue;
        }
        // The session's end says nothing of a line written since, or of a subagent still running: only this version's own end does.
        const { bytes: file } = version!;
        if (proof !== undefined && proof.to > file.length) {
          if (!succeed()) return { shipped, endedBy: 'done' };
          continue;
        }
        const end = proof !== undefined ? proof.to : settledLength(pointer, version!, now() - version!.mtimeMs >= TAIL_IDLE_MS);
        if (end <= offset) return { shipped, endedBy: 'held' };
        slice = proof !== undefined ? file.subarray(offset, end) : transcriptSlice((at, length) => file.subarray(at, at + length), offset, end, true, spool.sendLimit());
      } else slice = transcriptSlice((at, length) => readSlice(pointer!.path, at, length), offset, size, releaseTail, spool.sendLimit());
    }
    catch (error) {
      recordTranscriptUnavailable(spool, { sessionId, transcriptId: pointer.transcriptId, at: now(), error });
      throw error;
    }
    if (slice.byteLength === 0) return { shipped, endedBy: 'held' };
    const bytes = maskedBytes(slice, TEXT_MEDIA_TYPE, memberMask(spool.mycoHome), 'transcript');
    const source = { path: pointer.path, sha256: blobKeyOf(bytes), mediaType: TEXT_MEDIA_TYPE, size: bytes.byteLength };

    // The last line of a rewritten file ships after its turn's end. The Deployment dates a segment's lines one millisecond
    // apart from the segment's own date, so the file's lines are dated to end when it was written, each after the one before.
    const at = version && Math.max((pointer.datedTo ?? 0) + 1, Math.min(now(), Math.trunc(version.mtimeMs)) - lineCount(version.bytes.subarray(offset)));
    const segmentCtx = at === undefined ? ctx : { ...ctx, now: () => at };
    const event = transcriptSegmentEvent(segmentCtx, {
      transcriptId: pointer.transcriptId, baseOffset: offset, blobSource: source, originPath: pointer.path,
      headHash: version ? digestOf(version.bytes, version.bytes.indexOf(LF) + 1) : opts.headHash ?? pointer.headHash, role: slot.role === 'subagent' ? 'subagent' : 'primary',
    });
    // Every refusal is logged. One that is permanent for these bytes is also
    // recorded on the pointer, so no later pass uploads this transcript again;
    // a transient one leaves the pointer where it was, and the bytes are sent again.
    const refused = pointer.transcriptId;
    const logRefusal = (code: MemberCode, reason: string, permanent: boolean, serverCode?: string): ShipResult['endedBy'] => {
      spool.appendRefused({ eventId: event.envelope.eventId, sessionId, kind: event.envelope.kind, code, serverCode, reason, at: now() });
      if (!permanent) return 'refused';
      updateSessionState(spool, sessionId, (s) => {
        const stored = slotPointer(s, slot);
        if (stored?.transcriptId === refused) setSlotPointer(s, slot, { ...stored, refused: code });
      }, now());
      return 'rejected';
    };

    if (spool.retired(client)) return { shipped, endedBy: 'retired' };
    const share = clippedRequestBudget(budget, now());
    const sentAt = performance.now();
    const blob = await client.postBlob(bytes, source.sha256, source.mediaType, share, { spool, ids: [sessionId] }, 'transcript');
    if (blob.class !== 'acked') {
      // One policy for what an outcome does: the spool's `endPass` owns the
      // latch and the diagnostics, here as much as on the event path — and,
      // as `endPass` documents, the caller logs its own refusal.
      if (blob.class === 'refused') {
        if (spool.retireIfMissing(client, blob, now(), event.envelope)) return { shipped, endedBy: 'retired' };
        spool.endPass(blob, now(), client.login);
        return { shipped, endedBy: logRefusal(blob.code, blob.reason, refusalPermanent(blob), blob.serverCode) };
      }
      // Too much for the connection, which says nothing of the Deployment: the next send is smaller. A segment sent again as
      // proof keeps its range, and one record is not cut.
      if ((blob.class === 'slow' || (blob.class === 'retry' && blob.timedOut)) && proof === undefined && bytes.byteLength > SEND_FLOOR_BYTES) {
        const smaller = spool.shrinkSend(bytes.byteLength);
        if (slice.indexOf(LF) === -1 || slice.indexOf(LF) === slice.byteLength - 1) return { shipped, endedBy: 'oversize' };
        if (smaller) continue;
      }
      if (blob.class !== 'reslice') spool.endPass(blob, now(), client.login);
      return { shipped, endedBy: blob.class === 'reslice' ? 'refused' : blob.class };
    }
    spool.growSend(bytes.byteLength, performance.now() - sentAt, share.requestTimeoutMs);
    if (blob.blobKey) event.envelope.payload.blob = blob.blobKey;
    if (spool.retired(client)) return { shipped, endedBy: 'retired' };
    const outcome = await client.postEvent(event.envelope, clippedRequestBudget(budget, now()), spool);
    switch (outcome.class) {
      case 'acked': {
        spool.clearLatch();
        shipped += 1;
        proof = undefined;
        const end = offset + bytes.byteLength;
        // A pointer that no longer names this transcript ends the pass: the
        // session moved on, and whoever moved it ships what it names now.
        if (!persist(version ? reached(end, at! + lineCount(slice)) : reached(outcome.transcript?.size ?? end))) return { shipped, endedBy: 'done' };
        continue;
      }
      case 'reslice': {
        const { heldSize, lastOffset, held } = outcome;
        if (version !== undefined && heldSize > pointer.nextOffset) {
          // Past what was confirmed. A size alone says nothing of the bytes behind it: after a lost answer, or with the
          // session's state lost, the Deployment may hold a version since replaced.
          if (held !== undefined) {
            const mask = memberMask(spool.mycoHome);
            const sent = client.outgoing(TEXT_MEDIA_TYPE, 'transcript');
            // A Deployment that holds more than this version has was sent another one, whatever part of it matches.
            const proven = heldSize > version.bytes.length ? undefined : provenLength(pointer, version, held, (part) => sent(maskedBytes(part, TEXT_MEDIA_TYPE, mask, 'transcript')), spent);
            if (!(proven === undefined ? succeed() : persist(reached(proven)))) return { shipped, endedBy: 'done' };
          // The segment just refused is no proof of the same segment.
          } else if (proof !== undefined || lastOffset === undefined || (lastOffset === offset && heldSize === offset + bytes.byteLength)) {
            if (!succeed()) return { shipped, endedBy: 'done' };
          } else proof = { from: lastOffset, to: heldSize };
          continue;
        }
        if (heldSize === lastReslice) return { shipped, endedBy: 'refused' };
        lastReslice = heldSize;
        if (!persist(reached(heldSize))) return { shipped, endedBy: 'done' };
        continue;
      }
      case 'refused': {
        if (spool.retireIfMissing(client, outcome, now(), event.envelope)) return { shipped, endedBy: 'retired' };
        // The file under this identity is not the one the Deployment holds.
        // Its bytes are a transcript of their own and ship under a fresh id,
        // once: a second disagreement under the fresh id is a refusal. A rewritten
        // file walks its successors until one the Deployment does not hold: it may
        // hold several when the session's state was lost.
        const fresh = outcome.code === REPLACED_CODE && (rewritten || !reminted) && opts.machineId !== undefined
          ? rewritten ? successorPointer(pointer, opts.machineId, version) : remintedPointer(pointer, opts.machineId) : null;
        if (fresh !== null && replace(pointer, fresh)) {
          reminted = true;
          process.stderr.write(`[myco] member: transcript ${pointer.path} was replaced under its identity; shipping it again as ${fresh.transcriptId}\n`);
          continue;
        }
        // A second disagreement under a fresh identity is final; so is any code final for these bytes.
        const permanent = refusalPermanent(outcome) || (outcome.code === REPLACED_CODE && reminted && !rewritten);
        spool.endPass(outcome, now(), client.login);
        return { shipped, endedBy: logRefusal(outcome.code, outcome.reason, permanent, outcome.serverCode) };
      }
      case 'deferred':
      case 'parked':
      case 'protocol':
      case 'retry':
      case 'route_missing':
      case 'slow':
      case 'unauthorized':
        spool.endPass(outcome, now(), client.login);
        return { shipped, endedBy: outcome.class };
    }
  }
}

/**
 * Ship every transcript the session holds a pointer for: its own, then each
 * subagent transcript beside it, inside one budget. A refusal belongs to the
 * transcript it names, so the walk carries on past it: one refused for good is
 * passed over from then on, one refused for now is sent again later. Any other
 * reason a pass ends for — the budget, the Deployment unreachable, the
 * credential refused — ends the whole walk: it will stop the next one too.
 *
 * The session's transcript backlog mark follows the outcome: cleared once
 * every transcript is acknowledged to its end, refused for good, or gone from
 * disk with no pending loss accounting; set otherwise, so a pass that could not finish leaves the session for
 * the backlog to reach from another hook. A transient refusal also sets when a
 * backlog walk may try again (`deferAfterRefusal`).
 *
 * A walk that reached every transcript starts the session's send clock, and marks the end it read as sent unless
 * something of it is still to leave. `only: 'new'` sends the subagent transcripts the Deployment holds nothing of and
 * leaves the clock, the end and the mark as they are: the rest of the session is still waiting on them.
 */
export async function shipSessionTranscripts(
  ctx: EnvelopeContext, spool: MemberSpool, client: ServerClient, budget: HookBudget,
  opts: { now?: () => number; until?: number; machineId: string; only?: 'new' },
): Promise<ShipResult> {
  if (!spool.maySend(client, ctx.sessionId)) return { shipped: 0, endedBy: 'another-member' };
  const now = opts.now ?? Date.now;
  // The one order the transcript lane keeps with the event lane: the session's start first.
  if (spool.sessionStartPending(ctx.sessionId)) {
    spool.markTranscriptBacklog(ctx.sessionId);
    return { shipped: 0, endedBy: 'ordered' };
  }
  let shipped = 0;
  let lossPending = false;
  let refusedForNow = false;
  let held = false;
  const state = readSessionState(spool.dir, ctx.sessionId);
  const slots: TranscriptSlot[] = [...Object.keys(state.continuations ?? {}).sort().map((p): TranscriptSlot => ({ role: 'continuation', path: p })), PRIMARY_SLOT, ...Object.keys(state.siblings).sort().map((p): TranscriptSlot => ({ role: 'subagent', path: p }))];
  for (const slot of slots) {
    if (opts.only === 'new' && !(slot.role === 'subagent' && pointerNew(slotPointer(state, slot)))) continue;
    const result = await shipTranscriptSegments(ctx, spool, client, budget, { ...opts, slot });
    shipped += result.shipped;
    lossPending ||= result.lossPending === true;
    if (result.endedBy === 'refused' || result.endedBy === 'oversize') { refusedForNow = true; continue; }
    if (result.endedBy === 'held') { held = true; continue; }
    if (result.endedBy !== 'done' && result.endedBy !== 'absent' && result.endedBy !== 'rejected') {
      spool.markTranscriptBacklog(ctx.sessionId);
      return { shipped, endedBy: result.endedBy };
    }
  }
  if (opts.only !== 'new') {
    // The last line of a rewritten file is held for as long as its turn runs: it belongs to what followed the end.
    const endSent = !refusedForNow && (!held || rewritesTranscript(ctx.agent)) ? state.transcriptEnd : undefined;
    if (shipped > 0 || (endSent !== undefined && endSent.sent !== true)) {
      updateSessionState(spool, ctx.sessionId, (s) => {
        if (shipped > 0) s.transcriptsSentAt = now();
        if (endSent !== undefined && s.transcriptEnd?.id === endSent.id) s.transcriptEnd.sent = true;
      }, now());
    }
  }
  if (held && !refusedForNow) {
    // The last line waits for its end: the session stays in the backlog for the pass after it.
    spool.markTranscriptBacklog(ctx.sessionId);
    return { shipped, endedBy: 'held' };
  }
  if (refusedForNow) {
    spool.markTranscriptBacklog(ctx.sessionId);
    deferAfterRefusal(spool, ctx.sessionId, 'transcriptRetry', now());
    return { shipped, endedBy: 'refused' };
  }
  if (opts.only === 'new') return { shipped, endedBy: 'done' };
  if (lossPending) spool.markTranscriptBacklog(ctx.sessionId);
  else spool.clearTranscriptBacklog(ctx.sessionId);
  if (state.transcriptRetry !== undefined) clearRefusalRetry(spool, ctx.sessionId, 'transcriptRetry', now());
  return { shipped, endedBy: 'done' };
}
