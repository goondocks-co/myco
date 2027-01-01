/**
 * Capture held for a repository that has no project yet (#1547).
 *
 * The first hooks in a repository this machine joins by itself run before the join answers: the join runs apart from
 * them (`auto-join.ts`), so no hook waits on it. What those hooks capture is spooled under
 * `<MYCO_HOME>/member/pending/<deploymentKey>/<rootKey>/`, and moved into a project on that Deployment once the
 * repository joins, where the ordinary drain delivers it.
 *
 * A repository that never joins must not hold capture forever: a pending spool is bounded in records, and is discarded
 * once the Deployment has answered for `PENDING_TTL_MS` that the repository does not join. What nothing can ask it
 * about any more, its folder or its member's login gone, is discarded after `PENDING_UNASKED_TTL_MS`. Either end is
 * recorded beside the spool (`HeldEnd`), so the person is told, `myco member status` lists it, and the Deployment's
 * "Needs you" row says it.
 *
 * A session held here names the member who captured it. The join is asked by the folder, whoever is signed in, but an
 * answer is about the member it was given to: each member's sessions have clocks of their own (`PendingMeta.members`),
 * and those of a member who is not signed in are left alone here (`waiting-members.ts` ends them).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sha256 } from '../utils/sha256.js';
import { filesystemWitnesses, filesystemWitnessesCurrent, type FilesystemWitness } from '../utils/filesystem-proof.js';
import { canonicalRootIdentity, rootIdentityMayMatch } from '../utils/git-files.js';
import { pathWithin } from '../utils/path-within.js';
import { resolveMycoHome } from '../paths/home.js';
import type { OutboundEvent } from './envelope.js';
import { BLOBS_DIRNAME, MemberSpool, REFUSED_LOG_FILE, SPOOL_DIRNAME, toWire, type SessionEvents } from './spool.js';
import { deploymentKeyFor, deploymentUrl, readDeploymentMembership, readRegistryEntry, readRegistryEntryResult } from './registry.js';
import { memberRoutingIdentity, sameRoutingIdentity, type MemberRoutingIdentity } from './routing.js';
import { pointersOf, readSessionStateResult, replaceSessionState, sessionStatePath, type SessionState } from './session-state.js';
import { readSourceStateForMove, reconcileSessionState, type SourceSessionState } from './session-reconcile.js';
import { isProjectId } from './constants.js';
import { CaptureLossLedger, recordSessionLoss } from './capture-loss.js';
import { HELD_CAPTURE_TTL_MS, UNASKED_CAPTURE_TTL_DAYS } from '@goondocks/myco-shared/member-protocol';
import { LifecycleLock, withFileLockSync } from '../utils/lifecycle-lock.js';
import { assertMemberPathContained, ensureMemberDir, memberRoot, pathIsAbsent, readPrivateJson, writePrivateFileAtomic, reportSkippedPrivateFile } from './store.js';
import { admitMemberServerUrl } from './server-url.js';
import { recordedOwners, waitsForAnother, type Login, type Owner } from './session-owner.js';
import { adoptPendingTranscript } from './transcript-routing.js';
import { isRoutedSpoolNamespace } from './routing.js';
import { rootKeyMatches, rootKeyFor, rootKeysFor } from './auto-join.js';
import { fromAnother, keptForAnother, sameRemote, sendsTo, type HeldFrom } from './git-folders.js';

export const PENDING_DIRNAME = 'pending';
/** How long the Deployment answers that a repository does not join before its capture is discarded. */
export const PENDING_TTL_MS = HELD_CAPTURE_TTL_MS;
/** How long capture is kept that nothing can ask the Deployment about: its folder, or its member's login, is gone. */
export const PENDING_UNASKED_TTL_MS = UNASKED_CAPTURE_TTL_DAYS * 24 * 60 * 60 * 1000;
/** The most records one repository's pending spool holds, unless its join waits for an answer; a hook past it spools nothing more. */
export const PENDING_MAX_RECORDS = 2000;
const META_FILE = 'pending.json';
const ASSIGNMENT_FILE = 'assignment.json';
const ASSIGNMENT_MARKER_FILE = 'legacy-assignment.json';
/** How long after its Project was asked for the capture of a repository that is not in its folder now is asked about again. */
const AWAY_LOOK_MS = 60 * 60 * 1000;
/** The least a member's running join clock is written down for. */
const CLOCK_STEP_MS = 60 * 60 * 1000;
const META_VERSION = 2;
const ROOT_KEY = /^[0-9a-f]{16,64}$/;
const DEPLOYMENT_KEY = /^[0-9a-f]{16,64}$/;

/** What a pending spool says of itself: the repository it holds capture for, and when it began holding. */
export interface PendingMeta extends JoinClock {
  version: number;
  root: string;
  rootKey: string;
  serverUrl?: string;
  createdAt: number;
  /** The repository everything held came from. It names neither git folder nor remote where that may be more than one: whose Project it is, is then not known. */
  from?: HeldFrom;
  /** When its Project was last asked for with the repository not in its folder, and the token it was asked under. */
  looked?: { at: number; under?: string };
  generation?: string;
  /** The clocks of the sessions that name a member, by member; those on the record itself are for the sessions that name nobody. */
  members?: Record<string, JoinClock>;
}

/** A repository whose capture is held, and what its hook read of it as it began: the folder may be gone, or another's, by the time it appends. */
export interface HeldRepository { root: string; rootKey: string; serverUrl?: string; from?: HeldFrom }

/** What asking for a repository's join has come to, for one member's sessions or for those that name nobody. */
interface JoinClock {
  /** Since when the Deployment has been answering that the repository does not join. Absent until it has, and again from whatever keeps it from answering. */
  answeringSince?: number;
  /** How long it had answered so before that. */
  answeredMs?: number;
  /** Since when nothing could ask it, and the id of the token held when that was last found: another login may. */
  unaskedSince?: number;
  unaskedUnder?: string;
}

/** That a repository's capture is held no more: its spool reached the cap, or its capture outlived the TTL. */
export interface HeldEnd {
  version: number;
  root: string;
  rootKey: string;
  serverUrl?: string;
  held: 'full' | 'expired';
  at: number;
  /** The member whose capture it was: it says nothing of another's. */
  memberId?: string;
}

/** One repository's held capture, as a report reads it. */
export interface PendingSummary {
  rootKey: string;
  root: string;
  serverUrl?: string;
  assignedTo?: MemberRoutingIdentity;
  createdAt: number;
  /** When it is discarded unless the repository joins; null until the Deployment answers the join. */
  discardAfter: number | null;
  sessions: number;
  records: number;
}

interface LegacyAssignment extends MemberRoutingIdentity {
  rootKey: string;
  at: number;
}

/** Who is signed in at a server held capture waits for; null where nobody is. */
const loginAt = (serverUrl: string | undefined, mycoHome: string): Asker | null => serverUrl === undefined ? {} : readDeploymentMembership(serverUrl, mycoHome);

/** The spool in a repository's pending directory, asked for as `login`, or as whoever is signed in at its server. */
const heldSpool = (dir: string, serverUrl: string | undefined, mycoHome: string, opts: { initialize?: boolean; createReadLocks?: boolean; login?: Login } = { initialize: false }): MemberSpool =>
  new MemberSpool(null, { mycoHome, dir, signInAt: serverUrl, ...opts });

export function pendingRoot(mycoHome: string = resolveMycoHome()): string {
  return path.join(memberRoot(mycoHome), PENDING_DIRNAME);
}

function normalizedServerUrl(serverUrl: string): string {
  if (!admitMemberServerUrl(serverUrl)) throw new Error('Invalid pending Deployment URL');
  return deploymentUrl(serverUrl);
}

export function pendingDir(rootKey: string, mycoHome: string = resolveMycoHome(), serverUrl?: string): string {
  if (!ROOT_KEY.test(rootKey)) throw new Error(`pendingDir: ${rootKey} is not a repository key`);
  return serverUrl === undefined
    ? path.join(pendingRoot(mycoHome), rootKey)
    : path.join(pendingRoot(mycoHome), deploymentKeyFor(normalizedServerUrl(serverUrl)), rootKey);
}

/** Say that something held could not be read or written, and go on without it. */
function reportUnavailable(what: string, file: string, error: unknown): void {
  reportSkippedPrivateFile(what, file, { reason: 'unavailable', detail: error instanceof Error ? error.message : String(error) });
}

const writeRecord = (file: string, value: object): void => writePrivateFileAtomic(file, `${JSON.stringify(value)}\n`);

export const writeMeta = (dir: string, meta: PendingMeta): void => writeRecord(path.join(dir, META_FILE), meta);

function notADirectory(dir: string): never {
  throw new Error(`Pending capture directory unavailable: ${dir}`);
}

function unnamed(dir: string): never {
  throw new Error(`Pending capture metadata missing while capture remains held: ${dir}`);
}

function invalid(what: string, file: string): never {
  throw new Error(`${what} invalid: ${file}`);
}

/** What a file kept beside held capture holds; undefined where there is none. One that cannot be read is never taken for absent. */
function readRecord<T>(what: string, file: string): T | null | undefined {
  const read = readPrivateJson<T>(file);
  if (read.ok) return read.value;
  if (read.reason === 'missing') return undefined;
  throw new Error(`${what} unavailable (${read.reason}${read.detail ? `: ${read.detail}` : ''}): ${file}`);
}

function readMeta(dir: string): PendingMeta | null {
  const file = path.join(dir, META_FILE);
  const value = readRecord<PendingMeta>('Pending capture metadata', file);
  if (value === undefined) return null;
  if (value === null || typeof value.root !== 'string' || !ROOT_KEY.test(value.rootKey) || typeof value.createdAt !== 'number') return invalid('Pending capture metadata', file);
  if (value.version === 1 && value.serverUrl === undefined && path.basename(dir) === value.rootKey && path.basename(path.dirname(dir)) === PENDING_DIRNAME) return value;
  const valid = value.version === META_VERSION && typeof value.serverUrl === 'string'
    && path.basename(dir) === value.rootKey && path.basename(path.dirname(dir)) === deploymentKeyFor(value.serverUrl)
    && path.basename(path.dirname(path.dirname(dir))) === PENDING_DIRNAME
    && value.serverUrl === normalizedServerUrl(value.serverUrl);
  return valid ? value : invalid('Pending capture metadata', file);
}

function readDirectory(dir: string): string[] | null {
  try { return fs.readdirSync(dir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && pathIsAbsent(dir)) return null;
    throw error;
  }
}

function lstatEntry(file: string): fs.Stats | null {
  try { return fs.lstatSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && pathIsAbsent(file)) return null;
    throw error;
  }
}

function readLegacyAssignment(file: string): LegacyAssignment | null {
  const value = readRecord<LegacyAssignment>('Legacy pending assignment', file);
  if (value === undefined) return null;
  if (value === null || !ROOT_KEY.test(value.rootKey) || typeof value.at !== 'number'
    || typeof value.serverUrl !== 'string' || typeof value.projectId !== 'string') invalid('Legacy pending assignment', file);
  const route = memberRoutingIdentity(value);
  if (route.serverUrl !== value.serverUrl) invalid('Legacy pending assignment', file);
  return value;
}

function hasPendingCaptureAt(dir: string, mycoHome: string): boolean {
  assertMemberPathContained(dir, mycoHome);
  if (!pathIsAbsent(path.join(dir, META_FILE))) return true;
  try { return fs.readdirSync(dir).some((name) => name.endsWith('.jsonl') || name.endsWith('.state.json')); }
  catch { return !pathIsAbsent(dir); }
}

const endedPath = (rootKey: string, mycoHome: string, serverUrl?: string): string => `${pendingDir(rootKey, mycoHome, serverUrl)}.ended.json`;

/** Where the held capture of a repository ended for the login in use, or null while it is held or was never held. */
export function readHeldEnd(rootKey: string, mycoHome: string, serverUrl?: string): HeldEnd | null {
  const file = endedPath(rootKey, mycoHome, serverUrl);
  const value = readRecord<HeldEnd>('Pending capture end', file);
  if (value === undefined) return null;
  if (value === null || (value.held !== 'full' && value.held !== 'expired') || value.rootKey !== rootKey || typeof value.root !== 'string' || typeof value.at !== 'number'
    || value.version !== (serverUrl === undefined ? 1 : META_VERSION) || value.serverUrl !== (serverUrl === undefined ? undefined : normalizedServerUrl(serverUrl))) return invalid('Pending capture end', file);
  if (value.memberId !== undefined && waitsForAnother(value.memberId, loginAt(value.serverUrl, mycoHome))) return null;
  return value;
}

/** Record that a repository's capture is held no more, keeping the first such record until the capture is held again. */
function recordHeldEnd(repo: { root: string; rootKey: string; serverUrl?: string }, held: HeldEnd['held'], { memberId }: Login, mycoHome: string, now: number): void {
  if (readHeldEnd(repo.rootKey, mycoHome, repo.serverUrl)?.held === held) return;
  const file = endedPath(repo.rootKey, mycoHome, repo.serverUrl);
  ensureMemberDir(path.dirname(file), mycoHome);
  const end: HeldEnd = { version: repo.serverUrl === undefined ? 1 : META_VERSION, root: repo.root, rootKey: repo.rootKey,
    ...(repo.serverUrl === undefined ? {} : { serverUrl: normalizedServerUrl(repo.serverUrl) }), held, at: now, ...(memberId === undefined ? {} : { memberId }) };
  writeRecord(file, end);
}

function clearHeldEnd(rootKey: string, mycoHome: string, serverUrl?: string): void {
  fs.rmSync(endedPath(rootKey, mycoHome, serverUrl), { force: true });
}

/** Every repository whose held capture ended, most recent first. */
export function listHeldEnds(mycoHome: string): HeldEnd[] {
  return pendingLocations(mycoHome, true)
    .filter(({ rootKey, serverUrl, dir }) => dir === pendingDir(rootKey, mycoHome, serverUrl))
    .map(({ rootKey, serverUrl }) => readHeldEnd(rootKey, mycoHome, serverUrl))
    .filter((end): end is HeldEnd => end !== null).sort((a, b) => b.at - a.at);
}

/** Every place capture is held in, or with `ended` where a hold ended. A damaged record stops the list unless `unreadable` takes it. */
function pendingLocations(mycoHome: string, ended = false, forRoot?: string, unreadable?: (dir: string, error: unknown) => void): Array<{ rootKey: string; serverUrl?: string; dir: string }> {
  const root = pendingRoot(mycoHome);
  const names = readDirectory(root);
  if (names === null) return [];
  const suffix = ended ? '.ended.json' : '';
  const locations: Array<{ rootKey: string; serverUrl?: string; dir: string }> = [];
  for (const name of names) {
    const key = suffix ? name.endsWith(suffix) ? name.slice(0, -suffix.length) : '' : name;
    if (ended && ROOT_KEY.test(key)) {
      locations.push({ rootKey: key, dir: path.join(root, key) });
      continue;
    }
    if (!DEPLOYMENT_KEY.test(name)) continue;
    const directory = path.join(root, name);
    const parent = readPendingRoot(forRoot, name, directory, mycoHome, () => {
      const entry = lstatEntry(directory);
      if (entry !== null && !entry.isDirectory()) notADirectory(directory);
      return entry;
    });
    if (parent == null) continue;
    if (!ended && forRoot === undefined && readMeta(directory)?.version === 1) {
      locations.push({ rootKey: name, dir: directory });
      continue;
    }
    const nested = readPendingRoot(forRoot, name, directory, mycoHome, () => readDirectory(directory));
    if (nested == null) continue;
    let foundNested = false;
    for (const leaf of nested) {
      if (ended && !leaf.endsWith(suffix)) continue;
      const rootKey = suffix ? leaf.endsWith(suffix) ? leaf.slice(0, -suffix.length) : '' : leaf;
      if (!ROOT_KEY.test(rootKey)) continue;
      const file = path.join(directory, leaf);
      if (!ended) {
        const entry = readPendingRoot(forRoot, rootKey, file, mycoHome, () => {
          const current = lstatEntry(file);
          if (current !== null && !current.isDirectory()) notADirectory(file);
          return current;
        });
        if (entry == null) continue;
      }
      foundNested = true;
      if (ended) {
        const read = readPrivateJson<HeldEnd>(file);
        if (!read.ok) {
          if (read.reason === 'missing') continue;
          const error = new Error(`Pending capture end unavailable (${read.reason}${read.detail ? `: ${read.detail}` : ''}): ${file}`);
          if (forRoot === undefined) throw error;
          reportPendingRootFailure(forRoot, rootKey, null, file, mycoHome, error);
          continue;
        }
        const serverUrl = read.value?.serverUrl;
        if (typeof serverUrl !== 'string' || deploymentKeyFor(serverUrl) !== name || serverUrl !== normalizedServerUrl(serverUrl)) {
          const error = new Error(`Pending capture end invalid: ${file}`);
          if (forRoot === undefined) throw error;
          reportPendingRootFailure(forRoot, rootKey, typeof read.value?.root === 'string' ? read.value : null, file, mycoHome, error);
          continue;
        }
        locations.push({ rootKey, dir: path.join(directory, rootKey), serverUrl });
      } else {
        try {
          const meta = forRoot === undefined ? readMeta(file) : null;
          locations.push({ rootKey, dir: file, ...(meta === null ? {} : { serverUrl: meta.serverUrl }) });
        } catch (error) { if (unreadable === undefined) throw error; unreadable(file, error); }
      }
    }
    if (!ended && !foundNested && nested.some((leaf) => !leaf.endsWith('.ended.json'))) locations.push({ rootKey: name, dir: directory });
  }
  return locations;
}

function pendingPathsFor(rootKey: string, mycoHome: string): string[] {
  const root = pendingRoot(mycoHome);
  const names = readDirectory(root);
  if (names === null) return [];
  const dirs: string[] = [];
  const add = (dir: string): void => {
    const entry = lstatEntry(dir);
    if (entry === null) return;
    if (!entry.isDirectory()) notADirectory(dir);
    dirs.push(dir);
  };
  add(path.join(root, rootKey));
  for (const name of names) if (DEPLOYMENT_KEY.test(name)) {
    const parent = path.join(root, name);
    const entry = lstatEntry(parent);
    if (entry === null) continue;
    if (!entry.isDirectory()) notADirectory(parent);
    add(path.join(parent, rootKey));
  }
  return [...new Set(dirs)];
}

/**
 * The spool a repository's capture waits in, for a hook signed in as `login` to stage blobs and read session state
 * through; null where that member's capture is past the record cap, which is asked once for the whole hook. Nothing is written here: `appendPending` writes, under the repository's lock.
 */
export function pendingSpool(repo: HeldRepository, opts: { mycoHome: string; now: number; login: Login }): MemberSpool | null {
  // Stage and append use the same pinned destination even if the default changes between them.
  return withPendingLock(repo.rootKey, opts.mycoHome, () => {
    expireOne(repo.rootKey, { ...opts, serverUrl: repo.serverUrl });
    const { dir, meta } = ensurePendingMeta(repo, opts);
    const spool = heldSpool(dir, meta.serverUrl, opts.mycoHome, { login: opts.login });
    if (takesMore(meta, spool, opts.login)) return spool;
    recordHeldEnd(repo, 'full', opts.login, opts.mycoHome, opts.now);
    return null;
  });
}

/** What all of it is from, once capture `from` one more hook is held with what `was`. Another git folder is the same repository only where both name one remote. */
function heldTogether(was: PendingMeta['from'], from: HeldFrom | undefined): PendingMeta['from'] {
  return !from || !was ? was : was.id === from.id && was.id !== null || sameRemote(was.remote, from.remote) ? from : { id: null };
}

function ensurePendingMeta(repo: HeldRepository, opts: { mycoHome: string; now: number }): { dir: string; meta: PendingMeta } {
  const dir = pendingDir(repo.rootKey, opts.mycoHome, repo.serverUrl);
  ensureMemberDir(dir, opts.mycoHome);
  const held = readPrivateJson<PendingMeta>(path.join(dir, META_FILE));
  if (held.ok) {
    const meta = readMeta(dir);
    if (meta === null || canonicalRootIdentity(meta.root) !== canonicalRootIdentity(repo.root) || meta.rootKey !== repo.rootKey || meta.serverUrl !== (repo.serverUrl === undefined ? undefined : normalizedServerUrl(repo.serverUrl))) {
      throw new Error('Pending capture destination mismatch');
    }
    // One member's capture ended while another's stayed: this hook's is held again.
    if (readHeldEnd(repo.rootKey, opts.mycoHome, repo.serverUrl)?.held === 'expired') clearHeldEnd(repo.rootKey, opts.mycoHome, repo.serverUrl);
    const from = heldTogether(meta.from, repo.from);
    if (!isDeepStrictEqual(from, meta.from)) writeMeta(dir, { ...meta, from });
    return { dir, meta };
  }
  if (held.reason !== 'missing') throw new Error('Pending capture metadata is unreadable');
  const meta: PendingMeta = { version: repo.serverUrl === undefined ? 1 : META_VERSION, root: repo.root, rootKey: repo.rootKey,
    ...(repo.serverUrl === undefined ? {} : { serverUrl: normalizedServerUrl(repo.serverUrl) }), createdAt: opts.now, from: repo.from,
    generation: crypto.randomUUID() };
  writeMeta(dir, meta);
  clearHeldEnd(repo.rootKey, opts.mycoHome, repo.serverUrl);
  return { dir, meta };
}

/** Assign legacy held capture to one explicit Project route, leaving its original spool and receipt in place. */
export function assignLegacyPending(
  rootKey: string, route: MemberRoutingIdentity, opts: { mycoHome: string; now: number },
): boolean {
  const identity = memberRoutingIdentity(route);
  return withPendingLock(rootKey, opts.mycoHome, () => {
    const source = pendingDir(rootKey, opts.mycoHome);
    assertMemberPathContained(source, opts.mycoHome);
    const meta = readMeta(source);
    if (meta === null) {
      const entries = readDirectory(source);
      if (entries === null || entries.length === 0) return false;
      throw new Error(`Legacy pending capture metadata missing while capture remains held: ${source}`);
    }
    if (meta.version !== 1 || meta.rootKey !== rootKey) throw new Error('Legacy pending capture has no assignable source');
    const receiptFile = path.join(source, ASSIGNMENT_FILE);
    const receipt = readLegacyAssignment(receiptFile);
    if (receipt !== null) {
      if (receipt.rootKey !== rootKey || !sameRoutingIdentity(receipt, identity)) throw new Error('Legacy pending capture is assigned to another destination');
      return false;
    }

    const assigned: LegacyAssignment = { ...identity, rootKey, at: opts.now };
    const destination = pendingDir(rootKey, opts.mycoHome, identity.serverUrl);
    assertMemberPathContained(destination, opts.mycoHome);
    const markerFile = path.join(destination, ASSIGNMENT_MARKER_FILE);
    if (lstatEntry(destination) !== null) {
      const marker = readLegacyAssignment(markerFile);
      if (marker === null || marker.rootKey !== rootKey || !sameRoutingIdentity(marker, identity)) {
        throw new Error('Pending destination already holds unrelated capture');
      }
      const copied = readMeta(destination);
      if (copied === null || copied.root !== meta.root || copied.createdAt !== meta.createdAt) throw new Error('Pending assignment copy is incomplete');
    } else {
      const parent = path.dirname(destination);
      ensureMemberDir(parent, opts.mycoHome);
      const temporary = path.join(parent, `.assign-${rootKey}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
      try {
        fs.cpSync(source, temporary, { recursive: true, force: false, errorOnExist: true });
        const pinned: PendingMeta = { version: META_VERSION, root: meta.root, rootKey, serverUrl: identity.serverUrl, createdAt: meta.createdAt };
        writeMeta(temporary, pinned);
        writeRecord(path.join(temporary, ASSIGNMENT_MARKER_FILE), assigned);
        fs.renameSync(temporary, destination);
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    }
    writeRecord(receiptFile, assigned);
    return true;
  });
}

/**
 * When held capture is discarded: once the Deployment has answered for the TTL that the repository does not join,
 * whatever kept it from answering left out; or once nothing could ask it for `PENDING_UNASKED_TTL_MS`. Null until
 * either is known: a join that waits for its answer discards nothing.
 */
function discardAfter(meta: JoinClock): number | null {
  if (meta.answeringSince !== undefined) return meta.answeringSince + PENDING_TTL_MS - (meta.answeredMs ?? 0);
  return meta.unaskedSince === undefined ? null : meta.unaskedSince + PENDING_UNASKED_TTL_MS;
}

/** Who a join is asked as, or whose capture it is asked for: the member, since when they have been signed in, and the token they hold. */
type Asker = Login & { memberSince?: number; tokenId?: string };

/**
 * The clock a session's capture ends by: its member's own while they are signed in, else the one for sessions that name
 * nobody. A member's own counts nothing from before they signed in: nobody was there to be answered.
 */
function clockOf(meta: PendingMeta, memberId: Owner, login: Asker | null): JoinClock {
  if (typeof memberId !== 'string' || memberId !== login?.memberId) return meta;
  const own = meta.members?.[memberId] ?? {};
  const since = (at: number | undefined) => at === undefined ? undefined : Math.max(at, login.memberSince ?? at);
  return { ...own, answeringSince: since(own.answeringSince), unaskedSince: since(own.unaskedSince) };
}

const sessionsIn = (spool: MemberSpool): string[] => [...new Set([...spool.sessionIds(), ...spool.stateSessionIds()])];

/** The sessions held here that the login in use may send, each with when it is discarded unless the repository joins. */
function heldSessions(meta: PendingMeta, spool: MemberSpool): Map<string, number | null> {
  const login = spool.login;
  const recorded = recordedOwners(spool.dir);
  return new Map(sessionsIn(spool).flatMap((id) => {
    const memberId = spool.ownerOf(id, recorded);
    return waitsForAnother(memberId, login) ? [] : [[id, discardAfter(clockOf(meta, memberId, login))] as const];
  }));
}

const earliestEnd = (ends: Iterable<number | null>): number | null => {
  const known = [...ends].filter((end): end is number => end !== null);
  return known.length === 0 ? null : Math.min(...known);
};

/** What an attempt learned of a join: the Deployment answered that it does not join, it could not answer, or nothing could ask it. */
export type JoinEvidence = 'answered' | 'held' | 'unasked';

function clockAfter({ answeringSince, answeredMs = 0, unaskedSince }: JoinClock, evidence: JoinEvidence, unaskedUnder: string | undefined, now: number): JoinClock {
  if (evidence === 'answered') return { answeredMs, answeringSince: answeringSince ?? now };
  return { answeredMs: answeredMs + (answeringSince === undefined ? 0 : Math.max(0, now - answeringSince)),
    ...(evidence === 'unasked' ? { unaskedSince: unaskedSince ?? now, unaskedUnder } : {}) };
}

/**
 * Record with a repository's held capture what an attempt at its join learned, under each of the keys naming it: for the
 * member it was asked as, whoever has signed in since, and for the sessions that name nobody.
 */
export function recordJoinEvidence(rootKeys: readonly string[], serverUrl: string, evidence: JoinEvidence, asker: Asker | null, opts: { mycoHome: string; now: number }): void {
  for (const rootKey of rootKeys) {
    const dir = pendingDir(rootKey, opts.mycoHome, serverUrl);
    try {
      if (lstatEntry(dir) !== null) withPendingLock(rootKey, opts.mycoHome, () => {
        const meta = readMeta(dir);
        if (meta === null) return;
        const { answeringSince, answeredMs, unaskedSince, unaskedUnder, members, ...rest } = meta;
        const next: PendingMeta = { ...rest, ...clockAfter(meta, evidence, asker?.tokenId, opts.now),
          ...(asker?.memberId === undefined ? { members } : { members: { ...members, [asker.memberId]: clockAfter(clockOf(meta, asker.memberId, asker), evidence, asker.tokenId, opts.now) } }) };
        if (!isDeepStrictEqual(next, meta)) writeMeta(dir, next);
      });
    } catch (error) { reportUnavailable('held capture', dir, error); }
  }
}

/** A repository whose held capture no answer has decided on. */
export interface HeldJoin {
  root: string;
  rootKey: string;
  serverUrl: string;
  at: number;
  /** Nothing could ask the Deployment about it when it was last tried under the login that stands. */
  unasked: boolean;
  /** The repository is connected, and this was left behind. */
  connected: boolean;
  /** Of a repository that was in the folder before the one there now. */
  before: boolean;
  /** Its repository is not in its folder now, and the remote noted with it still tells its Project. */
  away: boolean;
  from?: HeldFrom;
  /** The sessions held here that the login in use may send, which is `memberId`'s. */
  sessions: string[];
  memberId?: string;
}

/** The remote of the one repository held capture came from; null where there is none, or more than one. */
export const noted = ({ from }: PendingMeta): string | null => from?.remote ?? null;

/** Whether the repository held capture came from is not in its folder now, which is gone, empty or another's, and its remote still tells its Project. */
const isAway = (meta: PendingMeta, mycoHome: string): boolean => noted(meta) !== null && (pathIsAbsent(path.join(meta.root, '.git')) || ofAnother(meta, mycoHome));

/** Run `fn` on what is held under one key while its repository is away, under the lock a hook appends under; null where it is not. */
export function withAway<T>({ rootKey, serverUrl }: Pick<HeldJoin, 'rootKey' | 'serverUrl'>, mycoHome: string, fn: (dir: string, meta: PendingMeta) => T): T | null {
  return withPendingLock(rootKey, mycoHome, () => {
    const dir = pendingDir(rootKey, mycoHome, serverUrl), meta = readMeta(dir);
    return meta !== null && isAway(meta, mycoHome) ? fn(dir, meta) : null;
  });
}

/** The repositories whose held capture still waits on their join, oldest first; expired capture is discarded on the way. */
export function listHeldJoins(opts: { mycoHome: string; now: number }): HeldJoin[] {
  const root = pendingRoot(opts.mycoHome);
  const waiting: HeldJoin[] = [];
  for (const parent of (readDirectory(root) ?? []).filter((name) => DEPLOYMENT_KEY.test(name)).map((name) => path.join(root, name))) {
    let keys: string[] = [];
    try { keys = (readDirectory(parent) ?? []).filter((name) => ROOT_KEY.test(name)); }
    catch (error) { reportUnavailable('held capture', parent, error); }
    for (const rootKey of keys) {
      const dir = path.join(parent, rootKey);
      try {
        withPendingLock(rootKey, opts.mycoHome, () => {
          if (expirePath(dir, opts) || !pathIsAbsent(path.join(dir, ASSIGNMENT_MARKER_FILE))) return;
          const meta = readMeta(dir);
          if (meta?.serverUrl === undefined) return;
          const connected = heldForConnected(meta, opts.mycoHome);
          const login = readDeploymentMembership(meta.serverUrl, opts.mycoHome);
          const clock = clockOf(meta, login?.memberId, login);
          const before = ofAnother(meta, opts.mycoHome);
          const away = login !== null && !connected && isAway(meta, opts.mycoHome);
          if (clock.answeringSince !== undefined && !connected && !away) return;
          // Whoever's capture waits, the folder's join is asked for as the member signed in now.
          const spool = heldSpool(dir, meta.serverUrl, opts.mycoHome);
          if (sessionsIn(spool).length === 0) return;
          waiting.push({ root: meta.root, rootKey, serverUrl: meta.serverUrl, at: meta.createdAt, unasked: away ? meta.looked !== undefined && meta.looked.under === login?.tokenId && opts.now - meta.looked.at < AWAY_LOOK_MS
            : clock.unaskedSince !== undefined && clock.unaskedUnder === login?.tokenId, away, connected, before, from: meta.from, sessions: [...heldSessions(meta, spool).keys()], memberId: login?.memberId });
        });
      } catch (error) { reportUnavailable('held capture', dir, error); }
    }
  }
  return waiting.sort((a, b) => a.at - b.at);
}

/** Whether any repository's join is still to ask about, for what is held for it. */
export const heldJoinsWait = (opts: { mycoHome: string; now: number }): boolean =>
  listHeldJoins(opts).some((held) => !held.unasked && !held.connected);

/** The sessions of `ids` that are not another member's than `login`'s. The record names another's, so none of theirs is opened. */
function notOthers(spool: MemberSpool, ids: readonly string[], login: Login | null): string[] {
  const recorded = recordedOwners(spool.dir);
  return ids.filter((id) => !waitsForAnother(recorded(id), login) && !waitsForAnother(spool.ownerOf(id, recorded), login));
}

/** Whether a pending spool takes another hook's records of `login`'s. */
function takesMore(meta: PendingMeta, spool: MemberSpool, login: Login): boolean {
  // The answer is asked first: counting reads every record held, and a hook in a long outage would pay for all of them.
  if (discardAfter(clockOf(meta, login.memberId, login)) === null) return true;
  return recordsIn(spool, notOthers(spool, spool.sessionIds(), login)) < PENDING_MAX_RECORDS;
}

function recordsIn(spool: MemberSpool, sessions: readonly string[]): number {
  return sessions.reduce((n, id) => n + spool.readRecords(id).length, 0);
}

/**
 * Hold a repository's lock while `fn` runs: the one lock a hook appending held capture and the join moving it take, so
 * every append lands either before the move, and moves with it, or after, and reads the connection the join wrote.
 */
export function withPendingLock<T>(rootKey: string, mycoHome: string, fn: () => T): T {
  if (!ROOT_KEY.test(rootKey)) throw new Error(`withPendingLock: ${rootKey} is not a repository key`);
  ensureMemberDir(pendingRoot(mycoHome), mycoHome);
  return withFileLockSync(path.join(pendingRoot(mycoHome), `.${rootKey}.lock`), fn);
}

/** A failed held move stays retryable while live capture continues. */
export function attemptHeldMigrationForCapture<T>(move: () => T): T | undefined {
  try { return move(); }
  catch (err) { process.stderr.write(`[myco] member: held migration failed (${(err as Error).message}) — held capture retained for retry\n`); }
}

/** A joined repository sends new capture to its live spool even while an older held journal waits for recovery. Not that of a hook which began in the repository before it. */
function connectedSpool(repo: HeldRepository, opts: { mycoHome: string; login: Login }): MemberSpool | null {
  const entry = readRegistryEntry(repo.root, opts.mycoHome);
  if (entry === null || repo.serverUrl === undefined || deploymentUrl(entry.serverUrl) !== normalizedServerUrl(repo.serverUrl) || !sendsTo(repo.from, entry.projectId, opts.mycoHome)) return null;
  return new MemberSpool(entry, { mycoHome: opts.mycoHome, login: opts.login });
}

function appendJoined(repo: HeldRepository, opts: { mycoHome: string; login: Login }, append: (spool: MemberSpool) => void): boolean {
  const project = connectedSpool(repo, opts);
  if (project === null) return false;
  append(project);
  return true;
}

/**
 * Append a hook's capture for a repository that had no connection when the hook began: into the pending spool, or,
 * where the join connected the repository meanwhile, into the project's own spool. It is `login`'s, the one the hook
 * began under, whoever has signed in since; the hook was let in by `pendingSpool`. Where the capture lands.
 */
export function appendPending(
  repo: HeldRepository, sessionId: string, events: SessionEvents, record: ((state: SessionState) => void) | undefined,
  opts: { mycoHome: string; now: number; login: Login; afterAppend?: (destination: MemberSpool) => void },
): 'pending' | 'project' {
  const write = (spool: MemberSpool) => {
    spool.captureAs(opts.login).appendAndRecord(sessionId, events, record, opts.now);
    opts.afterAppend?.(spool);
  };
  if (appendJoined(repo, opts, write)) return 'project';
  return withPendingLock(repo.rootKey, opts.mycoHome, () => {
    if (appendJoined(repo, opts, write)) return 'project';
    const { dir, meta } = ensurePendingMeta(repo, opts);
    write(heldSpool(dir, meta.serverUrl, opts.mycoHome, { login: opts.login }));
    return 'pending';
  });
}

/**
 * Discard a repository's held capture once its time is over (`discardAfter`), and the leftovers of one already
 * moved (blobs a hook staged as the move ran) once they are as old. Whether anything was discarded.
 */
export function expirePending(rootKey: string, opts: { mycoHome: string; now: number; serverUrl?: string }): boolean {
  return withPendingLock(rootKey, opts.mycoHome, () => {
    if (opts.serverUrl === undefined) {
      return pendingPathsFor(rootKey, opts.mycoHome).map((dir) => expirePath(dir, opts)).some(Boolean);
    }
    return expireOne(rootKey, opts);
  });
}

function expireOne(rootKey: string, opts: { mycoHome: string; now: number; serverUrl?: string }): boolean {
  return expirePath(pendingDir(rootKey, opts.mycoHome, opts.serverUrl), opts);
}

/** Whether a Deployment has been answering about what is held here, for whoever is signed in or for what names nobody. */
const answeredFor = (meta: PendingMeta, mycoHome: string): boolean => {
  const login = loginAt(meta.serverUrl, mycoHome);
  return [meta, clockOf(meta, login?.memberId, login)].some((clock) => clock.answeringSince !== undefined);
};

function expirePath(dir: string, opts: { mycoHome: string; now: number }): boolean {
  assertMemberPathContained(dir, opts.mycoHome);
  // A repository-only legacy directory names no provable Deployment and remains held until explicit disposal.
  if (path.dirname(dir) === pendingRoot(opts.mycoHome)) return false;
  if (readLegacyAssignment(path.join(dir, ASSIGNMENT_MARKER_FILE)) !== null) return false;
  const meta = readMeta(dir);
  // What was answered while it was in its folder ends nothing: with it away, its remote is asked about first.
  if (meta !== null) return !(answeredFor(meta, opts.mycoHome) && isAway(meta, opts.mycoHome)) && expireHeld(dir, meta, opts);
  if (hasPendingCaptureAt(dir, opts.mycoHome)) return false;
  const entries = readDirectory(dir);
  if (entries === null) return false;
  if (entries.some((entry) => entry !== BLOBS_DIRNAME)) unnamed(dir);
  const stat = lstatEntry(dir);
  if (stat === null || opts.now < stat.mtimeMs + PENDING_TTL_MS) return false;
  if (liveReferencesPending(dir, opts.mycoHome)) return false;
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

/** Discard the sessions the login in use may send whose time is over; with nothing else held there, the whole directory. */
function expireHeld(dir: string, meta: PendingMeta, opts: { mycoHome: string; now: number }): boolean {
  const login = loginAt(meta.serverUrl, opts.mycoHome);
  const over = (clock: JoinClock): boolean => {
    const at = discardAfter(clock);
    return at !== null && opts.now >= at && (clock.unaskedSince !== undefined || !heldForConnected(meta, opts.mycoHome));
  };
  const own = clockOf(meta, login?.memberId, login);
  if (!over(meta) && !over(own)) {
    // What a member's clock has run is written down while they are here to run it, so only the last of it is lost if someone else signs in.
    if (login?.memberId !== undefined && own.answeringSince !== undefined && opts.now - own.answeringSince >= CLOCK_STEP_MS) {
      const counted = { ...own, answeredMs: (own.answeredMs ?? 0) + opts.now - own.answeringSince, answeringSince: opts.now };
      writeMeta(dir, { ...meta, members: { ...meta.members, [login.memberId]: counted } });
    }
    return false;
  }
  const spool = heldSpool(dir, meta.serverUrl, opts.mycoHome);
  const ended = (memberId: Owner): boolean => !waitsForAnother(memberId, login) && over(clockOf(meta, memberId, login));
  const sessions = sessionsIn(spool);
  const recorded = recordedOwners(dir);
  const due = notOthers(spool, sessions, login).filter((id) => ended(spool.ownerOf(id, recorded)));
  if (due.length === 0 && sessions.length > 0) return false;
  if (liveReferencesPending(dir, opts.mycoHome)) return false;
  if (due.length === sessions.length) fs.rmSync(dir, { recursive: true, force: true });
  else {
    if (!due.map((id) => spool.discardSession(id, ended)).every(Boolean)) return false;
    // What is held from here on is held anew: the clocks that ended this capture do not end the next.
    const { answeringSince, answeredMs, unaskedSince, unaskedUnder, members, ...rest } = meta;
    const others = Object.fromEntries(Object.entries(members ?? {}).filter(([memberId, clock]) => memberId !== login?.memberId || !over(clock)));
    const kept: PendingMeta = { ...rest, ...(over(meta) ? {} : { answeringSince, answeredMs, unaskedSince, unaskedUnder }), members: others };
    writeMeta(dir, kept);
  }
  recordHeldEnd(meta, 'expired', { memberId: login?.memberId }, opts.mycoHome, opts.now);
  return true;
}

/** Every place capture is held for a server; `discard` removes the sessions `over` holds of, and answers how many. */
export function heldPlaces(mycoHome: string): Array<{ serverUrl: string; spool: MemberSpool; sessions: () => string[]; discard: (over: (memberId: Owner) => boolean) => number }> {
  const skipped = (dir: string, error: unknown): void => reportUnavailable('held capture', dir, error);
  return pendingLocations(mycoHome, false, undefined, skipped).flatMap(({ rootKey, serverUrl, dir }) => {
    if (serverUrl === undefined) return [];
    const spool = heldSpool(dir, serverUrl, mycoHome, { initialize: false, createReadLocks: false });
    return [{ serverUrl, spool, sessions: () => sessionsIn(spool), discard: (over) => withPendingLock(rootKey, mycoHome, () => {
      if (liveReferencesPending(dir, mycoHome)) return 0;
      const removed = sessionsIn(spool).filter((id) => over(spool.ownerOf(id)) && spool.discardSession(id, over)).length;
      if (removed > 0 && sessionsIn(spool).length === 0) fs.rmSync(dir, { recursive: true, force: true });
      return removed;
    }) }];
  });
}

/** Keep pending staged bytes while any live journal still needs them. */
function liveReferencesPending(pendingPath: string, mycoHome: string): boolean {
  const sourceDir = path.resolve(pendingPath, BLOBS_DIRNAME);
  const spoolRoot = path.join(memberRoot(mycoHome), SPOOL_DIRNAME);
  let names: string[];
  try { names = fs.readdirSync(spoolRoot); }
  catch { return !pathIsAbsent(spoolRoot); }
  const spoolDirs: string[] = [];
  for (const name of names) {
    const child = path.join(spoolRoot, name);
    if (isRoutedSpoolNamespace(name)) {
      assertMemberPathContained(child, mycoHome);
      try { spoolDirs.push(...fs.readdirSync(child).filter(isProjectId).map((projectId) => path.join(child, projectId))); }
      catch { return true; }
    } else if (isProjectId(name)) spoolDirs.push(child);
  }
  for (const dir of spoolDirs) {
    assertMemberPathContained(dir, mycoHome);
    const live = new MemberSpool(null, { mycoHome, dir, initialize: false });
    let sessions: string[];
    try { sessions = fs.readdirSync(live.dir).filter((name) => name.endsWith('.jsonl') && name !== REFUSED_LOG_FILE).map((name) => name.slice(0, -'.jsonl'.length)); }
    catch { if (pathIsAbsent(live.dir)) continue; return true; }
    for (const sessionId of sessions) {
      const journal = live.readRecordsOrNull(sessionId);
      if (!journal.readable) return true;
      const ack = readSessionStateResult(live.dir, sessionId);
      if (!ack.ok && ack.reason !== 'missing') return true;
      const first = ack.ok ? ack.state.highWater : 0;
      for (const record of journal.records.slice(first)) {
        const file = record?._blobSource?.path;
        if (file !== undefined) {
          if (pathWithin(sourceDir, path.resolve(file)) !== null) return true;
        }
      }
    }
  }
  return false;
}

/** Discard everything held for a repository, under its lock: `myco member leave` opted it out. */
export function discardPending(rootKey: string, mycoHome: string): void {
  withPendingLock(rootKey, mycoHome, () => {
    for (const dir of pendingPathsFor(rootKey, mycoHome)) {
      assertMemberPathContained(dir, mycoHome);
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const root = pendingRoot(mycoHome);
    fs.rmSync(endedPath(rootKey, mycoHome), { force: true });
    for (const name of fs.readdirSync(root)) if (DEPLOYMENT_KEY.test(name)) {
      const parent = path.join(root, name);
      const entry = lstatEntry(parent);
      if (entry === null) continue;
      if (!entry.isDirectory()) notADirectory(parent);
      const file = path.join(parent, `${rootKey}.ended.json`);
      assertMemberPathContained(file, mycoHome);
      fs.rmSync(file, { force: true });
    }
  });
}

/** Discard held capture and end notices for validated aliases of a repository on every Deployment. */
export function discardPendingForRoot(root: string, mycoHome: string, absent?: { identity: string; keys: readonly string[] }): void {
  const locations = [...pendingLocations(mycoHome, false, root).map(location => ({ ...location, ended: false })),
    ...pendingLocations(mycoHome, true, root).map(location => ({ ...location, ended: true }))];
  for (const location of locations) withPendingLock(location.rootKey, mycoHome, () => {
    let meta: Pick<PendingMeta, 'root'> | null = null;
    try {
      assertMemberPathContained(location.dir, mycoHome);
      meta = location.ended ? readHeldEnd(location.rootKey, mycoHome, location.serverUrl) : pendingMetaWithCapture(location.dir, mycoHome);
      const keyMatches = absent?.keys.includes(location.rootKey) ?? rootKeyMatches(location.rootKey, root, mycoHome);
      if (meta === null) {
        if (keyMatches && !location.ended) discardDirectory(location.dir);
        return;
      }
      const matches = pendingNamesRoot(root, location.rootKey, meta, location.dir, mycoHome, absent?.identity, keyMatches);
      if (!matches) return;
      if (location.ended) fs.rmSync(endedPath(location.rootKey, mycoHome, location.serverUrl), { force: true });
      else discardDirectory(location.dir);
    } catch (error) { reportPendingRootFailure(root, location.rootKey, meta, location.dir, mycoHome, error); }
  });

  function discardDirectory(dir: string): void {
    // The person leaving speaks for their own capture, not for that of another who uses this computer.
    const spool = heldSpool(dir, readMeta(dir)?.serverUrl, mycoHome);
    const waits = spool.waiting();
    const mine = sessionsIn(spool).filter((id) => !waits(id));
    // What a project's journal still sends from here stays, whoever leaves.
    const sending = liveReferencesPending(dir, mycoHome);
    if (mine.length < sessionsIn(spool).length) for (const id of mine) spool.discardSession(id, (memberId) => !waitsForAnother(memberId, spool.login), sending);
    else if (sending) clearPendingFilesExceptBlobs(dir);
    else fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Every repository whose capture is waiting, oldest first; expired ones are discarded on the way. */
export function listPending(opts: { mycoHome: string; now: number }): PendingSummary[] {
  const found: PendingSummary[] = [];
  for (const { rootKey, serverUrl, dir } of pendingLocations(opts.mycoHome)) {
    withPendingLock(rootKey, opts.mycoHome, () => {
      if (expirePath(dir, opts)) return;
      const meta = pendingMetaWithCapture(dir, opts.mycoHome);
      if (meta === null) return;
      const spool = heldSpool(dir, meta.serverUrl, opts.mycoHome);
      const ends = heldSessions(meta, spool);
      if (ends.size < sessionsIn(spool).length && ends.size === 0) return;
      const journals = new Set(spool.sessionIds());
      const sessions = [...ends.keys()].filter((id) => journals.has(id));
      const assigned = serverUrl === undefined ? readLegacyAssignment(path.join(dir, ASSIGNMENT_FILE)) : null;
      found.push({ rootKey, root: meta.root, ...(serverUrl === undefined ? {} : { serverUrl }), createdAt: meta.createdAt, discardAfter: ends.size === 0 ? discardAfter(meta) : earliestEnd(ends.values()),
        ...(assigned === null ? {} : { assignedTo: { serverUrl: assigned.serverUrl, projectId: assigned.projectId } }),
        sessions: sessions.length, records: recordsIn(spool, sessions) });
    });
  }
  return found.sort((a, b) => a.createdAt - b.createdAt);
}

function pendingMetaWithCapture(dir: string, mycoHome: string): PendingMeta | null {
  const meta = readMeta(dir);
  if (meta !== null) return meta;
  const entries = readDirectory(dir);
  if (entries === null || (entries.includes(BLOBS_DIRNAME) || path.dirname(dir) !== pendingRoot(mycoHome))
    && entries.every(entry => entry === BLOBS_DIRNAME)) return null;
  return unnamed(dir);
}

/** One repository's capture held for a Deployment, under every key naming it. */
export interface HeldCapture extends Pick<PendingSummary, 'root' | 'sessions' | 'discardAfter'> {
  serverUrl: string;
  /** The remote of its repository, where that is not in its folder now. */
  away: string | null;
  rootKeys: string[];
  /** The hold is at its cap: what agents do there now is kept nowhere. */
  full: boolean;
}

/** Held capture is observed without expiring it or creating locks. */
export function heldCaptureSessionsForRoot(root: string, mycoHome: string): number {
  const sessions = new Set<string>();
  for (const { rootKey, dir } of pendingLocations(mycoHome, false, root)) {
    let meta: PendingMeta | null = null;
    try {
      assertMemberPathContained(dir, mycoHome);
      meta = pendingMetaWithCapture(dir, mycoHome);
      if (meta === null || !pendingNamesRoot(root, rootKey, meta, dir, mycoHome)) continue;
      for (const session of heldSessions(meta, observed(dir, meta, mycoHome)).keys()) sessions.add(session);
    } catch (error) {
      reportPendingRootFailure(root, rootKey, meta, dir, mycoHome, error);
    }
  }
  return sessions.size;
}

const observed = (dir: string, meta: PendingMeta, mycoHome: string): MemberSpool =>
  heldSpool(dir, meta.serverUrl, mycoHome, { initialize: false, createReadLocks: false });

/**
 * Everything this machine holds for a repository that has not joined, and the login in use may send, read from the held capture itself, so nothing
 * held goes untold for want of a record beside it. Nothing expires and no lock is made; what can't be read is told apart
 * from the rest. The first end is the oldest capture's.
 */
export function observeHeldCapture(mycoHome: string, serverUrl?: string): { held: HeldCapture[]; unreadable: Array<{ dir: string; reason: string }> } {
  const held = new Map<string, HeldCapture & { ids: Set<string> }>();
  const unreadable: Array<{ dir: string; reason: string }> = [];
  const only = serverUrl === undefined ? undefined : normalizedServerUrl(serverUrl);
  const unread = (dir: string, error: unknown): void => {
    if (only === undefined || path.basename(path.dirname(dir)) === deploymentKeyFor(only) || dir === pendingRoot(mycoHome)) unreadable.push({ dir, reason: error instanceof Error ? error.message : String(error) });
  };
  let places: ReturnType<typeof pendingLocations> = [];
  try { places = pendingLocations(mycoHome, false, undefined, unread); } catch (error) { unread(pendingRoot(mycoHome), error); }
  for (const { rootKey, serverUrl: owner, dir } of places) {
    if (owner !== undefined && only !== undefined && owner !== only) continue;
    try {
      assertMemberPathContained(dir, mycoHome);
      // Capture held with nothing beside it saying what it is for is refused here, and told as unreadable.
      const meta = pendingMetaWithCapture(dir, mycoHome);
      if (meta === null || owner === undefined) continue;
      const sessions = heldSessions(meta, observed(dir, meta, mycoHome));
      if (sessions.size === 0) continue;
      const away = isAway(meta, mycoHome) ? noted(meta) : null;
      const key = `${owner}\0${canonicalRootIdentity(meta.root)}\0${away ?? ''}`, end = earliestEnd(sessions.values());
      const same = held.get(key) ?? { root: meta.root, serverUrl: owner, away, rootKeys: [], full: false, sessions: 0, discardAfter: null, ids: new Set<string>() };
      for (const session of sessions.keys()) same.ids.add(session);
      held.set(key, { ...same, rootKeys: [...same.rootKeys, rootKey], sessions: same.ids.size,
        full: same.full || readHeldEnd(rootKey, mycoHome, owner)?.held === 'full',
        discardAfter: end === null ? same.discardAfter : Math.min(end, same.discardAfter ?? Infinity) });
    } catch (error) { unread(dir, error); }
  }
  return { held: [...held.values()].map(({ ids: _, ...one }) => one), unreadable };
}

/** Whether the repository this was held for is connected, so that its project takes it: not one that was moved to its folder since. */
const heldForConnected = (meta: PendingMeta, mycoHome: string): boolean =>
  readRegistryEntryResult(meta.root, mycoHome).status !== 'missing' && !ofAnother(meta, mycoHome);

/** Whether this was held for another repository than the one in its folder now. */
const ofAnother = (meta: PendingMeta, mycoHome: string): boolean => fromAnother(meta.from, meta.root) || keptForAnother(meta.root, meta.createdAt, mycoHome);

/** Whether what waits for the folder at `root`, on any Deployment, is of a repository that was there before the one there now. */
export function heldForEarlier(root: string, mycoHome: string): boolean {
  try { return pendingPathsFor(rootKeyFor(root, mycoHome), mycoHome).some((dir) => fromAnother(readMeta(dir)?.from, root)); }
  catch { return false; /* what cannot be read is reported by whoever needs it, and capture goes on */ }
}

/** Whether what is held here is of the repository at `root`, and not of one that was there before it. */
function pendingNamesRoot(root: string, rootKey: string, meta: Pick<PendingMeta, 'root'> & { createdAt?: number }, dir: string, mycoHome: string,
  identity = canonicalRootIdentity(root), keyMatches = rootKeyMatches(rootKey, root, mycoHome)): boolean {
  const matches = canonicalRootIdentity(meta.root) === identity;
  if (matches && meta.createdAt !== undefined && keptForAnother(root, meta.createdAt, mycoHome)) return false;
  if ((matches && !rootKeyMatches(rootKey, meta.root, mycoHome)) || (!matches && keyMatches)) {
    throw new Error(`Pending capture identity unavailable; held capture kept for review: ${dir}`);
  }
  return matches;
}

function readPendingRoot<T>(root: string | undefined, rootKey: string, dir: string, home: string, read: () => T): T | undefined {
  try { return read(); } catch (error) { reportPendingRootFailure(root, rootKey, null, dir, home, error); return undefined; }
}

function reportPendingRootFailure(root: string | undefined, rootKey: string, meta: Pick<PendingMeta, 'root'> | null, dir: string, home: string, error: unknown): void {
  if (root === undefined || rootKeyMatches(rootKey, root, home) || (meta !== null && rootIdentityMayMatch(meta.root, canonicalRootIdentity(root), root))) throw error;
  reportUnavailable('held capture', dir, error);
}

export function withPendingForRoot<T>(root: string, serverUrl: string, mycoHome: string, fn: (rootKey: string, dir: string, meta: PendingMeta) => T, locked = true, keys?: readonly string[]): T[] {
  const server = normalizedServerUrl(serverUrl);
  const parent = path.join(pendingRoot(mycoHome), deploymentKeyFor(server));
  assertMemberPathContained(parent, mycoHome);
  const names = keys ?? readDirectory(parent) ?? [];
  return names.filter(name => ROOT_KEY.test(name)).flatMap(rootKey => {
    const dir = pendingDir(rootKey, mycoHome, server);
    let taken: ReturnType<typeof LifecycleLock.acquire> | null = null;
    let meta: PendingMeta | null = null;
    try {
      assertMemberPathContained(dir, mycoHome);
      const entry = lstatEntry(dir);
      if (entry === null) return [];
      if (!entry.isDirectory()) notADirectory(dir);
      taken = locked ? LifecycleLock.acquire(path.join(pendingRoot(mycoHome), '.' + rootKey + '.lock'), { command: 'myco member held migration' }) : null;
      if (taken !== null && !taken.acquired) return [];
      meta = pendingMetaWithCapture(dir, mycoHome);
      if (meta === null) return [];
      if (meta.serverUrl !== server) throw new Error('Pending capture destination mismatch: ' + dir);
      return pendingNamesRoot(root, rootKey, meta, dir, mycoHome) ? [fn(rootKey, dir, meta)] : [];
    } catch (error) {
      reportPendingRootFailure(root, rootKey, meta, dir, mycoHome, error);
      return [];
    } finally { if (taken?.acquired) taken.lock.release(); }
  });
}

function destinationOf(into: MemberSpool): MemberRoutingIdentity {
  if (into.routing === null) throw new Error('Pending capture requires a destination');
  return into.routing;
}

const outOfTime = ({ deadline }: { deadline?: number }): boolean => deadline !== undefined && Date.now() >= deadline;

/** Replay all held keys naming this repository on its pinned Deployment. What came from a repository that does not send there stays. */
export function flushPendingForRoot(root: string, into: MemberSpool, opts: { mycoHome: string; now: number; deadline?: number }): number {
  if (outOfTime(opts)) return 0;
  const { serverUrl, projectId } = destinationOf(into);
  return withPendingForRoot(root, serverUrl, opts.mycoHome, (rootKey, _dir, { from }) =>
    outOfTime(opts) || !sendsTo(from, projectId, opts.mycoHome) ? 0 : moveHeld(rootKey, into, opts)).reduce((sum, count) => sum + count, 0);
}

interface HeldIdentityProof {
  version: number;
  stamp: string;
  aliases: Record<string, string[]>;
  witnesses: FilesystemWitness[];
}

function pendingDirectoryStamp(parent: string): string | null {
  try {
    const stat = fs.lstatSync(parent, { bigint: true });
    if (!stat.isDirectory()) notADirectory(parent);
    return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && pathIsAbsent(parent)) return null;
    throw error;
  }
}

/** Validated metadata aliases survive fresh hooks; changed metadata or topology invalidates the derived proof. */
export function heldKeysForRoot(root: string, at: string, home: string): string[] {
  const serverUrl = normalizedServerUrl(at);
  const parent = path.join(pendingRoot(home), deploymentKeyFor(serverUrl));
  assertMemberPathContained(parent, home);
  const stamp = pendingDirectoryStamp(parent);
  if (stamp === null) return [];
  const keys = rootKeysFor(root, home);
  const identity = canonicalRootIdentity(root);
  const proofFile = path.join(memberRoot(home), 'pending-identities', deploymentKeyFor(serverUrl));
  assertMemberPathContained(proofFile, home);
  const proof = readPrivateJson<HeldIdentityProof>(proofFile);
  if (proof.ok && proof.value?.version === 1 && proof.value.stamp === stamp && Array.isArray(proof.value.witnesses)
    && proof.value.aliases !== null && typeof proof.value.aliases === 'object' && !Array.isArray(proof.value.aliases)
    && Object.values(proof.value.aliases).every(value => Array.isArray(value) && value.every(key => typeof key === 'string' && ROOT_KEY.test(key)))
    && filesystemWitnessesCurrent(proof.value.witnesses) && pendingDirectoryStamp(parent) === stamp) {
    return [...new Set([...keys, ...(proof.value.aliases[identity] ?? [])])];
  }
  let complete = true;
  const aliases: Record<string, string[]> = {};
  const witnesses: FilesystemWitness[] = [];
  const metas: PendingMeta[] = [];
  for (const key of readDirectory(parent) ?? []) {
    if (!ROOT_KEY.test(key)) continue;
    const dir = pendingDir(key, home, serverUrl);
    try {
      assertMemberPathContained(dir, home);
      if (!fs.lstatSync(dir).isDirectory()) notADirectory(dir);
      const metaFile = path.join(dir, META_FILE);
      const before = lstatEntry(metaFile) === null ? filesystemWitnesses([], [], [dir]) : filesystemWitnesses([], [metaFile]);
      witnesses.push(...before);
      const meta = pendingMetaWithCapture(dir, home);
      if (meta !== null && meta.serverUrl === serverUrl) metas.push(meta);
    } catch (error) {
      complete = false;
      reportUnavailable('held identity', dir, error);
    }
  }
  for (const meta of metas) {
    try {
      witnesses.push(...filesystemWitnesses([meta.root]));
      if (!rootKeyMatches(meta.rootKey, meta.root, home)) continue;
      const target = canonicalRootIdentity(meta.root);
      aliases[target] = [...(aliases[target] ?? []), meta.rootKey];
    } catch (error) {
      complete = false;
      reportUnavailable('held topology', meta.root, error);
    }
  }
  if (complete && pendingDirectoryStamp(parent) === stamp && filesystemWitnessesCurrent(witnesses)) {
    try {
      ensureMemberDir(path.dirname(proofFile), home);
      writePrivateFileAtomic(proofFile, JSON.stringify({ version: 1, stamp, aliases, witnesses }));
    } catch (error) {
      reportUnavailable('held identity cache', proofFile, error);
    }
  }
  return [...new Set([...keys, ...(aliases[identity] ?? [])])];
}

/** Read held receipts from every validated key naming this repository and Deployment. */
export function heldSessionStates(root: string, route: MemberRoutingIdentity, sessionId: string, mycoHome: string): SourceSessionState[] {
  return withPendingForRoot(root, route.serverUrl, mycoHome, (_rootKey, dir, { from }) => {
    if (!sendsTo(from, route.projectId, mycoHome)) return [];
    const result = readSourceStateForMove(dir, sessionId, 'take');
    if (result.ok) return result.found ? [result.state] : [];
    process.stderr.write(`[myco] member: pending receipts ${sessionId} ${result.reason} — kept for helper retry\n`);
    return [];
  }, false, heldKeysForRoot(root, route.serverUrl, mycoHome)).flat();
}

/**
 * Move a repository's held capture into the spool of the project it joined, under the repository's lock, and discard
 * what was held. Each record keeps its envelope and its original staged source. The live drain decides how to retry or account for
 * unavailable bytes, and pending retention protects those bytes until the live record is acknowledged.
 * How many records moved.
 */
export function flushPending(rootKey: string, into: MemberSpool, opts: { mycoHome: string; now: number; deadline?: number }): number {
  if (outOfTime(opts)) return 0;
  ensureMemberDir(pendingRoot(opts.mycoHome), opts.mycoHome);
  const taken = LifecycleLock.acquire(path.join(pendingRoot(opts.mycoHome), `.${rootKey}.lock`), { command: 'myco member held migration' });
  if (!taken.acquired) return 0;
  try { return moveHeld(rootKey, into, opts); }
  finally { taken.lock.release(); }
}

/** The move itself; the caller holds the repository's pending lock. */
export function moveHeld(rootKey: string, into: MemberSpool, opts: { mycoHome: string; now: number; deadline?: number; only?: ReadonlySet<string> }): number {
  const route = destinationOf(into);
  const dir = pendingDir(rootKey, opts.mycoHome, route.serverUrl);
  const meta = readMeta(dir);
  if (meta === null || meta.serverUrl !== normalizedServerUrl(route.serverUrl)) return 0;
  const marker = readLegacyAssignment(path.join(dir, ASSIGNMENT_MARKER_FILE));
  if (marker !== null) {
    const receipt = readLegacyAssignment(path.join(pendingDir(rootKey, opts.mycoHome), ASSIGNMENT_FILE));
    if (receipt === null || marker.rootKey !== rootKey || receipt.rootKey !== rootKey
      || !sameRoutingIdentity(marker, route) || !sameRoutingIdentity(receipt, route)) return 0;
  }
  const held = new MemberSpool(null, { mycoHome: opts.mycoHome, dir, initialize: false });
  let moved = 0;
  let blocked = false;
  const journalSessions = new Set(held.sessionIds());
  for (const sessionId of new Set([...journalSessions, ...held.stateSessionIds()])) {
    if (outOfTime(opts)) {
      blocked = true;
      break;
    }
    if (opts.only?.has(sessionId) === false) {
      blocked = true;
      continue;
    }
    // The journal moves in its order.
    const run: OutboundEvent[] = [];
    const journal = journalSessions.has(sessionId) ? held.readRecordsOrNull(sessionId) : { readable: true as const, records: [] };
    if (!journal.readable) {
      process.stderr.write(`[myco] member: pending journal ${sessionId} unreadable — kept with its receipts for retry\n`);
      blocked = true;
      continue;
    }
    const damaged: number[] = [];
    for (const [index, line] of journal.records.entries()) {
      if (line === null) {
        damaged.push(index);
        continue;
      }
      run.push({ envelope: toWire(line), gitObservation: line._gitObservation, ...(line._blobSource ? { blobSource: line._blobSource } : {}) });
    }
    let damagedKeys: string[] = [];
    if (damaged.length > 0) {
      let raw: string;
      try { raw = fs.readFileSync(path.join(dir, `${sessionId}.jsonl`), 'utf8'); }
      catch {
        process.stderr.write(`[myco] member: pending journal ${sessionId} unreadable — kept with its receipts for retry\n`);
        blocked = true;
        continue;
      }
      const lines = raw.split('\n').filter((line) => line.trim() !== '');
      damagedKeys = damaged.map((index) => sha256(`${rootKey}\0${sessionId}\0${index}\0${lines[index] ?? ''}`));
      process.stderr.write(`[myco] member: pending journal ${sessionId} contains ${damaged.length} damaged record(s) — counted as capture loss\n`);
    }
    const state = readSourceStateForMove(dir, sessionId, 'take');
    if (!state.ok) {
      process.stderr.write(`[myco] member: pending receipts ${sessionId} ${state.reason} — kept with their journal for retry\n`);
      blocked = true;
      continue;
    }
    const heldState = state.state;
    try {
      for (const pointer of pointersOf(heldState)) adoptPendingTranscript(pointer.path, route, opts.mycoHome, rootKey);
    } catch (err) {
      process.stderr.write(`[myco] member: pending transcript ${sessionId} unavailable (${(err as Error).message}) — kept for retry\n`);
      blocked = true;
      continue;
    }
    if (run.length > 0 && !into.prependRecovered(sessionId, run, heldState, opts.now)) {
      blocked = true;
      continue;
    }
    moved += run.length;
    // The session's state moves with its journal, under the session's lock in the project's spool: its transcript
    // pointers, so the transcript ships; and its prompt map and prompt id, so nothing is minted twice.
    let contextSkipped = 0;
    into.recoverSession(sessionId, (target) => {
      const reconciled = reconcileSessionState(target, heldState);
      replaceSessionState(target, reconciled.state);
      contextSkipped = reconciled.contextSkipped;
      for (const key of damagedKeys) recordSessionLoss(target, key, 'record', opts.now);
    }, opts.now);
    if (contextSkipped > 0) {
      process.stderr.write(`[myco] member: session ${sessionId} started before this project joined; Myco’s context reaches it on its next prompt\n`);
    }
    for (const file of [path.join(dir, `${sessionId}.jsonl`), sessionStatePath(dir, sessionId)]) {
      fs.rmSync(file, { force: true });
    }
  }
  if (blocked) return moved;
  try { CaptureLossLedger.transfer(dir, into.dir, `${rootKey}:${meta.generation ?? meta.createdAt}`); }
  catch (err) {
    process.stderr.write(`[myco] member: pending capture loss counts could not move (${(err as Error).message}) — kept for retry\n`);
    return moved;
  }
  clearHeldEnd(rootKey, opts.mycoHome, route.serverUrl);
  // Everything but the staged blobs goes now; a hook may be staging one as this runs, so they go with the TTL.
  clearPendingFilesExceptBlobs(dir);
  if (!liveReferencesPending(dir, opts.mycoHome)) removeEmpty(dir);
  return moved;
}

function clearPendingFilesExceptBlobs(dir: string): void {
  for (const name of fs.readdirSync(dir)) if (name !== BLOBS_DIRNAME) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
}

/** Remove `dir` and every directory under it that holds no file. */
function removeEmpty(dir: string): void {
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const child = path.join(dir, name);
    try { if (fs.statSync(child).isDirectory()) removeEmpty(child); } catch { /* gone */ }
  }
  try { fs.rmdirSync(dir); } catch { /* holds a file */ }
}
