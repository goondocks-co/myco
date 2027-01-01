import { sha256 } from '../utils/sha256.js';
import { retireProject, resumeRetirement } from './project-gone.js';
import { boundedCapture, maskedBytes, memberMask } from './capture-mask.js';
import { settlePromptRecall } from './prompt-context.js';
/**
 * The member spool: a write-ahead `EventBuffer` per session under
 * `<MYCO_HOME>/member/spool/<deploymentKey>/<projectId>/`, one drain implementation with a
 * per-session lease and a high-water mark, the per-project offline latch, and
 * the refusal diagnostic log.
 *
 * A hook appends its envelope(s) first and drains second; the live send is the
 * drain's first iteration, so a hook the harness kills leaves a durable copy.
 * Spool records are the wire envelope plus member-private sidecars
 * (`_memberProtocol`, `_blobSource`) that never reach the wire; blob bytes are
 * never spooled — the drain re-reads them from the staged source.
 */
import { GIT_AT_TURN_END_FEATURE, planTextRefusal, LAUNCH_PARENT_FEATURE, MYCO_TOOL_RESULT_FEATURE, PROJECT_NAME_FEATURE, STARTED_WITH_FEATURE, TOOL_RESULT_REASON_FEATURE } from '@goondocks/myco-shared/member-protocol';
import { featureAdvertised } from './context-cache.js';
import fs from 'node:fs';
import path from 'node:path';
import { EventBuffer, listBufferSessionIds } from '../member/buffer.js';
export { BUFFER_QUARANTINE_DIRNAME } from '../member/buffer.js';
import { resolveMycoHome } from '../paths/home.js';
import { LifecycleLock, withFileLockSync } from '../utils/lifecycle-lock.js';
import { canStartRequest, clippedRequestBudget, longestDeclaredHookTimeoutMs, type HookBudget } from './budget.js';
import {
  MEMBER_FILE_MODE, MEMBER_PROTOCOL, OFFLINE_BACKOFF_INITIAL_MS, OFFLINE_BACKOFF_MAX_MS, REFUSAL_RETRY_MAX_MS, REFUSAL_SUBJECT, refusalPermanent, SEND_FLOOR_BYTES, TRANSCRIPT_SLICE_BYTES,
  REFUSED_LOG_MAX_BYTES, UNCLASSIFIED_REFUSAL_HOLD_HOURS, UNCLASSIFIED_REFUSAL_HOLD_MS, type MemberCode,
} from './constants.js';
import { GIT_ENRICHMENT_CAP_MS, INLINE_GIT_STATUS_CAP_MS, endGitHead, observedGitChanges, pendingGitChanges } from './git-facts.js';
import { BOUNDS, type BlobSource, type BlobStager, type MemberEnvelope, type OutboundEvent } from './envelope.js';
import { rejoinHint } from './delivery-notice.js';
import {
  bufferLockPath, deferAfterRefusal, readSessionState, readSessionStateResultUnlocked, readSessionStateUnlocked, recordMigrationSettledUnlocked, retireSessionFiles, retryWaiting, sessionOwner, sessionStatePath, updateSessionState,
  writeSessionStateUnlocked, type SessionState, type SessionStateRead,
} from './session-state.js';
import { assertMemberPathContained, ensureMemberDir, ensurePrivateFile, memberRoot, pathIsAbsent, readPrivateJson, reportSkippedPrivateFile, writePrivateFileAtomic } from './store.js';
import { memberRoutingIdentity, pinSpoolDestination, ROUTING_FILE, routedSpoolDir, sameRoutingIdentity, type MemberRoutingIdentity } from './routing.js';
import { readDeploymentMembership } from './registry.js';
import type { ServerHold } from './server-hold.js';
import type { ClientRecord, Outcome, ServerClient } from './transport.js';
import { recordedOwners, recordOwner, waitsForAnother, type Login, type Owner } from './session-owner.js';
import { assertClientTokenPair } from './token-pairing.js';
import { publishStagedBlob } from './staged-blobs.js';
import { payloadDisposition, type PayloadRetry } from './payload-disposition.js';
import { recordSessionLoss } from './capture-loss.js';

type Refused = Extract<Outcome, { class: 'refused' }>;

export const SPOOL_DIRNAME = 'spool';
export const BLOBS_DIRNAME = 'blobs';
export const OFFLINE_LATCH_FILE = 'offline.json';
export const REFUSED_LOG_FILE = 'refused.jsonl';
/** Holds how much one transcript send carries, while that is less than a whole slice. */
const SEND_LIMIT_FILE = '.send-limit';
const DRAIN_LEASE_SUFFIX = '.drain.lock';
/** Suffix of the marker naming a session whose transcripts may hold bytes the Deployment has not acknowledged. */
const TRANSCRIPT_BACKLOG_SUFFIX = '.transcript-backlog';
/** Suffix of a session's state file, the sibling of its spool file. */
export const STATE_FILE_SUFFIX = '.state.json';

/** The seven envelope fields; nothing else leaves the spool. */
export const WIRE_FIELDS = ['eventId', 'sessionId', 'kind', 'createdAt', 'channel', 'producer', 'payload'] as const;

/**
 * The journal format this build writes, stamped on every line it appends as `_journal`. It is the format of the
 * journal file and never travels: the wire's own number is `MEMBER_PROTOCOL`. A line written before the stamp is an
 * event of the first format.
 */
export const JOURNAL_VERSION = 2;

/** A spool line: the envelope plus the member-private sidecars. */
/**
 * The events an append writes: fixed, or derived from the session's state under the lock the append and its receipt
 * hold, for a hook whose capture depends on what an earlier hook of the session recorded.
 */
export type SessionEvents = readonly OutboundEvent[] | ((state: SessionState) => readonly OutboundEvent[]);

export interface SpoolRecord extends MemberEnvelope {
  _gitObservation?: OutboundEvent['gitObservation'];
  _memberProtocol: number;
  _blobSource?: BlobSource;
  _journal?: number;
  _payloadRetry?: PayloadRetry;
  /** Member-private evidence that this record was copied from a legacy spool. */
  _legacyMigration?: 1;
}

/** The staged bytes a journal line names, when it names any. */
export const blobSourceOf = (line: SpoolRecord | null): BlobSource | undefined => line?._blobSource;

export interface OfflineLatch {
  since: number;
  /** When the last probe set it. */
  at?: number;
  nextProbeAt: number;
  backoffMs: number;
  /** What the last probe met, where the Deployment took nothing whatever it was sent. */
  hold?: ServerHold;
  /** The member whose request set it: it says nothing to another's. */
  memberId?: string;
}

/** When the latch lets the Deployment be asked again: at once under a clock set back past the instant its wait was measured from. */
export const nextProbe = (latch: OfflineLatch, now: number): number => (now < (latch.at ?? latch.since) ? now : latch.nextProbeAt);

export interface RefusedEntry {
  serverCode?: string;
  eventId: string;
  sessionId: string;
  kind: string;
  code: MemberCode;
  reason: string;
  at: number;
  /** Set when the record stays spooled for a later pass rather than being dropped, with when a backlog walk may send it again. Logged once per held record. */
  held?: { retryAt: number };
  /** Whose the session was when it was refused, kept past the session's own state. */
  memberId?: Owner;
}

/** The lines a spool's bytes hold; a torn line reads as null. */
function parseSpoolLines(raw: string): Array<SpoolRecord | null> {
  const records: Array<SpoolRecord | null> = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line) as SpoolRecord);
    } catch {
      records.push(null);
    }
  }
  return records;
}

/**
 * Whether a journal ends part-way through a line: the last write into it was cut off (a crash, a full disk).
 * The next append starts a fresh line, so the cut line is lost alone and never fuses with the record after it.
 */
function endsMidLine(file: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return false;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return false;
    const last = Buffer.alloc(1);
    fs.readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 0x0a;
  } finally {
    fs.closeSync(fd);
  }
}

const isEmptyFile = (file: string): boolean => {
  try { return fs.statSync(file).size === 0; } catch { return pathIsAbsent(file); }
};

/** `refused` and `unreadable` end a pass that holds a record of the session's own: a refusal of it for now, or staged bytes that could not be read. */
/** `oversize`: a record's bytes are too many to arrive within one request; the session's events wait and are sent again later. */
export type DrainEnd = Outcome['class'] | 'oversize' | 'budget' | 'protocol_mismatch' | 'retired' | 'drained' | 'unreadable';
/** Pass endings that hold a record of the session's own and say nothing about any other session. */
export const HOLD_ENDS: readonly DrainEnd[] = ['refused', 'unreadable', 'oversize'];

export interface DrainResult {
  sessionId: string;
  /**
   * `deferred`: the session's events wait out a transient refusal, and the caller asked that the wait be honoured.
   * `another-member`: the session names a member other than the one signed in.
   */
  skipped?: 'lease' | 'latched' | 'never-drains' | 'deferred' | 'another-member';
  sent: number;
  acked: number;
  refused: number;
  /** Records still un-acknowledged after the pass. */
  remaining: number;
  endedBy: DrainEnd;
}

export interface DrainOptions {
  inlineGit?: boolean;
  /** Dial even while the offline latch is set (Stop/SessionEnd probe; `myco member drain`). */
  force?: boolean;
  now?: () => number;
  /** Called once per pass on a 401 without the protocol header; a new client record retries the record once. */
  onUnauthorized?: () => Promise<ClientRecord | null>;
  /** Builds a client from a record; used after `onUnauthorized` supplies a new one. */
  clientFor?: (record: ClientRecord) => ServerClient;
  /** Pass over a session whose events wait out a transient refusal. A backlog walk honours the wait; a session's own hooks and an explicit drain send regardless. */
  honourRetry?: boolean;
}

/**
 * The directory a project's spool lives in.
 *
 * The id names one directory under the spool root and never a path: it must be
 * a project id, and the joined path must resolve to a direct child of that root.
 * Both hold before any directory is made, so a caller that only reads is bound
 * by the same containment as one that writes.
 */
export function spoolDirFor(route: MemberRoutingIdentity, mycoHome: string = resolveMycoHome()): string {
  return routedSpoolDir(route, mycoHome);
}

/** The wire envelope of a spool record: the seven fields, nothing member-private, no buffer timestamp. */
export function toWire(record: SpoolRecord): MemberEnvelope {
  const out: Record<string, unknown> = {};
  for (const field of WIRE_FIELDS) out[field] = record[field];
  return out as unknown as MemberEnvelope;
}

/** What a report says of a path it could not hold to the member root: the check refuses a link out, a component it could not read, and one that is not a directory alike. */
const UNAVAILABLE_PATH = 'path unavailable';

/** A session start without the sessions it follows that `held` says are another member's. */
function withoutOthersSessions(payload: MemberEnvelope['payload'], held: (sessionId: string) => boolean): MemberEnvelope['payload'] {
  const others = (value: unknown): boolean => typeof value === 'string' && held(value);
  const kept = { ...payload };
  if (others(kept.parentSessionId)) { delete kept.parentSessionId; delete kept.parentReason; }
  if (others(kept.launchParentSessionId)) delete kept.launchParentSessionId;
  return kept;
}

/** What appends one login's own capture: a session it begins names that login's member. */
export interface SessionCapture {
  /** Write-ahead: append one record before anything is sent. */
  append(sessionId: string, out: OutboundEvent): void;
  /** Events and the receipts that say they were captured, landing together. */
  appendAndRecord(sessionId: string, events: SessionEvents, record?: (state: SessionState) => void, now?: number, deduplicate?: boolean): void;
}

const stderr = (line: string): void => { process.stderr.write(`[myco] member: ${line}\n`); };

export class MemberSpool {
  readonly routing: MemberRoutingIdentity | null;
  readonly projectId: string;
  readonly dir: string;
  readonly blobsDir: string;
  /** The home this spool lives under; retention ages that home and no other. */
  readonly mycoHome: string;
  protected readonly createReadLocks: boolean;
  private readonly stagingTransactions = new Set<string>();
  private readonly signIn: { login: Login } | { server?: string };

  /**
   * `initialize` false skips creating the spool's directories, so a caller that
   * only reads can be built against a layout that is broken — a file where the
   * directory belongs — and report it. It is not a read-only spool: the writing
   * methods write and create their required directories.
   *
   * `login` is who its caller is signed in as, where the registry's login is not the one in use (a sandbox's
   * environment, a hook's own credential). `signInAt` is the server this capture is for, where no route says it.
   * Nothing is captured through the spool itself: `captureAs` answers what appends, for the login it is given.
   */
  constructor(route: MemberRoutingIdentity | null, opts: { mycoHome?: string; initialize?: boolean; dir?: string; createReadLocks?: boolean; login?: Login; signInAt?: string } = {}) {
    this.createReadLocks = opts.createReadLocks !== false;
    this.mycoHome = opts.mycoHome ?? resolveMycoHome();
    // `dir` holds capture for a repository that has no project yet (`pending.ts`): a directory inside the member root.
    if (opts.dir !== undefined) assertMemberPathContained(opts.dir, this.mycoHome);
    this.routing = route === null ? null : memberRoutingIdentity(route);
    this.projectId = this.routing?.projectId ?? '';
    if (this.routing === null && opts.dir === undefined) throw new Error('An unbound spool requires an explicit pending directory');
    if (this.routing !== null && opts.dir !== undefined && path.resolve(opts.dir) !== spoolDirFor(this.routing, this.mycoHome)) throw new Error('A routed spool requires its own destination directory');
    this.signIn = opts.login === undefined ? { server: this.routing?.serverUrl ?? opts.signInAt } : { login: opts.login };
    this.dir = opts.dir ?? spoolDirFor(this.routing!, this.mycoHome);
    this.blobsDir = path.join(this.dir, BLOBS_DIRNAME);
    if (opts.initialize === false) return;
    ensureMemberDir(this.dir, this.mycoHome);
    if (this.routing !== null) pinSpoolDestination(this.dir, this.routing);
    ensureMemberDir(this.blobsDir, this.mycoHome);
  }

  /** Who is signed in now where this spool's capture is sent; null where nobody is. */
  get login(): Login | null {
    if ('login' in this.signIn) return this.signIn.login;
    return this.signIn.server === undefined ? {} : readDeploymentMembership(this.signIn.server, this.mycoHome);
  }

  /** Whose a session is. A walk over many hands the record it read for them all. */
  ownerOf(sessionId: string, recorded?: (sessionId: string) => Owner): Owner {
    return this.reachable(sessionStatePath(this.dir, sessionId)) ? sessionOwner(this.dir, sessionId, recorded) : null;
  }

  /** Whether a session stays here until another member signs in. A walk over many asks `waiting` once instead. */
  waitsForAnother(sessionId: string): boolean {
    return this.waiting()(sessionId);
  }

  /** Whether each session a walk comes to stays here until another member signs in, the login being read once for them all. */
  waiting(): (sessionId: string) => boolean {
    let login: { is: Login | null } | undefined;
    const recorded = recordedOwners(this.dir);
    return (sessionId) => {
      const memberId = this.ownerOf(sessionId, recorded);
      return memberId !== undefined && waitsForAnother(memberId, (login ??= { is: this.login }).is);
    };
  }


  /**
   * Remove everything kept of a session, delivered or not, while `over` holds of the member it names, asked under its
   * lock; `keepBytes` leaves its staged bytes. False where it does not hold, or another process is delivering the session.
   */
  discardSession(sessionId: string, over: (memberId: Owner) => boolean, keepBytes = false): boolean {
    ensurePrivateFile(this.leasePath(sessionId));
    const lease = LifecycleLock.acquire(this.leasePath(sessionId), { command: 'myco member discard' });
    if (!lease.acquired) return false;
    try {
      ensurePrivateFile(bufferLockPath(this.dir, sessionId));
      if (!retireSessionFiles(this.dir, sessionId, () => over(this.ownerOf(sessionId)), { undelivered: true })) return false;
      this.clearTranscriptBacklog(sessionId);
      if (!keepBytes) fs.rmSync(this.blobsDirFor(sessionId), { recursive: true, force: true });
      return true;
    } finally { lease.lock.release(); }
  }

  /** The blob staging dir of one session: staged bytes belong to the session that staged them. */
  blobsDirFor(sessionId: string): string {
    return path.join(this.blobsDir, sessionId);
  }

  /**
   * Whether a report may touch `target`: it must resolve under the member
   * root with its links read, so neither the read nor the lock the read takes
   * reaches a file outside it. A link out, a component that could not be read
   * and one that is not a directory all answer false here, before anything is
   * opened or created.
   */
  protected reachable(target: string): boolean {
    try {
      assertMemberPathContained(target, this.mycoHome);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A stager for one session: bytes land in `blobs/<sessionId>/<sha256>`
   * (0600) for the drain to upload. Staging is per session, not per project,
   * so the drain can delete a record's bytes the moment the record is
   * acknowledged — with one project-wide dir, two sessions staging identical
   * bytes would share a file and the first drain would delete it under the
   * second, whose upload would then answer `blob_absent`.
   */
  stagerFor(sessionId: string): BlobStager {
    const dir = this.blobsDirFor(sessionId);
    const stageBlob: BlobStager = (input, mediaType) => {
      const bytes = maskedBytes(input, mediaType, memberMask(this.mycoHome));
      const digest = sha256(bytes);
      const source = { path: path.join(dir, digest), sha256: digest, mediaType, size: bytes.byteLength };
      const lock = bufferLockPath(this.dir, sessionId);
      ensurePrivateFile(lock);
      const stage = () => {
        ensureMemberDir(dir, this.mycoHome);
        publishStagedBlob(source, bytes);
      };
      if (this.stagingTransactions.has(sessionId)) stage();
      else withFileLockSync(lock, stage);
      return source;
    };
    return Object.assign(stageBlob, { mycoHome: this.mycoHome });
  }

  private spoolFile(sessionId: string): string {
    return path.join(this.dir, `${sessionId}.jsonl`);
  }

  private leasePath(sessionId: string): string {
    return path.join(this.dir, `.${sessionId}${DRAIN_LEASE_SUFFIX}`);
  }

  /**
   * The session's buffer with its lock companion and file pre-created 0600. Its lock companion outlives its journal:
   * the session's state is locked on the same file, and only retention retires it (`retireSessionFiles`).
   */
  private buffer(sessionId: string): EventBuffer {
    ensurePrivateFile(bufferLockPath(this.dir, sessionId));
    ensurePrivateFile(this.spoolFile(sessionId));
    return new EventBuffer(this.dir, sessionId, { keepLockCompanion: true, mycoHome: this.mycoHome });
  }

  /** What captures into this spool, for whoever `login` says: the only way to append a session's own capture. */
  captureAs(login: Login): SessionCapture {
    return {
      append: (sessionId, out) => this.appendEvents(sessionId, [out], undefined, Date.now(), { begunBy: login }),
      appendAndRecord: (sessionId, events, record, now = Date.now(), deduplicate = false) =>
        this.appendEvents(sessionId, events, record, now, { begunBy: login, deduplicate }),
    };
  }

  /** Append to, or record with, a session already captured here. It names whom it named, and one not begun is not begun by this. */
  continueSession(sessionId: string, events: SessionEvents, record?: (state: SessionState) => void, now: number = Date.now()): void {
    this.appendEvents(sessionId, events, record, now, {});
  }

  /** Record what was captured apart from the spool. Whose it is, the record of its server or `record` says, else the session's own capture. */
  recoverSession(sessionId: string, record: (state: SessionState) => void, now: number): void {
    this.appendEvents(sessionId, [], record, now, {});
  }

  /** Reconcile a journal under its append lock; reset the checkpoint before replacing its rows. */
  private reconcileJournal(sessionId: string, reconcile: (lines: string[], state: SessionState) => string[], now: number): number {
    const lock = bufferLockPath(this.dir, sessionId);
    ensurePrivateFile(lock);
    return withFileLockSync(lock, () => {
      const file = this.spoolFile(sessionId);
      let raw: string;
      try { raw = fs.readFileSync(file, 'utf8'); }
      catch (err) { if (!pathIsAbsent(file)) throw err; raw = ''; }
      const state = readSessionStateUnlocked(this.dir, sessionId);
      const lines = reconcile(raw.split('\n').filter((line) => line.trim() !== ''), state);
      state.highWater = 0;
      writeSessionStateUnlocked(this, sessionId, state, now);
      writePrivateFileAtomic(file, lines.length === 0 ? '' : `${lines.join('\n')}\n`);
      return lines.length;
    });
  }

  /** A drain consumes the pending marker before sending, including on an unacknowledged attempt. */
  observeEnd(end: MemberEnvelope, cwd: string, budget: HookBudget, now: () => number, serverUrl: string): void {
    if (end.kind !== 'session.end' && !(end.kind === 'turn' && end.payload.phase === 'end')) return;
    const advertised = featureAdvertised(this.routing ?? { serverUrl, projectId: '' }, this.mycoHome, GIT_AT_TURN_END_FEATURE);
    if (!advertised && end.kind !== 'session.end') return;
    const { sessionId, eventId, createdAt } = end;
    const { headSha, branch, gitObservation } = endGitHead(cwd, budget, now);
    if (!headSha) return;
    let dirty: boolean | undefined;
    if (!this.routing && gitObservation) {
      try { dirty = pendingGitChanges(gitObservation, headSha, budget, now()); }
      catch (error) { stderr(`Git status unavailable: ${(error as Error).message}`); }
    }
    const lease = this.acquireDrainLease(sessionId);
    if (!lease.acquired) return;
    try {
      const file = this.spoolFile(sessionId);
      withFileLockSync(bufferLockPath(this.dir, sessionId), () => {
        if (pathIsAbsent(file)) return;
        const lines = fs.readFileSync(file, 'utf8').split('\n').filter(line => line.trim() !== '');
        const highWater = readSessionStateUnlocked(this.dir, sessionId).highWater;
        let index = lines.length - 1;
        while (index >= highWater && parseSpoolLines(lines[index])[0]?.eventId !== eventId) index--;
        if (index < highWater) return;
        const held = parseSpoolLines(lines[index])[0];
        if (!held || held.sessionId !== sessionId || held.createdAt !== createdAt
          || held.kind !== end.kind || held._gitObservation !== 'pending') return;
        held.payload.headSha = headSha;
        // A detached HEAD is the empty branch, kept so the server records no branch rather than the session's first one.
        if (advertised && branch !== undefined) held.payload.branch = branch === '' ? '' : boundedCapture(this.mycoHome, branch, BOUNDS.branch);
        if (dirty !== undefined) held.payload.dirty = dirty;
        held._gitObservation = this.routing ? gitObservation : undefined;
        lines[index] = memberMask(this.mycoHome)(JSON.stringify(held));
        writePrivateFileAtomic(file, lines.join('\n') + '\n');
      });
    } finally { lease.lock.release(); }
  }

  /** Freeze pending observations before their first send. Only the newest boundary can describe the worktree now. */
  private async sealGitObservations(sessionId: string, records: Array<SpoolRecord | null>, highWater: number, budget: HookBudget, opts: DrainOptions): Promise<void> {
    const pending = records.flatMap((record, index) => index >= highWater && record?._gitObservation !== undefined ? [{ index, record }] : []);
    const newest = pending.at(-1);
    if (newest === undefined) return;
    const { record } = newest;
    const head = record.payload.headSha;
    let dirty: boolean | undefined;
    try {
      if (typeof head === 'string' && record._gitObservation !== 'pending') {
        const sessionEnd = typeof record.payload.endedAt === 'number';
        const inlineCap = opts.inlineGit === true ? (sessionEnd ? GIT_ENRICHMENT_CAP_MS : INLINE_GIT_STATUS_CAP_MS) : null;
        dirty = await observedGitChanges(record._gitObservation!, head, budget, inlineCap, (opts.now ?? Date.now)());
      }
    } catch (error) {
      stderr(`Git status unavailable: ${(error as Error).message}`);
    }
    const file = this.spoolFile(sessionId);
    withFileLockSync(bufferLockPath(this.dir, sessionId), () => {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');
      for (const { index, record: one } of pending) {
        const held = parseSpoolLines(lines[index] ?? '')[0];
        if (held?.eventId !== one.eventId || held._gitObservation === undefined) throw new Error('Git observation moved before delivery');
        delete one._gitObservation;
        if (one === record && dirty !== undefined) one.payload = { ...one.payload, dirty };
        lines[index] = JSON.stringify(one);
      }
      writePrivateFileAtomic(file, `${lines.join('\n')}\n`);
    });
  }

  /**
   * Replay older recovered records before current capture; a concurrent drain retains its journal generation. The member
   * they name is written with them, so they are never here without it; where they name none, the session names whom it did.
   */
  prependRecovered(sessionId: string, events: readonly OutboundEvent[], { memberId }: { memberId?: Owner }, now: number = Date.now()): boolean {
    ensurePrivateFile(this.leasePath(sessionId));
    const lease = LifecycleLock.acquire(this.leasePath(sessionId), { command: 'myco member recover' });
    if (!lease.acquired) return false;
    try {
      this.reconcileJournal(sessionId, (lines, state) => {
        if (memberId !== undefined) state.memberId = memberId;
        const live = lines.slice(state.highWater);
        const ids = new Set(parseSpoolLines(live.join('\n')).flatMap((record) => record === null ? [] : [record.eventId]));
        const mask = memberMask(this.mycoHome);
        const recovered = events.filter((event) => {
          if (ids.has(event.envelope.eventId)) return false;
          ids.add(event.envelope.eventId);
          return true;
        }).map((event) => mask(JSON.stringify({ ...event.envelope, _memberProtocol: MEMBER_PROTOCOL, _journal: JOURNAL_VERSION,
          ...(event.blobSource === undefined ? {} : { _blobSource: event.blobSource }), _gitObservation: event.gitObservation })));
        return [...recovered, ...live];
      }, now);
      return true;
    } finally { lease.lock.release(); }
  }

  /**
   * The commit point. The events and the state that records them having been
   * captured land together, under ONE hold of the session's buffer lock.
   *
   * A handler that derives an event also writes its receipt — the prompt hash,
   * the plan hash, the attachment key, the transcript's parsed size — and
   * nothing re-derives an event whose receipt is already on disk. Writing the
   * receipt before the append therefore makes a crash between the two a
   * permanent loss, not a retry: the rerun reads the receipt, derives nothing,
   * and the event exists nowhere. Appending first and recording in the same
   * locked section makes the durable copy the thing that cannot be missing.
   */
  private appendEvents(sessionId: string, events: SessionEvents, record: ((state: SessionState) => void) | undefined, now: number, { begunBy, deduplicate = false }: { begunBy?: Login; deduplicate?: boolean }): void {
    const stamp = new Date(now).toISOString();
    const lines = (out: readonly OutboundEvent[]): object[] => out.map((event) => ({
      ...event.envelope,
      _memberProtocol: MEMBER_PROTOCOL,
      _journal: JOURNAL_VERSION,
      ...(event.blobSource ? { _blobSource: event.blobSource } : {}),
      _gitObservation: event.gitObservation,
      timestamp: stamp,
    }));
    this.appendLines(sessionId, typeof events === 'function' ? (state) => lines(events(state)) : lines(events),
      record, now, begunBy, deduplicate ? (existing, moving) => {
      const ids = new Set(existing.flatMap((line) => typeof line === 'object' && line !== null && 'eventId' in line ? [line.eventId] : []));
      return moving.filter((line) => {
        const id = (line as SpoolRecord).eventId;
        if (ids.has(id)) return false;
        ids.add(id);
        return true;
      });
    } : undefined);
  }

  /** Permit body staging for the full session mutation while its lock is held. */
  private withStagingTransaction<T>(sessionId: string, operation: () => T): T {
    return withFileLockSync(bufferLockPath(this.dir, sessionId), () => {
      this.stagingTransactions.add(sessionId);
      try { return operation(); }
      finally { this.stagingTransactions.delete(sessionId); }
    });
  }

  /**
   * One hook's lines into the session's journal and its receipts, under one hold of the session's
   * lock and in ONE write: a hook that is killed, or meets a full disk, part-way leaves at most a cut final line,
   * which `endsMidLine` closes before the next append so it never costs the line after it. Where `begunBy` begins the
   * session, its name is on record and in its state before that line is: capture is never here with its member unsaid.
   */
  private appendLines(
    sessionId: string, derive: readonly object[] | ((state: SessionState) => readonly object[]), record: ((state: SessionState) => void) | undefined, now: number, begunBy: Login | undefined,
    fresh?: (existing: readonly unknown[], lines: readonly object[]) => readonly object[],
  ): void {
    if (typeof derive !== 'function' && derive.length === 0 && !record) return;
    const file = this.spoolFile(sessionId);
    const lock = bufferLockPath(this.dir, sessionId);
    ensurePrivateFile(lock);
    this.withStagingTransaction(sessionId, () => {
      const state = readSessionStateUnlocked(this.dir, sessionId);
      let begun: SessionState | undefined;
      if (begunBy !== undefined && state.startedAt === undefined) {
        const recorded = recordedOwners(this.dir)(sessionId);
        // Written down also where the record cannot be read just now: whoever is first in it stands once it can.
        if (typeof recorded !== 'string' && state.memberId === undefined && begunBy.memberId !== undefined && isEmptyFile(file)) state.memberId = recordOwner(this.dir, sessionId, begunBy.memberId);
        else if (recorded !== undefined) state.memberId ??= recorded;
        state.startedAt = now;
        begun = structuredClone(state);
      }
      // Lines a hook derives from the session's state are derived under the lock that writes them and that state.
      const lines = typeof derive === 'function' ? derive(state) : derive;
      // A receipt with nothing to append leaves no spool file behind: an empty file would read as a session with records to drain.
      if (lines.length > 0 && begun !== undefined) writeSessionStateUnlocked(this, sessionId, begun, now);
      if (lines.length > 0) ensurePrivateFile(file);
      // What the file already holds is read under the lock this append holds, so no other append slips between.
      const appending = fresh === undefined || lines.length === 0 ? lines : fresh(parseSpoolLines(fs.readFileSync(file, 'utf8')), lines);
      if (appending.length > 0) {
        const mask = memberMask(this.mycoHome);
        const body = appending.map((line) => mask(JSON.stringify(line)) + '\n').join('');
        fs.appendFileSync(file, (endsMidLine(file) ? '\n' : '') + body, { mode: MEMBER_FILE_MODE });
      }
      record?.(state);
      writeSessionStateUnlocked(this, sessionId, state, now);
      // Write-ahead, with the pointer that names the bytes: a hook killed
      // before its transcript pass still leaves the session in the backlog.
      if (state.transcript !== undefined || Object.keys(state.siblings).length > 0) this.markTranscriptBacklog(sessionId);
    });
  }

  /**
   * Whether the session's start is still waiting in its journal: no start of the session's is settled yet
   * (`startSettled`), and one lies at or past the acknowledged mark. A transcript ships only after its session's
   * start, so the Deployment always holds the session a transcript belongs to, whatever else of the session is held.
   * Once one start is settled, a later one (a resume, a compaction, a clear) holds no transcript back.
   */
  sessionStartPending(sessionId: string): boolean {
    const state = readSessionState(this.dir, sessionId);
    if (state.startSettled === true) return false;
    const lines = this.readRecords(sessionId);
    for (let i = state.highWater; i < lines.length; i++) {
      const line = lines[i];
      if (line !== null && line.kind === 'session.start') return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Transcript backlog
  // ---------------------------------------------------------------------------

  protected transcriptBacklogPath(sessionId: string): string {
    return path.join(this.dir, `.${sessionId}${TRANSCRIPT_BACKLOG_SUFFIX}`);
  }

  /** Name the session as one whose transcripts may hold bytes not yet acknowledged. The session state's pointers say which bytes. */
  markTranscriptBacklog(sessionId: string): void {
    ensurePrivateFile(this.transcriptBacklogPath(sessionId));
  }

  /** The session's transcripts are acknowledged to their end, or their files are gone. */
  clearTranscriptBacklog(sessionId: string): void {
    try { fs.unlinkSync(this.transcriptBacklogPath(sessionId)); } catch { /* not marked */ }
  }

  hasTranscriptBacklog(sessionId: string): boolean {
    return fs.existsSync(this.transcriptBacklogPath(sessionId));
  }

  /** Every session marked as holding transcript bytes not yet acknowledged. */
  transcriptBacklogIds(): string[] {
    if (!this.reachable(this.dir)) return [];
    try { return this.listTranscriptBacklog(); } catch { return []; }
  }

  /** The same, or the reason it could not be read. */
  protected listTranscriptBacklog(): string[] {
    return fs.readdirSync(this.dir)
      .filter((file) => file.startsWith('.') && file.endsWith(TRANSCRIPT_BACKLOG_SUFFIX))
      .map((file) => file.slice(1, -TRANSCRIPT_BACKLOG_SUFFIX.length));
  }

  private acquireDrainLease(sessionId: string) {
    ensurePrivateFile(this.leasePath(sessionId));
    return LifecycleLock.acquire(this.leasePath(sessionId), { command: 'myco member drain' });
  }

  /** Run `fn` holding the session's drain lease; null, without running it, when another process holds the lease. */
  async withSessionLease<T>(sessionId: string, fn: () => Promise<T>): Promise<T | null> {
    const lease = this.acquireDrainLease(sessionId);
    if (!lease.acquired) return null;
    try {
      return await fn();
    } finally {
      lease.lock.release();
    }
  }

  /** Session ids with a spool file. */
  sessionIds(): string[] {
    return listBufferSessionIds(this.dir).filter((id) => id !== path.basename(REFUSED_LOG_FILE, '.jsonl'));
  }

  /** Whether anything here is undelivered that the login in use may send: records in a journal, or transcripts behind. */
  holdsWork(): boolean {
    const waits = this.waiting();
    return [...this.sessionIds(), ...this.transcriptBacklogIds()].some((id) => !waits(id));
  }

  /**
   * Session ids with a state file. A fully delivered session keeps its state
   * after the drain deletes its spool file, so the acknowledgement it records
   * is only reachable through this set.
   */
  stateSessionIds(): string[] {
    if (!this.reachable(this.dir)) return [];
    try {
      return fs.readdirSync(this.dir)
        .filter((file) => file.endsWith(STATE_FILE_SUFFIX))
        .map((file) => file.slice(0, -STATE_FILE_SUFFIX.length));
    } catch {
      return [];
    }
  }

  /** An atomic state snapshot without taking the append lock or creating files. Claims recheck under the lock. */
  peekSessionState(sessionId: string): SessionStateRead {
    const file = sessionStatePath(this.dir, sessionId);
    if (path.dirname(file) !== path.resolve(this.dir)) throw new Error('Session state must belong to its spool');
    assertMemberPathContained(file, this.mycoHome);
    if (!pathIsAbsent(this.dir)) this.assertDestination();
    return readSessionStateResultUnlocked(this.dir, sessionId);
  }

  /** Every record of the session's spool, read under the append lock; a torn line reads as null. A spool that is not there is empty; a lock this process cannot take still throws, as every writer here does. */
  readRecords(sessionId: string): Array<SpoolRecord | null> {
    const file = this.spoolFile(sessionId);
    const lock = bufferLockPath(this.dir, sessionId);
    ensurePrivateFile(lock);
    return withFileLockSync(lock, () => {
      let raw: string;
      try {
        raw = fs.readFileSync(file, 'utf-8');
      } catch {
        return [];
      }
      return parseSpoolLines(raw);
    });
  }

  /**
   * Every record of the session's spool, or the fact that it could not be read.
   *
   * The whole read answers, the lock it is taken under included: a lock path
   * that is a directory, a spool that is one, a file or lock that leads outside
   * the member root, and a file that goes away between the listing and the read
   * all report rather than throw. The caller names a session the listing just
   * held a file for, so a file that is no longer there is one the read lost,
   * not an empty spool.
   */
  readRecordsOrNull(sessionId: string): { readable: true; records: Array<SpoolRecord | null> } | { readable: false } {
    try {
      return this.withSessionRecordsLock(sessionId, (read) => read.readable ? read : { readable: false }, { createLock: this.createReadLocks });
    } catch {
      return { readable: false };
    }
  }

  /** Keep journal accounting and staged-byte reclamation under the append and publication lock. */
  withSessionRecordsLock<T>(sessionId: string, fn: (read: { readable: true; records: Array<SpoolRecord | null> } | { readable: false; absent?: true }) => T, options: { createLock?: boolean } = {}): T {
    const file = this.spoolFile(sessionId);
    const lock = bufferLockPath(this.dir, sessionId);
    if (!this.reachable(file) || !this.reachable(lock)) throw new Error(UNAVAILABLE_PATH);
    if (options.createLock !== false) ensurePrivateFile(lock);
    return withFileLockSync(lock, () => {
      let raw: string;
      try { raw = fs.readFileSync(file, 'utf8'); }
      catch { return fn({ readable: false, ...(pathIsAbsent(file) ? { absent: true as const } : {}) }); }
      return fn({ readable: true, records: parseSpoolLines(raw) });
    }, { create: options.createLock, readIfMissing: options.createLock === false });
  }

  /** Un-acknowledged records in the session's spool. */
  depth(sessionId: string): number {
    const records = this.readRecords(sessionId);
    const state = readSessionState(this.dir, sessionId);
    return Math.max(0, records.length - state.highWater);
  }

  // ---------------------------------------------------------------------------
  // Offline latch
  // ---------------------------------------------------------------------------

  private latchPath(): string {
    return path.join(this.dir, OFFLINE_LATCH_FILE);
  }

  /**
   * The latch, or the fact that its file could not be used.
   *
   * A latch that is not there, or that another member's request set, is no latch: readable, with none held. A mode
   * refusal, an unparsable file or one that is not a latch is unreadable. The
   * one parse and shape check; `readLatch` derives from it.
   */
  readLatchResult(login: Login | null = this.login): { readable: true; latch: OfflineLatch | null } | { readable: false; reason: 'unreadable' | 'loose-mode' | 'malformed' | 'invalid'; detail?: string } {
    if (!this.reachable(this.latchPath())) return { readable: false, reason: 'unreadable', detail: UNAVAILABLE_PATH };
    const read = readPrivateJson<OfflineLatch>(this.latchPath());
    if (!read.ok) {
      return read.reason === 'missing' ? { readable: true, latch: null } : { readable: false, reason: read.reason, detail: read.detail };
    }
    // Runtime latches accept numeric fields; reports check renderability separately.
    const l = read.value as unknown;
    const shaped = l !== null && typeof l === 'object' && !Array.isArray(l)
      && ['since', 'nextProbeAt', 'backoffMs'].every((field) => typeof (l as Record<string, unknown>)[field] === 'number');
    if (shaped && (l as OfflineLatch).memberId !== undefined && waitsForAnother((l as OfflineLatch).memberId, login)) return { readable: true, latch: null };
    return shaped ? { readable: true, latch: l as OfflineLatch } : { readable: false, reason: 'invalid', detail: 'not an offline latch' };
  }

  /** The latch held, or null where none is: a file that could not be used reads as none, a mode or parse refusal with one stderr line. */
  readLatch(login?: Login): OfflineLatch | null {
    const read = this.readLatchResult(login);
    if (read.readable) return read.latch;
    if (read.reason !== 'invalid') reportSkippedPrivateFile('offline latch', this.latchPath(), read);
    return null;
  }

  /** True when a hook may dial: no latch, the probe time has come, or the caller forces a probe. */
  shouldDial(now: number, force = false): boolean {
    if (force) return true;
    const latch = this.readLatch();
    return latch === null || now >= nextProbe(latch, now);
  }

  /** Set or extend the latch of whoever's request met it: 30 s, doubling to 10 min; a server `retry-after` stretches the probe at least that far. */
  markOffline(now: number, sender: Login, retryAfterMs?: number, hold?: ServerHold): OfflineLatch {
    const existing = this.readLatch(sender);
    const { memberId } = sender;
    const backoffMs = existing === null ? OFFLINE_BACKOFF_INITIAL_MS : Math.min(existing.backoffMs * 2, OFFLINE_BACKOFF_MAX_MS);
    const latch: OfflineLatch = { since: existing?.since ?? now, at: now, nextProbeAt: now + Math.max(backoffMs, retryAfterMs ?? 0), backoffMs, ...(hold === undefined ? {} : { hold }),
      ...(memberId === undefined ? {} : { memberId }) };
    writePrivateFileAtomic(this.latchPath(), JSON.stringify(latch));
    return latch;
  }

  clearLatch(): void {
    try { fs.unlinkSync(this.latchPath()); } catch { /* not latched */ }
  }

  /** The most bytes the next transcript send carries: a whole slice, less after one timed out. */
  sendLimit(): number {
    const read = readPrivateJson<{ bytes?: unknown }>(path.join(this.dir, SEND_LIMIT_FILE));
    const bytes = read.ok ? read.value?.bytes : undefined;
    return typeof bytes === 'number' && bytes >= SEND_FLOOR_BYTES && bytes < TRANSCRIPT_SLICE_BYTES ? bytes : TRANSCRIPT_SLICE_BYTES;
  }

  /** A send of `bytes` timed out: the next carries a quarter as much, and never more than it would have. False where that leaves the limit as it was. */
  shrinkSend(bytes: number): boolean {
    const smaller = Math.max(SEND_FLOOR_BYTES, Math.floor(bytes / 4));
    if (bytes <= SEND_FLOOR_BYTES || smaller >= this.sendLimit()) return false;
    writePrivateFileAtomic(path.join(this.dir, SEND_LIMIT_FILE), JSON.stringify({ bytes: smaller }));
    return true;
  }

  /** A send of `bytes` arrived after `tookMs` of the `allowedMs` it had: one that filled half of what a send may carry doubles it, where twice as much would arrive in time too. */
  growSend(bytes: number, tookMs: number, allowedMs: number): void {
    const limit = this.sendLimit();
    if (limit === TRANSCRIPT_SLICE_BYTES || bytes * 2 < limit || tookMs * 3 > allowedMs) return;
    if (limit * 2 >= TRANSCRIPT_SLICE_BYTES) fs.rmSync(path.join(this.dir, SEND_LIMIT_FILE), { force: true });
    else writePrivateFileAtomic(path.join(this.dir, SEND_LIMIT_FILE), JSON.stringify({ bytes: limit * 2 }));
  }

  // ---------------------------------------------------------------------------
  // Refusal log
  // ---------------------------------------------------------------------------

  private refusedPath(): string {
    return path.join(this.dir, REFUSED_LOG_FILE);
  }

  /** Append one refusal; the log is truncated when it would grow past its cap. Never a payload. */
  appendRefused(entry: Omit<RefusedEntry, 'memberId'>): void {
    const file = this.refusedPath();
    ensurePrivateFile(file);
    const memberId = entry.sessionId === '' ? undefined : this.ownerOf(entry.sessionId);
    const line = memberMask(this.mycoHome)(JSON.stringify({
      eventId: entry.eventId, sessionId: entry.sessionId, kind: entry.kind, code: entry.code, reason: entry.reason, at: entry.at,
      ...(entry.serverCode === undefined ? {} : { serverCode: entry.serverCode }),
      ...(entry.held === undefined ? {} : { held: { retryAt: entry.held.retryAt } }),
      ...(memberId === undefined ? {} : { memberId }),
    })) + '\n';
    let size = 0;
    try { size = fs.statSync(file).size; } catch { /* created above */ }
    if (size + Buffer.byteLength(line) > REFUSED_LOG_MAX_BYTES) fs.writeFileSync(file, '', { mode: MEMBER_FILE_MODE });
    fs.appendFileSync(file, line, { mode: MEMBER_FILE_MODE });
  }

  // ---------------------------------------------------------------------------
  // Drain
  // ---------------------------------------------------------------------------

  protected assertDestination(): void {
    assertMemberPathContained(path.join(this.dir, ROUTING_FILE), this.mycoHome);
    const destination = readPrivateJson<MemberRoutingIdentity>(path.join(this.dir, ROUTING_FILE));
    if (!destination.ok || this.routing === null || !sameRoutingIdentity(memberRoutingIdentity(destination.value), this.routing)) throw new Error('Member spool destination is unavailable or mismatched');
  }

  retired(client: ServerClient): boolean {
    return this.routing !== null && resumeRetirement(this.routing, this.mycoHome, client.credentialSource === 'env' ? client.captureIdentity.tokenId! : undefined);
  }

  retireIfMissing(client: ServerClient, answer: Outcome, at: number, record?: Pick<MemberEnvelope, 'eventId' | 'sessionId' | 'kind'>): boolean {
    if (!this.routing || answer.class !== 'refused' || !answer.authenticatedMissing) return false;
    return retireProject(this.routing, { ...client.captureIdentity, mycoHome: this.mycoHome, at,
      onRetired: () => this.appendRefused({ eventId: record?.eventId ?? '', sessionId: record?.sessionId ?? '', kind: record?.kind ?? 'import.plan', code: answer.code, reason: answer.reason, at }) });
  }

  private isDestinationOf(client: ServerClient): boolean {
    return this.routing !== null && client.projectId !== undefined && sameRoutingIdentity(this.routing, { serverUrl: client.serverUrl, projectId: client.projectId });
  }

  /** Check the client of a request against the persisted spool identity; it throws where the client is another destination's. */
  assertProjectClient(client: ServerClient): void {
    this.assertDestination();
    if (!this.isDestinationOf(client)) {
      throw new Error('Member capture client does not match its buffered destination');
    }
    assertClientTokenPair(client, this.mycoHome);
  }

  /**
   * The sessions of `ids` that `client` may send anything of, asked before work on them begins; each request asks again
   * as it is sent (`ServerClient`). The client must be this spool's destination's, which throws where it is not, and the
   * session must not name another member. A session left out stays where it is.
   */
  sendable(client: ServerClient, ids: readonly string[]): string[] {
    this.assertProjectClient(client);
    const sender = this.senderOf(client);
    const recorded = recordedOwners(this.dir);
    return sender === undefined ? [] : ids.filter((id) => !waitsForAnother(this.ownerOf(id, recorded), sender));
  }

  /** Whether a request `client` is about to make may name all of `ids`: never one to another destination than theirs. */
  carries(client: ServerClient, ids: readonly string[]): boolean {
    const sender = this.isDestinationOf(client) ? this.senderOf(client) : undefined;
    return sender !== undefined && !ids.some((id) => waitsForAnother(this.ownerOf(id), sender));
  }

  /**
   * Who `client`'s own credential is: the member signed in while it is theirs, by its token or, once that was renewed,
   * by the member it was made for. With nobody signed in it is nobody known, so only a session that names nobody goes.
   * Undefined once another member is signed in in its place.
   */
  private senderOf(client: ServerClient): Login | undefined {
    if (client.credentialSource === 'env') return client.login;
    const signedIn = readDeploymentMembership(client.serverUrl, this.mycoHome);
    if (signedIn === null) return {};
    return client.tokenMatches(signedIn.token) || signedIn.memberId === client.login.memberId ? { memberId: signedIn.memberId } : undefined;
  }

  maySend(client: ServerClient, sessionId: string): boolean {
    return this.sendable(client, [sessionId]).length > 0;
  }

  /** Upload verified or repaired bytes; unavailable records receive their own bounded retry disposition. */
  private async uploadBlob(client: ServerClient, record: SpoolRecord, budget: HookBudget, now: () => number, uploaded: Map<string, string>): Promise<Outcome | 'missing' | 'unreadable'> {
    const source = record._blobSource!;
    // Plan text over the inline threshold travels only through this path.
    if (record.kind === 'plan') {
      const limit = planTextRefusal(source.size);
      if (limit) return { class: 'refused', ...limit };
    }
    if (uploaded.has(source.sha256)) return { class: 'acked', body: {} };
    const read = payloadDisposition(source, record._payloadRetry, now(), (bytes) => {
      const repaired = this.stagerFor(record.sessionId)(bytes, source.mediaType);
      source.path = repaired.path;
    });
    if (read.status === 'retry') { record._payloadRetry = read.retry; return 'unreadable'; }
    delete record._payloadRetry;
    if (read.status === 'missing') return 'missing';
    const outcome = await client.postBlob(read.bytes, source.sha256, source.mediaType, clippedRequestBudget(budget, now()), { spool: this, ids: [record.sessionId] });
    if (outcome.class === 'acked') uploaded.set(source.sha256, outcome.blobKey ?? source.sha256);
    return outcome;
  }

  /**
   * One drain pass over a session's spool under the session lease, in spool
   * order. The high-water advances on `acked` and on a refusal final for the
   * record. Any other refusal holds the record, and every record after it, for
   * a later pass: the pass ends `refused`, and the session's wait starts or
   * lengthens.
   */
  async drainSession(sessionId: string, client: ServerClient, budget: HookBudget, opts: DrainOptions = {}): Promise<DrainResult> {
    const now = opts.now ?? Date.now;
    const result: DrainResult = { sessionId, sent: 0, acked: 0, refused: 0, remaining: 0, endedBy: 'drained' };
    if (!this.maySend(client, sessionId)) return { ...result, skipped: 'another-member', remaining: this.depth(sessionId) };
    if (this.retired(client)) return { ...result, endedBy: 'retired', remaining: this.depth(sessionId) };
    if (!budget.drains) return { ...result, skipped: 'never-drains', remaining: this.depth(sessionId) };
    if (!this.shouldDial(now(), opts.force)) return { ...result, skipped: 'latched', remaining: this.depth(sessionId) };
    const wait = readSessionState(this.dir, sessionId).eventRetry;
    if (opts.honourRetry === true && wait?.localPayload !== true && retryWaiting(wait, now())) return { ...result, skipped: 'deferred', remaining: this.depth(sessionId) };
    const lease = this.acquireDrainLease(sessionId);
    if (!lease.acquired) return { ...result, skipped: 'lease', remaining: this.depth(sessionId) };

    try {
      const records = this.readRecords(sessionId);
      const rawLines = records.includes(null) ? fs.readFileSync(this.spoolFile(sessionId), 'utf8').split('\n').filter((line) => line.trim() !== '') : [];
      let i = readSessionState(this.dir, sessionId).highWater;
      await this.sealGitObservations(sessionId, records, i, budget, opts);
      const uploaded = new Map<string, string>();
      const retained: SpoolRecord[] = [];
      let contiguous = true;
      let sawUnauthorized = false;
      let retriedAfterUnauthorized = false;
      let activeClient = client;
      // How many records still reference each staged blob; the last one to be
      // drained releases the bytes. Without the count a repeat sha would be
      // unlinked under a record that has not been sent yet.
      const staged = new Map<string, number>();
      for (const record of records) {
        const source = blobSourceOf(record);
        if (source) staged.set(source.sha256, (staged.get(source.sha256) ?? 0) + 1);
      }
      const settled = now() - longestDeclaredHookTimeoutMs();
      const release = (record: SpoolRecord | null) => {
        const source = record?._blobSource;
        if (!source) return;
        const remaining = (staged.get(source.sha256) ?? 1) - 1;
        staged.set(source.sha256, remaining);
        // `staged` counts the records this pass read. A hook still running can
        // append another record naming the same bytes, so the count is a
        // floor, not the truth — bytes younger than the longest hook timeout
        // are left for the retention sweep, which runs once nobody can.
        if (remaining > 0) return;
        // Only bytes this spool staged: a source outside the session's staging dir belongs to someone else.
        const owned = path.dirname(path.resolve(source.path)) === path.resolve(this.blobsDirFor(sessionId));
        const pending = path.relative(path.join(memberRoot(this.mycoHome), 'pending'), source.path).split(path.sep);
        const pendingOwned = pending.length === 4 && /^[0-9a-f]{16,64}$/.test(pending[0]) && pending[1] === BLOBS_DIRNAME && pending[2] === sessionId && pending[3] === source.sha256;
        if (!owned && !pendingOwned) return;
        assertMemberPathContained(source.path, this.mycoHome);
        withFileLockSync(bufferLockPath(this.dir, sessionId), () => {
          try {
            if (fs.statSync(source.path).mtimeMs > settled) return;
            fs.unlinkSync(source.path);
          } catch { /* already gone */ }
        });
      };
      // A high-water past the held record ends the wait it set; one past a start settles the session's start.
      const persist = (highWater: number, acked?: boolean, passed?: SpoolRecord) => updateSessionState(this, sessionId, (s) => {
        if (contiguous) s.highWater = highWater;
        s.lastAccountedAt = now();
        if (passed?._legacyMigration === 1) recordMigrationSettledUnlocked(this.dir, sessionId, [passed.eventId]);
        if (acked) {
          s.lastAckAt = now();
          s.lastDeliveryAt = now();
        }
        if (passed?.kind === 'context.delivered') settlePromptRecall(s, passed.eventId);
        if (passed?.kind === 'session.start') s.startSettled = true;
        delete s.eventRetry;
      }, now());
      /**
       * Whether a refusal is final for `record`: its code or the server says so; or neither names
       * the cause and the holds before it were an unbroken run of such
       * refusals, begun at least `UNCLASSIFIED_REFUSAL_HOLD_MS` ago, whose own
       * wait has reached `REFUSAL_RETRY_MAX_MS`.
       */
      const unclassified = ({ code, final }: Refused): boolean => REFUSAL_SUBJECT[code] === 'unclassified' && final === undefined;
      const verdictOn = (refusal: Refused, missing: boolean): 'final' | 'held-too-long' | 'held' => {
        if (refusalPermanent(refusal) || (missing && refusal.code === 'blob_absent')) return 'final';
        if (!unclassified(refusal)) return 'held';
        const run = readSessionState(this.dir, sessionId).eventRetry?.unclassified;
        const heldTooLong = run !== undefined && run.backoffMs >= REFUSAL_RETRY_MAX_MS && now() - run.since >= UNCLASSIFIED_REFUSAL_HOLD_MS;
        return heldTooLong ? 'held-too-long' : 'held';
      };
      /** Keep the record at the high-water, and every record after it, for a later pass: the session's wait starts or lengthens. */
      const hold = (causeless: boolean) => deferAfterRefusal(this, sessionId, 'eventRetry', now(), { unclassified: causeless });
      /** Log a refusal of `record` and apply it: true when the pass moves past the record, false when the record is held. */
      const refuse = (record: SpoolRecord, refusal: Refused, missing = false): boolean => {
        const { code, serverCode, reason } = refusal;
        const verdict = verdictOn(refusal, missing);
        if (verdict === 'held') {
          const alreadyHeld = readSessionState(this.dir, sessionId).eventRetry !== undefined;
          const wait = hold(unclassified(refusal));
          if (!alreadyHeld) this.appendRefused({ eventId: record.eventId, sessionId, kind: record.kind, code, serverCode, reason, at: now(), held: { retryAt: wait.at } });
          stderr(`${record.kind} ${record.eventId} refused by the server (${code}): ${reason} — kept spooled with the session's later events, sent again later`);
          return false;
        }
        if (missing && code === 'blob_absent') {
          updateSessionState(this, sessionId, (state) => recordSessionLoss(state, record.eventId, 'payload', now()), now());
          stderr(`${record.kind} ${record.eventId}: confirmed payload loss — counted in member status`);
        }
        const logged = verdict === 'held-too-long' ? `refused for ${UNCLASSIFIED_REFUSAL_HOLD_HOURS} h: ${reason}` : reason;
        this.appendRefused({ eventId: record.eventId, sessionId, kind: record.kind, code, serverCode, reason: logged, at: now() });
        stderr(`${record.kind} ${record.eventId} refused (${code}): ${logged} — dropped`);
        result.refused += 1;
        i += 1;
        release(record);
        persist(i, false, record);
        return true;
      };

      pass: while (i < records.length) {
        if (!canStartRequest(budget, now())) { result.endedBy = 'budget'; break; }
        const record = records[i];
        if (record === null) {
          const key = sha256(rawLines[i] ?? '');
          updateSessionState(this, sessionId, (state) => recordSessionLoss(state, `damaged:${sessionId}:${key}`, 'record', now()), now());
          this.appendRefused({ eventId: '', sessionId, kind: '', code: 'refused', reason: 'unparsable spool line', at: now() });
          result.refused += 1;
          i += 1;
          persist(i);
          continue;
        }
        if (record._memberProtocol !== MEMBER_PROTOCOL) {
          stderr(`spool record ${record.eventId} was produced by member protocol ${record._memberProtocol}; this build speaks ${MEMBER_PROTOCOL} — not drained`);
          result.endedBy = 'protocol_mismatch';
          break;
        }
        if (this.retired(activeClient)) { result.endedBy = 'retired'; break; }
        let sourceMissing = false;
        if (record._blobSource) {
          const blobOutcome = await this.uploadBlob(activeClient, record, budget, now, uploaded);
          if (blobOutcome === 'unreadable') {
            retained.push(record);
            contiguous = false;
            i += 1;
            stderr(`${record.kind} ${record.eventId}: staged bytes unavailable — this record retries with backoff; later capture can deliver`);
            continue;
          } else if (blobOutcome === 'missing') {
            sourceMissing = true;
          } else if (blobOutcome.class === 'refused') {
            if (this.retireIfMissing(activeClient, blobOutcome, now(), record)) { result.endedBy = 'retired'; break; }
            // The record's bytes were refused: the refusal of the bytes is the record's.
            if (refuse(record, blobOutcome)) continue;
            result.endedBy = 'refused';
            break;
          } else if (blobOutcome.class === 'retry' && blobOutcome.timedOut && record._blobSource.size > SEND_FLOOR_BYTES) {
            hold(false);
            stderr(`${record.kind} ${record.eventId}: ${record._blobSource.size} bytes did not arrive in time — kept spooled with the session's later events, sent again later`);
            result.endedBy = 'oversize';
            break;
          } else if (blobOutcome.class !== 'acked') {
            result.endedBy = this.endPass(blobOutcome, now(), activeClient.login);
            break;
          }
        }
        if (record._blobSource && this.retired(activeClient)) { result.endedBy = 'retired'; break; }
        const wire = toWire(record);
        const key = record._blobSource && uploaded.get(record._blobSource.sha256);
        if (key && wire.payload.blob !== key) wire.payload = { ...wire.payload, blob: key };
        if (wire.kind === 'session.start' && !featureAdvertised({ serverUrl: activeClient.serverUrl, projectId: this.projectId }, this.mycoHome, PROJECT_NAME_FEATURE)) {
          const { projectName: _projectName, ...payload } = wire.payload;
          wire.payload = payload;
        }
        if (wire.kind === 'session.start' && !featureAdvertised({ serverUrl: activeClient.serverUrl, projectId: this.projectId }, this.mycoHome, LAUNCH_PARENT_FEATURE)) {
          const { launchParentSessionId: _launchParentSessionId, ...payload } = wire.payload;
          wire.payload = payload;
        }
        if (wire.kind === 'session.start' && !featureAdvertised({ serverUrl: activeClient.serverUrl, projectId: this.projectId }, this.mycoHome, STARTED_WITH_FEATURE)) {
          const { startedWith: _startedWith, ...payload } = wire.payload;
          wire.payload = payload;
        }
        // A session another member captured is not named to the Deployment as this one's parent.
        if (wire.kind === 'session.start') wire.payload = withoutOthersSessions(wire.payload, (id) => !this.carries(activeClient, [id]));
        if ((wire.kind === 'tool.use' || wire.kind === 'tool.failure')
          && !featureAdvertised({ serverUrl: activeClient.serverUrl, projectId: this.projectId }, this.mycoHome, TOOL_RESULT_REASON_FEATURE)) {
          const { resultReason: _resultReason, ...payload } = wire.payload;
          wire.payload = payload;
        }
        if (wire.kind === 'tool.use' && wire.payload.mycoResult !== undefined
          && !featureAdvertised({ serverUrl: activeClient.serverUrl, projectId: this.projectId }, this.mycoHome, MYCO_TOOL_RESULT_FEATURE)) {
          const { mycoResult: _mycoResult, ...payload } = wire.payload;
          wire.payload = payload;
        }
        const outcome = await activeClient.postEvent(wire, clippedRequestBudget(budget, now()), this);
        result.sent += 1;
        switch (outcome.class) {
          case 'acked':
            this.clearLatch();
            result.acked += 1;
            i += 1;
            release(record);
            persist(i, true, record);
            continue;
          case 'refused':
            if (this.retireIfMissing(activeClient, outcome, now(), record)) { result.endedBy = 'retired'; break pass; }
            if (refuse(record, outcome, sourceMissing)) continue;
            result.endedBy = 'refused';
            break pass;
          case 'reslice':
            stderr(`${record.kind} ${record.eventId} answered ${outcome.code} on the event spool — left spooled`);
            result.endedBy = outcome.class;
            break pass;
          case 'retry':
            if (outcome.anonymousLimited && sawUnauthorized) {
              result.endedBy = 'unauthorized';
              break pass;
            }
            result.endedBy = this.endPass(outcome, now(), activeClient.login);
            break pass;
          case 'unauthorized': {
            sawUnauthorized = true;
            if (!retriedAfterUnauthorized && opts.onUnauthorized && opts.clientFor) {
              retriedAfterUnauthorized = true;
              const fresh = await opts.onUnauthorized();
              if (fresh !== null) {
                activeClient = opts.clientFor(fresh);
                if (this.maySend(activeClient, sessionId)) continue;
              }
            }
            result.endedBy = this.endPass(outcome, now(), activeClient.login);
            break pass;
          }
          case 'deferred':
          case 'parked':
          case 'protocol':
          case 'route_missing':
          case 'slow':
            result.endedBy = this.endPass(outcome, now(), activeClient.login);
            break pass;
        }
      }

      if (retained.length > 0) {
        result.remaining = this.reconcileJournal(sessionId, (lines, state) => {
          const fresh = parseSpoolLines(lines.join('\n'));
          if (records.some((record, index) => record?.eventId !== fresh[index]?.eventId)) throw new Error('Journal changed during payload retry accounting');
          const retry = retained.map((record) => record._payloadRetry!).sort((a, b) => a.at - b.at)[0];
          if (result.endedBy !== 'refused') state.eventRetry = { at: retry.at, backoffMs: retry.backoffMs, localPayload: true };
          return [...retained.map((record) => JSON.stringify(record)), ...lines.slice(i)];
        }, now());
        if (result.endedBy === 'drained') result.endedBy = 'unreadable';
      } else if (i >= records.length && records.length > 0) {
        // Deleted once every record is acknowledged. A line this pass could not parse is already logged (`refused.jsonl`) below the mark, and pins nothing.
        const deleted = this.buffer(sessionId).deleteIfSync((fresh) => {
          if (fresh.length > i) return false;
          const state = readSessionStateUnlocked(this.dir, sessionId);
          state.highWater = 0;
          writeSessionStateUnlocked(this, sessionId, state, now());
          return true;
        }, { tolerate: (line) => line < i });
        if (!deleted) persist(i);
        result.remaining = Math.max(0, this.readRecords(sessionId).length - (deleted ? 0 : i));
      } else {
        result.remaining = records.length - i;
      }
      return result;
    } finally {
      lease.lock.release();
    }
  }

  /**
   * Side effects and the end class for an outcome that stops a pass — the one
   * place that decides what each outcome does (latch, diagnostic, neither).
   * Public because the transcript-segment path ends its own passes and must
   * not carry a second copy of the policy.
   *
   * Refusals are not here and belong to the caller: what a refusal does to a
   * pass depends on whether it is final for the record, and only the caller
   * holds the record whose id, kind and code `refused.jsonl` records. Every
   * caller that can be refused logs it. `sender` is who the request was sent as,
   * whoever has signed in since.
   */
  endPass(outcome: Outcome, now: number, sender: Login): DrainEnd {
    switch (outcome.class) {
      case 'parked':
        stderr('the Deployment refused capture for its write quota — capture stays spooled and ships once the Deployment is updated');
        return outcome.class;
      case 'retry':
        this.markOffline(now, sender, outcome.retryAfterMs, outcome.hold);
        return outcome.class;
      case 'slow':
        // A capped share ran out before the answer did. The server answered nothing wrong and may simply be busy,
        // so nothing latches: the next hook asks again.
        return outcome.class;
      case 'deferred':
        return outcome.class;
      case 'route_missing':
        stderr('server answered 401 with the protocol header on a capture route — contract bug; events stay spooled');
        this.markOffline(now, sender);
        return outcome.class;
      case 'unauthorized':
        stderr(`member token refused — events stay spooled; ${rejoinHint()}`);
        return outcome.class;
      case 'protocol':
        stderr(`server refuses member protocol ${MEMBER_PROTOCOL} (server_protocol=${outcome.serverProtocol ?? '?'}, min_compat_member_protocol=${outcome.minCompatMemberProtocol ?? '?'}) — upgrade myco; events stay spooled`);
        this.markOffline(now, sender);
        return outcome.class;
      case 'acked':
      case 'refused':
      case 'reslice':
        return outcome.class;
    }
  }
}
