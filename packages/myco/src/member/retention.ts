import { legacyTranscriptDestination } from './transcript-routing.js';
import { isRoutedSpoolNamespace, anyRetirement } from './routing.js';
import { listRetiredLegacySpoolDirs } from './spool-migration-pin.js';
/**
 * Unacknowledged records remain in their active journal for delivery regardless
 * of age. Session state is retired only after its event journal has been
 * delivered and its transcript pointers have no bytes left to ship.
 *
 * Staged blob bytes are swept here too: the drain releases a record's bytes
 * when its high-water advances, and this sweep collects whatever a drain that
 * never finished left behind — but never bytes young enough that a live hook
 * could still commit a record naming them, or bytes whose journal cannot be
 * read to prove they are unreferenced.
 *
 * Plugin-written transcripts age here too.
 * They are the member's own store, written by a native plugin for an agent
 * whose runtime keeps no append-only transcript of its own. A store whose
 * manifest declares `retention: harness` belongs to the agent and is untouched.
 */
import fs from 'node:fs';
import path from 'node:path';
import { longestDeclaredHookTimeoutMs } from './budget.js';
import { isProjectId, MEMBER_SESSION_STATE_RETENTION_MS, MEMBER_TRANSCRIPT_RETENTION_MS } from './constants.js';
import { resolveMycoHome } from '../paths/home.js';
import { HOOK_CONFIG } from '../hooks/hook-config.generated.js';
import { expandRoot } from '../symbionts/transcript-discovery.js';
import { pointerBehind, pointersOf, readSessionState, readSessionStateResultUnlocked, retireSessionFiles, type TranscriptPointer } from './session-state.js';
import { blobSourceOf, SPOOL_DIRNAME, type MemberSpool } from './spool.js';
import { assertMemberPathContained, memberRoot, pathIsAbsent } from './store.js';

export interface RetentionResult {
  /** State files of fully delivered sessions untouched past the retention window, removed after a drain that delivered everything. */
  prunedStates: number;
  /** Staged blob files deleted because no live spool record references them. */
  releasedBlobs: number;
  /** Plugin-written transcripts deleted because they aged past the member window. */
  prunedTranscripts: number;
}

/**
 * The transcript roots the member owns, from the manifests that declare it.
 *
 * A store is pruned here only when its manifest says `retention: member` —
 * the agent whose plugin wrote it. Every other store belongs to its harness
 * and holds the user's own history, which this pass must never delete; the
 * declaration is what makes that a checkable boundary rather than a property
 * of where the loop happens to look.
 */
export function memberOwnedTranscriptRoots(env: NodeJS.ProcessEnv = process.env, mycoHome?: string): string[] {
  const roots: string[] = [];
  for (const entry of Object.values(HOOK_CONFIG)) {
    const discovery = entry.transcriptDiscovery;
    if (!discovery || discovery.retention !== 'member') continue;
    for (const root of discovery.roots) roots.push(expandRoot(root, env, mycoHome));
  }
  return roots;
}

/**
 * Delete plugin-written transcripts past the member's window.
 *
 * Age is the file's mtime: these files are append-only for the life of a
 * session, so a still-running session keeps bumping it and cannot be pruned
 * out from under itself.
 */
export function prunePluginTranscripts(
  now: number = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
  mycoHome?: string,
): number {
  let pruned = 0;
  const home = mycoHome ?? resolveMycoHome({ env });
  let behind: Set<string> | undefined;
  // A claim names the instance that speaks for a session. It outlives nothing:
  // once past the window no runtime holds it and no transcript needs it.
  const filesUnder = (root: string, suffix: string): string[] => {
    assertMemberPathContained(root, home);
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && pathIsAbsent(root)) return [];
      throw error;
    }
    return entries.flatMap((entry) => {
      const file = path.join(root, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Member transcript store contains a symbolic link: ${file}`);
      return entry.isDirectory() ? filesUnder(file, suffix) : entry.isFile() && entry.name.endsWith(suffix) ? [file] : [];
    });
  };
  const claims = path.join(home, 'member', 'claims');
  for (const file of filesUnder(claims, '.lock')) {
    if (now - fs.statSync(file).mtimeMs >= MEMBER_TRANSCRIPT_RETENTION_MS) fs.unlinkSync(file);
  }
  for (const file of new Set(memberOwnedTranscriptRoots(env, mycoHome).flatMap((root) => filesUnder(root, '.jsonl')))) {
    let stat: fs.Stats;
    try { stat = fs.statSync(file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && pathIsAbsent(file)) continue;
      throw error;
    }
    if (now - stat.mtimeMs < MEMBER_TRANSCRIPT_RETENTION_MS) continue;
    if ((behind ??= behindTranscriptPaths(home)).has(path.resolve(file))) continue;
    const relative = path.relative(path.join(memberRoot(home), 'transcripts'), file).split(path.sep);
    if (/^[0-9a-f]{16}$/.test(relative[0] ?? '') && relative[1]?.startsWith('~pending-')) continue;
    if (!/^[0-9a-f]{16}$/.test(relative[0] ?? '') && legacyTranscriptDestination(file, home) === null) continue;
    try { fs.unlinkSync(file); pruned += 1; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !pathIsAbsent(file)) throw error;
    }
  }
  return pruned;
}

/**
 * Every transcript a session of this home still has bytes to ship from: the files named by a pointer, of any project's
 * session, that is behind its file. Read without the session locks: a pointer that moves while this runs only keeps a
 * file one pass longer.
 */
export function behindTranscriptPaths(mycoHome: string): Set<string> {
  const files = new Set<string>();
  const spoolRoot = path.join(memberRoot(mycoHome), SPOOL_DIRNAME);
  const readDir = (dir: string, allowMissing = false): fs.Dirent[] => {
    assertMemberPathContained(dir, mycoHome);
    try { return fs.readdirSync(dir, { withFileTypes: true }); }
    catch (error) {
      if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT' && pathIsAbsent(dir)) return [];
      throw error;
    }
  };
  const directories: string[] = listRetiredLegacySpoolDirs(mycoHome);
  for (const entry of readDir(spoolRoot, true)) {
    if (!isProjectId(entry.name) && !isRoutedSpoolNamespace(entry.name)) continue;
    const dir = path.join(spoolRoot, entry.name);
    if (!entry.isDirectory()) throw new Error(`Spool directory is unavailable: ${dir}`);
    if (!isRoutedSpoolNamespace(entry.name)) { directories.push(dir); continue; }
    for (const child of readDir(dir)) {
      if (child.isDirectory() && isProjectId(child.name)) directories.push(path.join(dir, child.name));
    }
  }
  const pointerBehindForPrune = (pointer: TranscriptPointer): boolean => {
    if (typeof pointer?.path !== 'string' || pointer.path === '' ||
        !Number.isSafeInteger(pointer.nextOffset) || pointer.nextOffset < 0 ||
        (pointer.refused !== undefined && typeof pointer.refused !== 'string')) {
      throw new Error('Spool transcript pointer is invalid');
    }
    if (pointer.refused !== undefined) return false;
    try { return fs.statSync(pointer.path).size > pointer.nextOffset; }
    catch { return true; }
  };
  for (const dir of directories) {
    const names = readDir(dir);
    for (const name of names) {
      if (!name.name.endsWith(STATE_SUFFIX)) continue;
      if (!name.isFile()) throw new Error(`Spool session state is unavailable: ${path.join(dir, name.name)}`);
      const sessionId = name.name.slice(0, -STATE_SUFFIX.length);
      const read = readSessionStateResultUnlocked(dir, sessionId);
      if (!read.ok) throw new Error(`Spool session state is ${read.reason}: ${path.join(dir, name.name)}`);
      for (const pointer of pointersOf(read.state)) {
        if (pointerBehindForPrune(pointer)) files.add(path.resolve(pointer.path));
      }
    }
  }
  return files;
}

const STATE_SUFFIX = '.state.json';

/**
 * Delete staged blob bytes nothing references, and the staging dir of a session
 * whose spool is gone.
 *
 * "Nothing references" is only knowable for bytes no live hook could still
 * name. A hook stages during its parse and commits the record — and the
 * receipt that stops it being derived again — later; retention runs from a
 * DIFFERENT session's probing hook and sees neither. Deleting a file staged
 * seconds ago therefore destroys what a hook in another session is about to
 * reference, and its receipt makes that permanent. Anything younger than the
 * longest timeout a hook can declare is left alone: past that the harness has
 * killed whoever staged it, so "unreferenced" is a fact rather than a race.
 */
export function sweepStagedBlobs(spool: MemberSpool, _sessionIds: readonly string[], now: number = Date.now()): number {
  let released = 0;
  let staged: fs.Dirent[];
  try {
    staged = fs.readdirSync(spool.blobsDir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const settled = now - longestDeclaredHookTimeoutMs();
  const reclaim = (file: string): void => {
    try {
      if (fs.statSync(file).mtimeMs > settled) return;
      fs.unlinkSync(file);
      released += 1;
    } catch { /* already gone */ }
  };
  for (const entry of staged) {
    // Bytes a project-wide-dir build staged sit directly under `blobs/`; no
    // record of this build names them by that path, so they are reclaimable.
    if (!entry.isDirectory()) {
      reclaim(path.join(spool.blobsDir, entry.name));
      continue;
    }
    const dir = spool.blobsDirFor(entry.name);
    try {
      spool.withSessionRecordsLock(entry.name, (read) => {
        if (!read.readable && read.absent !== true) return;
        if (read.readable && read.records.includes(null)) return;
        let files: string[];
        try { files = fs.readdirSync(dir); } catch { return; }
        const referenced = new Set<string>();
        if (read.readable) {
          for (const record of read.records) {
            const source = blobSourceOf(record);
            if (source) referenced.add(source.sha256);
          }
        }
        for (const file of files) {
          if (referenced.has(file)) continue;
          reclaim(path.join(dir, file));
        }
        if (referenced.size === 0) {
          try { fs.rmdirSync(dir); } catch { /* not empty, or still in use */ }
        }
      });
    } catch {
      process.stderr.write(`[myco] member: staged bytes for session ${entry.name} could not be checked — kept for a later sweep\n`);
    }
  }
  return released;
}

/**
 * Remove the state files of sessions whose spool is fully delivered and gone,
 * untouched for the retention window. Only after a drain that delivered
 * everything: a state whose spool still holds records, whose transcripts are
 * still in the backlog, or whose session was written to inside the window, is
 * a live session's and stays. The session's staging directory goes with it
 * when nothing is left in it.
 */
export function pruneDeliveredSessionState(spool: MemberSpool, now: number = Date.now()): number {
  let pruned = 0;
  const live = new Set(spool.sessionIds());
  for (const sessionId of spool.stateSessionIds()) {
    if (live.has(sessionId) || spool.hasTranscriptBacklog(sessionId)) continue;
    const state = readSessionState(spool.dir, sessionId);
    if (state.highWater > 0 || now - state.updatedAt < MEMBER_SESSION_STATE_RETENTION_MS) continue;
    // The pointers themselves, not only the mark: a mark cleared while another hook set it again must not cost the bytes.
    if (pointersOf(state).some(pointerBehind)) continue;
    // Read again under the session's lock: a hook that wrote to the session since the check above keeps it.
    const retired = retireSessionFiles(spool.dir, sessionId, (current) =>
      current.highWater === 0 && now - current.updatedAt >= MEMBER_SESSION_STATE_RETENTION_MS && !pointersOf(current).some(pointerBehind));
    if (!retired) continue;
    try { fs.rmdirSync(spool.blobsDirFor(sessionId)); } catch { /* absent, or still holding bytes the blob sweep owns */ }
    pruned += 1;
  }
  return pruned;
}

export interface RetentionOptions {
  /** The caller's own session was delivered in full this pass: the state of sessions long since delivered may go. */
  delivered?: boolean;
}

/** Retain active event journals, release unreferenced staged bytes, and retire fully delivered session state. */
export function applySpoolRetention(spool: MemberSpool, now: number = Date.now(), opts: RetentionOptions = {}): RetentionResult {
  const result: RetentionResult = { prunedStates: 0, releasedBlobs: 0, prunedTranscripts: 0 };
  if (spool.routing && anyRetirement(spool.routing, spool.mycoHome)) return result;
  result.releasedBlobs = sweepStagedBlobs(spool, spool.sessionIds(), now);
  if (opts.delivered === true) result.prunedStates = pruneDeliveredSessionState(spool, now);
  // The spool's OWN home: a hook resolving a project pin must not age the
  // claims and transcripts of whatever home the process's environment names.
  result.prunedTranscripts = prunePluginTranscripts(now, process.env, spool.mycoHome);
  return result;
}
