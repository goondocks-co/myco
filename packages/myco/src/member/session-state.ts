import { maskedValue, memberMask } from './capture-mask.js';
import type { PromptRecall } from './prompt-context.js';
import { isMemberOwnedTranscriptPath } from './transcript-routing.js';
/**
 * Per-session member state under the spool dir: the spool high-water, the
 * current prompt, the prompts already captured, the transcript pointer, and
 * the derived-id bookkeeping the Stop/SessionEnd transcript work needs. Read
 * and modified under the session's buffer lock — hooks run concurrently.
 */
import { PROMPT_ASK_MAX_CHARS, removeSessionContext, type ContextAsk, type ContextAskRequest } from './context-cache.js';
import fs from 'node:fs';
import path from 'node:path';
import { withFileLockSync } from '../utils/lifecycle-lock.js';
import { conversationStat } from '../utils/conversation-file.js';
import { REFUSAL_RETRY_INITIAL_MS, REFUSAL_RETRY_MAX_MS } from './constants.js';
import { ensurePrivateFile, readPrivateJson, renameKept, reportSkippedPrivateFile, writePrivateFileAtomic } from './store.js';
import { CaptureLossLedger, type CaptureLoss } from './capture-loss.js';
import { recordedOwners, type Owner } from './session-owner.js';

export const SESSION_STATE_VERSION = 1;
/** Captured-prompt and attachment bookkeeping is kept to this many entries, oldest dropped first. */
const MAX_TRACKED = 500;
/** Suffix a state that could not be read is kept under once another is written in its place. */
const UNREADABLE_SUFFIX = '.unreadable';

export interface TranscriptPointer {
  path: string;
  transcriptId: string;
  inode: number;
  /** The digest of the file's first bytes, once it has enough of them; sent on every segment as the Deployment's integrity gate. */
  headHash?: string;
  /** The next byte offset to ship; the server's held size after an ack. */
  nextOffset: number;
  /** For a transcript its agent rewrites: the digest of the file's first `nextOffset` bytes, which a later version must still start with. */
  heldDigest?: string;
  /** For a transcript its agent rewrites: digests of the whole file as the latest ends of its turns, subagent or session each saw it. In such a version the last line is final, in whatever order the hooks record. */
  settledVersions?: string[];
  /** For a transcript its agent rewrites: the instant of the last line sent. The next segment is dated after it. */
  datedTo?: number;
  /** Bytes of the transcript the member has already read for its own derivations: plan-file writes, and for an agent whose hooks write its turn rows, prompts, plans and images. */
  parsedSize: number;
  /** The code the Deployment refused this transcript with for good, when it has; nothing ships under this identity again. */
  refused?: string;
  /** The first failed local read counted as degraded capture. */
  unavailableAt?: number;
}

/**
 * When a backlog walk may send a session's records again after a transient
 * refusal, and the wait that set it. A pass that moves past the held records
 * clears it, so a wait always belongs to the records it held.
 */
export interface RefusalRetry {
  at: number;
  backoffMs: number;
  /** Local bytes retry per record; later capture can still be delivered. */
  localPayload?: true;
  /**
   * The run of consecutive holds whose refusal named no cause: when the first
   * of them arrived, and the wait the run alone has grown to. A hold for any
   * other cause ends the run.
   */
  unclassified?: { since: number; backoffMs: number };
}

/** The wait after `previous`: `REFUSAL_RETRY_INITIAL_MS` for the first, then double the last, to `REFUSAL_RETRY_MAX_MS`. */
const nextBackoff = (previous: { backoffMs: number } | undefined): number =>
  previous === undefined ? REFUSAL_RETRY_INITIAL_MS : Math.min(previous.backoffMs * 2, REFUSAL_RETRY_MAX_MS);

/** The state fields that hold a wait after a transient refusal: one for the session's spooled events, one for its transcripts. */
export type RetryField = 'eventRetry' | 'transcriptRetry';

export interface SessionState {
  version: typeof SESSION_STATE_VERSION;
  /** Spool records (from the start of the current file) acknowledged: acked or refused. */
  highWater: number;
  /**
   * Set once the event lane is past one of the session's `session.start` records, delivered or dropped for good. A
   * transcript waits for the session's start only until then: a start a later resume, compaction or clear writes is
   * the same session again, and the Deployment already holds it. Kept when the journal is deleted.
   */
  startSettled?: true;
  /** The conversation has recorded its one session start. */
  sessionStartRecorded?: true;
  /** When the session's agent was last handed a delivery notice (`sessionNotice`). */
  deliveryNoticeAt?: number;
  /** The current prompt, minted by UserPromptSubmit. */
  promptId?: string;
  /** Capture receipt → canonical prompt id for every prompt this session has captured. */
  prompts: Record<string, string>;
  transcript?: TranscriptPointer;
  /** Prior transcript files of the same primary session, keyed by path: a managed one, or any that still held unsent bytes. */
  continuations?: Record<string, TranscriptPointer>;
  /** The subagent transcripts found beside the session's own, keyed by path; each ships under its own pointer with role `subagent`. */
  siblings: Record<string, TranscriptPointer>;
  /** sha256(content) → planKey for every plan this session has emitted. */
  planHashes: Record<string, string>;
  planTagCount: number;
  /** Submission/tag occurrence key → the captured plan identity. */
  pastedPlans: Record<string, string>;
  /** Normalized path → the key, captured content hash and any outstanding read for each tracked plan; Stop re-reads them. */
  planPaths: Record<string, {
    planKey: string;
    hash: string;
    /** A file read still owed, even when no version of the plan has shipped. */
    pendingRead?: 'absent' | 'unreadable' | 'not-file';
    pendingSince?: number;
    pendingChecks?: number;
    /** The producing prompt, retained until a first successful read. */
    promptId?: string;
  }>;
  /** Blob keys of attachments already emitted. */
  attachmentKeys: string[];
  /**
   * The recall kinds this session has already been served — `cortex` for its
   * start, `cortex@<subagentId>` for a subagent's. A hook that finds its kind
   * here asks the Deployment for nothing, so a symbiont running session-start
   * on every invocation spends the budget once.
   */
  delivered: string[];
  /** Compactions this session has been through, advanced by the hook that observes one before it asks for the block served after it. */
  compactionOrdinal: number;
  /** The manifest name of the symbiont whose hooks captured this session; a transcript shipped from another session's hook is labelled with it. */
  agent?: string;
  /** Set when no one symbiont's declared transcript layout names this session's transcript, so a hook's backlog walk passes it over rather than search again. */
  agentUnknown?: true;
  /** When a backlog walk may send this session's transcripts again after a transient refusal, and the wait that set it. */
  transcriptRetry?: RefusalRetry;
  /** When a backlog walk may send this session's spooled events again after a transient refusal held them, and the wait that set it. */
  eventRetry?: RefusalRetry;
  /**
   * When the session's transcripts were last sent, all of them together: while a turn runs, the next bytes leave
   * `TRANSCRIPT_SEND_INTERVAL_MS` later (`member/transcript-due.ts`).
   */
  transcriptsSentAt?: number;
  /**
   * The latest end of a turn or of the session. Until `sent`, everything written to its transcripts leaves on the next
   * pass. A pass marks only the end it read before it sent, so an end that lands meanwhile keeps its own send.
   */
  transcriptEnd?: { id: string; at: number; sent?: true };
  /**
   * The member who captured this session, written with its first capture and never changed by what comes after. Only
   * their login sends it (`MemberSpool.maySend`). Absent where the capturing login did not say its member, null where
   * whose it is cannot be told.
   */
  memberId?: Owner;
  /** When this session first appended to the spool; the clock retention measures from until an acknowledgement arrives. */
  startedAt?: number;
  /**
   * When the server last acknowledged one of this session's spooled events: retention's clock for quarantining a
   * journal nothing is taking. Transcript segments and blobs do not move it (`lastDeliveryAt` does).
   */
  lastAckAt?: number;
  /** When an event was last acknowledged or given an explicit terminal loss/refusal disposition. */
  lastAccountedAt?: number;
  /**
   * When the Deployment last took a record of this session's: an event acknowledged, or a transcript segment
   * acknowledged or resliced. A blob alone is not a delivery: the record it belongs to may yet be refused. What a
   * report shows as the session's last delivery.
   */
  lastDeliveryAt?: number;
  /**
   * What the session's hooks asked the member helper to fetch from the Deployment (`member/context-cache.ts`): kept
   * here, written with the hook's own records, until the helper has asked.
   */
  contextAsks?: ContextAsk[];
  /** Prompt-bound requests and rendered receipts awaiting delivery acknowledgment. */
  promptRecall?: PromptRecall;
  /** A transcript the member helper is to read prompts from (`member/transcript-prompts.ts`), and when it was asked. */
  promptBackfill?: { transcriptPath: string; at: number };
  /** When a hook last appended for this session: how a pass tells a live session from one its harness left. */
  hookAt?: number;
  /** When the session's end hook ran: nothing more is written to its transcript. */
  endedAt?: number;
  /** The id of the ask whose served context a prompt of this session last rendered: each answer is rendered once. */
  renderedAsk?: string;
  /**
   * For an agent whose harness key names a turn: the turn the last prompt hook ran in, and the id its opener claimed,
   * held until a later prompt of the same turn steers it.
   */
  turn?: { id: string; promptId?: string };
  updatedAt: number;
  /** Loss dispositions queued by the current receipt mutation, flushed before that receipt is committed. */
  pendingLosses?: CaptureLoss[];
}

/**
 * One session's turn claim from two of its states: the target's turn stands, the other's is taken where the target
 * holds none, and a turn either state saw steered stays steered, so a merge never gives a turn back its opener.
 */
export function mergedTurn(target: SessionState['turn'], other: SessionState['turn']): SessionState['turn'] {
  if (target === undefined) return other === undefined ? undefined : { ...other };
  return other?.id === target.id && other.promptId === undefined ? { id: target.id } : target;
}

/** Every transcript pointer a session holds: its own, then the subagent transcripts beside it. */
export const pointersOf = (state: SessionState): TranscriptPointer[] =>
  [...(state.transcript ? [state.transcript] : []), ...Object.values(state.continuations ?? {}), ...Object.values(state.siblings)];

/** Whether a transcript holds bytes on disk past what the Deployment acknowledged, and may still be sent them. */
export function pointerBehind(pointer: TranscriptPointer): boolean {
  if (pointer.refused !== undefined) return false;
  try {
    return conversationStat(pointer.path).size > pointer.nextOffset;
  } catch {
    return false;
  }
}

export function emptySessionState(now: number = Date.now()): SessionState {
  return { version: SESSION_STATE_VERSION, highWater: 0, prompts: {}, siblings: {}, planHashes: {}, planTagCount: 0, pastedPlans: {}, planPaths: {}, attachmentKeys: [], delivered: [], compactionOrdinal: 0, updatedAt: now };
}

export function sessionStatePath(spoolDir: string, sessionId: string): string {
  return path.join(spoolDir, `${sessionId}.state.json`);
}

/** The buffer lock companion `EventBuffer` serializes appends on; session-state shares it. */
export function bufferLockPath(spoolDir: string, sessionId: string): string {
  return path.join(spoolDir, `.${sessionId}.lock`);
}

/** Durable acknowledgement evidence for events copied from a legacy Project-only spool. */
export function migrationSettledPath(spoolDir: string, sessionId: string): string {
  return path.join(spoolDir, `.${sessionId}.migration-settled.json`);
}

export type MigrationSettledRead =
  | { ok: true; eventIds: readonly string[] }
  | { ok: false; reason: 'missing' | 'unreadable' | 'invalid' };

/** Caller holds the session's buffer lock. Invalid evidence never reads as an empty ledger. */
export function readMigrationSettledUnlocked(spoolDir: string, sessionId: string): MigrationSettledRead {
  const read = readPrivateJson<{ version: number; eventIds: string[] }>(migrationSettledPath(spoolDir, sessionId));
  if (!read.ok) return { ok: false, reason: read.reason === 'missing' ? 'missing' : 'unreadable' };
  const ledger = read.value;
  if (ledger?.version !== 1 || !Array.isArray(ledger.eventIds) || ledger.eventIds.some((id) => typeof id !== 'string' || id === '') ||
      new Set(ledger.eventIds).size !== ledger.eventIds.length) return { ok: false, reason: 'invalid' };
  return { ok: true, eventIds: ledger.eventIds };
}

/** Record settled migrated events before their journal can be deleted. Caller holds the buffer lock. */
export function recordMigrationSettledUnlocked(spoolDir: string, sessionId: string, additions: readonly string[]): void {
  if (additions.length === 0) return;
  const read = readMigrationSettledUnlocked(spoolDir, sessionId);
  if (!read.ok && read.reason !== 'missing') throw new Error(`Migration settlement ledger is ${read.reason}: ${sessionId}`);
  const eventIds = read.ok ? [...read.eventIds] : [];
  const seen = new Set(eventIds);
  for (const eventId of additions) {
    if (seen.has(eventId)) continue;
    seen.add(eventId);
    eventIds.push(eventId);
  }
  if (read.ok && eventIds.length === read.eventIds.length) return;
  writePrivateFileAtomic(migrationSettledPath(spoolDir, sessionId), `${JSON.stringify({ version: 1, eventIds })}\n`);
}

function isState(value: unknown): value is SessionState {
  if (!value || typeof value !== 'object') return false;
  const s = value as Record<string, unknown>;
  return s.version === SESSION_STATE_VERSION && typeof s.highWater === 'number' && typeof s.prompts === 'object' && s.prompts !== null;
}

/** Why a state file yielded no state: absent, refused by its mode, unparsable, or parsed but not a state. */
export type SessionStateRefusal = 'missing' | 'unreadable' | 'loose-mode' | 'malformed' | 'invalid';

export type SessionStateRead =
  /** `contextDiscarded`: the asks without an id and the render marker that is not an ask id the read left out. */
  | { ok: true; state: SessionState; contextDiscarded?: number }
  | { ok: false; reason: SessionStateRefusal; detail?: string };

/** State files already reported for holding context without an ask id, so each is reported once per process. */
const reportedUnidentifiedContext = new Set<string>();

/**
 * Discard asks without an id and a render marker that is not an ask id: such an ask is asked again by the session's
 * next prompt, and such a marker names no answer. How many were discarded; a file that held any is reported once.
 */
function discardUnidentifiedContext(state: SessionState, file: string): number {
  let discarded = 0;
  if (state.renderedAsk !== undefined && typeof state.renderedAsk !== 'string') {
    delete state.renderedAsk;
    discarded += 1;
  }
  if (state.contextAsks !== undefined) {
    const kept = state.contextAsks.filter((ask) => typeof ask?.id === 'string' && ask.id.length > 0);
    discarded += state.contextAsks.length - kept.length;
    if (kept.length === 0) delete state.contextAsks;
    else state.contextAsks = kept;
  }
  if (discarded > 0 && !reportedUnidentifiedContext.has(file)) {
    reportedUnidentifiedContext.add(file);
    process.stderr.write(`[myco] member: ${discarded} context item(s) without an ask id dropped; the session's next prompt asks again ${file}\n`);
  }
  return discarded;
}

/** The one parse, schema check and default merge over a state file; both readers below derive from it. */
function readStateFile(spoolDir: string, sessionId: string): SessionStateRead {
  const file = sessionStatePath(spoolDir, sessionId);
  const read = readPrivateJson<SessionState>(file);
  if (!read.ok) return { ok: false, reason: read.reason, detail: read.detail };
  if (!isState(read.value)) return { ok: false, reason: 'invalid', detail: 'not a session state' };
  const state = { ...emptySessionState(), ...read.value };
  const contextDiscarded = discardUnidentifiedContext(state, file);
  return { ok: true, state, ...(contextDiscarded > 0 ? { contextDiscarded } : {}) };
}

/** An instant a surface can render: finite, and a date. */
const rendersAsInstant = (value: unknown): boolean =>
  typeof value === 'number' && Number.isFinite(value) && !Number.isNaN(new Date(value).getTime());

/** Diagnostic state requires a non-negative whole high-water mark and a renderable acknowledgement timestamp. */
export function readSessionStateResultUnlocked(spoolDir: string, sessionId: string): SessionStateRead {
  const read = readStateFile(spoolDir, sessionId);
  if (!read.ok) return read;
  const { highWater, lastAckAt, lastDeliveryAt } = read.state;
  const reportable = Number.isSafeInteger(highWater) && highWater >= 0
    && (lastAckAt === undefined || rendersAsInstant(lastAckAt))
    && (lastDeliveryAt === undefined || rendersAsInstant(lastDeliveryAt));
  return reportable ? read : { ok: false, reason: 'invalid', detail: 'a reported field is not a number a report can use' };
}

/** Whose a session is: what its state says of one begun, else what the record of its server does. Where the state cannot be read, or could not tell as it was written, that stands only until the record can. */
export function sessionOwner(spoolDir: string, sessionId: string, recorded: (sessionId: string) => Owner = recordedOwners(spoolDir)): Owner {
  const read = readStateFile(spoolDir, sessionId);
  const said = read.ok ? read.state.memberId : read.reason === 'missing' ? undefined : null;
  if (typeof said === 'string' || (said === undefined && read.ok && read.state.startedAt !== undefined)) return said;
  const owner = recorded(sessionId);
  return owner === undefined ? said : owner;
}

/** The state as last written; a missing, loose-moded, malformed or invalid file reads as empty (all but missing with one stderr line), and one that is there still says whose the session is or that it cannot be told. */
export function readSessionStateUnlocked(spoolDir: string, sessionId: string): SessionState {
  const read = readStateFile(spoolDir, sessionId);
  if (read.ok) return read.state;
  if (read.reason !== 'missing') {
    reportSkippedPrivateFile('session state', sessionStatePath(spoolDir, sessionId),
      { reason: read.reason === 'invalid' ? 'malformed' : read.reason, detail: read.detail });
    return { ...emptySessionState(), memberId: recordedOwners(spoolDir)(sessionId) ?? null };
  }
  return emptySessionState();
}

function trimTracked(state: SessionState): void {
  const promptKeys = Object.keys(state.prompts);
  if (promptKeys.length > MAX_TRACKED) {
    for (const key of promptKeys.slice(0, promptKeys.length - MAX_TRACKED)) delete state.prompts[key];
  }
  const planKeys = Object.keys(state.planHashes);
  if (planKeys.length > MAX_TRACKED) {
    for (const key of planKeys.slice(0, planKeys.length - MAX_TRACKED)) delete state.planHashes[key];
  }
  const pathKeys = Object.keys(state.planPaths).filter((key) => state.planPaths[key].pendingRead === undefined);
  if (pathKeys.length > MAX_TRACKED) {
    for (const key of pathKeys.slice(0, pathKeys.length - MAX_TRACKED)) delete state.planPaths[key];
  }
  const siblingKeys = Object.keys(state.siblings);
  if (siblingKeys.length > MAX_TRACKED) {
    for (const key of siblingKeys.slice(0, siblingKeys.length - MAX_TRACKED)) delete state.siblings[key];
  }
  if (state.attachmentKeys.length > MAX_TRACKED) state.attachmentKeys = state.attachmentKeys.slice(-MAX_TRACKED);
  if (state.contextAsks && state.contextAsks.length > MAX_TRACKED) state.contextAsks = state.contextAsks.slice(-MAX_TRACKED);
  if (state.delivered.length > MAX_TRACKED) state.delivered = state.delivered.slice(-MAX_TRACKED);
}

/** Routed sessions carry their credential home alongside the directory that owns their locks. */
type SessionStore = string | { dir: string; mycoHome: string };
const locationOf = (store: SessionStore) => typeof store === 'string' ? { dir: store, mycoHome: undefined } : store;

/** Write the state atomically (0600). Callers hold the buffer lock, or run inside a callback that already does. */
export function writeSessionStateUnlocked(store: SessionStore, sessionId: string, state: SessionState, now: number = Date.now()): void {
  const { dir: spoolDir, mycoHome } = locationOf(store);
  if (state.pendingLosses !== undefined) {
    if (new CaptureLossLedger(spoolDir, () => now, state.memberId).record(state.pendingLosses)) delete state.pendingLosses;
  }
  const previous = readStateFile(spoolDir, sessionId);
  // What could not be read is kept beside what takes its place: it may be all that says whose the session is.
  if (!previous.ok && previous.reason !== 'missing') renameKept(sessionStatePath(spoolDir, sessionId), `${sessionStatePath(spoolDir, sessionId)}${UNREADABLE_SUFFIX}`);
  const prior = previous.ok ? previous.state.transcript : undefined;
  if (prior !== undefined && state.transcript !== undefined && prior.path !== state.transcript.path &&
      (isMemberOwnedTranscriptPath(prior.path) || pointerBehind(prior))) {
    state.continuations = { ...(previous.ok ? previous.state.continuations : {}), ...state.continuations, [prior.path]: prior };
  }
  if (state.promptRecall || state.contextAsks) {
    const mask = memberMask(mycoHome);
    const prepare = <T extends ContextAskRequest>(ask: T): T => {
      if (ask.kind === 'subagent' && ask.subagentId !== undefined) {
        return { ...ask, agentType: ask.agentType && mask(ask.agentType) };
      }
      const safe = maskedValue(ask, mask);
      if (safe.kind === 'prompt') safe.text = safe.text.slice(0, PROMPT_ASK_MAX_CHARS);
      return safe;
    };
    for (const held of Object.values(state.promptRecall?.asks ?? {})) held.request = prepare(held.request);
    if (state.contextAsks) state.contextAsks = state.contextAsks.map(prepare);
  }
  trimTracked(state);
  state.updatedAt = now;
  writePrivateFileAtomic(sessionStatePath(spoolDir, sessionId), JSON.stringify(state));
}

/** Make `target` hold exactly the fields of `next`, for a writer that hands its state to a callback to change. */
export function replaceSessionState(target: SessionState, next: SessionState): void {
  for (const field of Object.keys(target) as Array<keyof SessionState>) delete (target as Partial<SessionState>)[field];
  Object.assign(target, next);
}

/** Read under the buffer lock. */
export function readSessionState(spoolDir: string, sessionId: string): SessionState {
  const lock = bufferLockPath(spoolDir, sessionId);
  ensurePrivateFile(lock);
  return withFileLockSync(lock, () => readSessionStateUnlocked(spoolDir, sessionId));
}

/** The state, or why it could not be used, read under the buffer lock. A lock this process cannot take throws, as it does for every other reader here. */
export function readSessionStateResult(spoolDir: string, sessionId: string, options: { createLock?: boolean } = {}): SessionStateRead {
  const lock = bufferLockPath(spoolDir, sessionId);
  if (options.createLock !== false) ensurePrivateFile(lock);
  return withFileLockSync(lock, () => readSessionStateResultUnlocked(spoolDir, sessionId), { create: options.createLock, readIfMissing: options.createLock === false });
}

/** Locked read-modify-write: `mutate` sees the current state and its edits are written back before the lock is released. */
export function updateSessionState(store: SessionStore, sessionId: string, mutate: (state: SessionState) => void, now: number = Date.now()): SessionState {
  const { dir: spoolDir } = locationOf(store);
  const lock = bufferLockPath(spoolDir, sessionId);
  ensurePrivateFile(lock);
  return withFileLockSync(lock, () => {
    const state = readSessionStateUnlocked(spoolDir, sessionId);
    mutate(state);
    writeSessionStateUnlocked(store, sessionId, state, now);
    return state;
  });
}

/** Whether a wait after a transient refusal still runs at `now`. */
export const retryWaiting = (retry: RefusalRetry | undefined, now: number): boolean => retry !== undefined && retry.at > now;

/**
 * Start or lengthen a session's wait after a hold: `REFUSAL_RETRY_INITIAL_MS`,
 * then double the last wait, to `REFUSAL_RETRY_MAX_MS`. `unclassified` says
 * the hold's refusal named no cause, which extends the run of such holds; a
 * hold for any other cause ends it.
 */
export function deferAfterRefusal(store: SessionStore, sessionId: string, field: RetryField, now: number, cause: { unclassified: boolean } = { unclassified: false }): RefusalRetry {
  const state = updateSessionState(store, sessionId, (s) => {
    const previous = s[field];
    const backoffMs = nextBackoff(previous);
    const run = previous?.unclassified;
    s[field] = {
      at: now + backoffMs, backoffMs,
      ...(cause.unclassified ? { unclassified: { since: run?.since ?? now, backoffMs: nextBackoff(run) } } : {}),
    };
  }, now);
  return state[field]!;
}

/** End a session's wait: the records it held were delivered or let go. */
export function clearRefusalRetry(store: SessionStore, sessionId: string, field: RetryField, now: number): void {
  updateSessionState(store, sessionId, (s) => { delete s[field]; }, now);
}

/**
 * Retire a session the spool holds nothing more for: its state file and the lock companion that serialized it, removed
 * under that lock, and only when the session still has no journal and `stillRetired` still agrees, read under the
 * lock, with what the state says now. Whether anything was retired.
 *
 * The lock file goes last, and on POSIX while it is still held: a writer that was waiting on it wakes holding a lock on
 * a file no path names any more, sees that (`withFileLockSync` compares the file it holds with the one the path names),
 * and takes the lock again on a fresh file. It never shares the lock with one that opened the path after the unlink.
 * On Windows a lock file another process holds open cannot be deleted, so the unlink is attempted after the release
 * and fails, harmlessly, while anyone still has it open.
 *
 * `undelivered` removes a journal that still holds records as well: for capture whose time is over.
 */
export function retireSessionFiles(spoolDir: string, sessionId: string, stillRetired: (state: SessionState) => boolean, opts: { undelivered?: boolean } = {}): boolean {
  const lock = bufferLockPath(spoolDir, sessionId);
  const journal = path.join(spoolDir, `${sessionId}.jsonl`);
  if (!fs.existsSync(lock)) return false;
  const retired = withFileLockSync(lock, () => {
    if (opts.undelivered !== true && fs.existsSync(journal)) return false;
    if (!stillRetired(readSessionStateUnlocked(spoolDir, sessionId))) return false;
    fs.rmSync(journal, { force: true });
    for (const file of ['', UNREADABLE_SUFFIX]) try { fs.unlinkSync(sessionStatePath(spoolDir, sessionId) + file); } catch { /* absent */ }
    removeSessionContext(spoolDir, sessionId);
    if (process.platform !== 'win32') {
      try { fs.unlinkSync(lock); } catch { /* absent */ }
    }
    return true;
  });
  if (retired && process.platform === 'win32') {
    try { fs.unlinkSync(lock); } catch { /* still open elsewhere: left for the next pass */ }
  }
  return retired;
}
