/**
 * What was decided for each repository this machine connected or keeps out, by its git folder. A git folder that is
 * renamed or moved on its disk keeps its file number and the instant it was made, so the repository is known again in
 * its new place and nothing is written into it. A copy or a new clone has a git folder of its own and is another
 * repository: what is decided for one never changes what was decided for the other, also where they shared a path.
 */
import fs from 'node:fs';
import path from 'node:path';
import { canonicalRootIdentity } from '../utils/git-files.js';
import { memberRoot, pathIsAbsent, readPrivateJson, writePrivateFileAtomic } from './store.js';

/** Kept out (`left`), or sending to a Project on a server. One kept out names the server it sent to before. */
export interface FolderDecision {
  left?: { explicitJoinOnly?: true; projectGone?: true };
  serverUrl?: string;
  projectId?: string;
}
/** `movedAt` where the repository was moved to `root` after Myco noted it, and when that was met. */
type Noted = FolderDecision & { root: string; movedAt?: number };

export const gitFoldersPath = (mycoHome: string): string => path.join(memberRoot(mycoHome), 'git-folders.json');

const isNoted = (value: unknown): value is Noted => typeof value === 'object' && value !== null && typeof (value as Noted).root === 'string'
  && ((value as Noted).left !== undefined || typeof (value as Noted).serverUrl === 'string' && typeof (value as Noted).projectId === 'string');

/** `earlier` once the repositories connected or left before Myco noted any are noted too. */
interface NotedFolders { earlier?: true; folders: Record<string, Noted> }

/** The record, or null where it is there and cannot be trusted. */
function readNoted(mycoHome: string): NotedFolders | null {
  const file = gitFoldersPath(mycoHome), read = readPrivateJson<Partial<NotedFolders> | null>(file);
  if (!read.ok) return read.reason === 'missing' && pathIsAbsent(file) ? { folders: {} } : null;
  const folders: unknown = read.value?.folders;
  if (typeof folders !== 'object' || folders === null || Array.isArray(folders) || !Object.values(folders).every(isNoted)) return null;
  return { ...(read.value!.earlier === true ? { earlier: true } : {}), folders: folders as Record<string, Noted> };
}

/** Write what `change` makes of the record. One that cannot be read is left as it is: it says what must not be captured. */
function changeNoted(mycoHome: string, change: (noted: NotedFolders) => void): void {
  const noted = readNoted(mycoHome);
  if (noted === null) return;
  const before = JSON.stringify(noted);
  change(noted);
  if (JSON.stringify(noted) !== before) writePrivateFileAtomic(gitFoldersPath(mycoHome), `${JSON.stringify(noted)}\n`);
}

/** Refuse a decision that could not be kept: the record would still hold the one before it. */
export function assertDecisionsReadable(mycoHome: string): void {
  if (readNoted(mycoHome) === null) throw new Error(`${gitFoldersPath(mycoHome)} cannot be read, so Myco cannot keep this decision for when the folder is moved. Make the file readable, or delete it if no repository was moved`);
}

/** What tells the git folder at `root` from every other; null where there is none, or its disk keeps no such facts. */
export function gitFolderId(root: string): string | null {
  try {
    const at = path.join(root, '.git');
    // A submodule, or a repository made with `--separate-git-dir`, names its git folder in a file.
    const named = fs.statSync(at).isFile() ? /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(at, 'utf8'))?.[1] : undefined;
    const stat = fs.statSync(named === undefined ? at : path.resolve(root, named), { bigint: true });
    return stat.isDirectory() && stat.ino > 0n && stat.birthtimeNs > 0n ? `${stat.ino}:${stat.birthtimeNs}` : null;
  } catch { return null; }
}

/** Note what was decided for the repository at `root`, or for the one that was there where none is now. Caller holds the registry lock. */
export function noteDecision(root: string, decision: FolderDecision, mycoHome: string): void {
  const id = gitFolderId(root), identity = canonicalRootIdentity(root);
  changeNoted(mycoHome, ({ folders: noted }) => {
    const ids = id !== null ? [id] : Object.keys(noted).filter((one) => noted[one]!.root === identity);
    for (const one of ids) {
      const movedAt = noted[one]?.root === identity ? noted[one]!.movedAt : undefined;
      noted[one] = { root: identity, ...decision, ...(movedAt === undefined ? {} : { movedAt }) };
    }
  });
}

/** Note that the repository at `root` was moved there. Caller holds the registry lock, and has noted what was decided for it. */
export function noteMovedHere(root: string, now: number, mycoHome: string): void {
  const id = gitFolderId(root);
  changeNoted(mycoHome, ({ folders }) => { if (id !== null && folders[id] !== undefined) folders[id]!.movedAt = now; });
}

/** Whether what was kept for the folder at `root` since `at` is of a repository that was there before this one was moved in, or may be. */
export function keptForAnother(root: string, at: number, mycoHome: string): boolean {
  const id = gitFolderId(root), noted = id === null ? undefined : readNoted(mycoHome);
  if (noted === undefined) return false;
  if (noted === null) return true;
  const here = noted.folders[id!];
  return here?.movedAt !== undefined && here.root === canonicalRootIdentity(root) && at <= here.movedAt;
}

/** Whether the repositories connected or left before Myco noted any still have to be noted. */
export function earlierDecisionsDue(mycoHome: string): boolean {
  const noted = readNoted(mycoHome);
  return noted !== null && noted.earlier === undefined;
}

/** Note those repositories, once `all` of them could be read; what is noted of a folder already stands. Caller holds the registry lock. */
export function noteEarlierDecisions(earlier: ReadonlyArray<{ root: string; decision: FolderDecision }>, all: boolean, mycoHome: string): void {
  changeNoted(mycoHome, (record) => {
    const noted = record.folders;
    for (const { root, decision } of earlier) {
      const id = gitFolderId(root), identity = canonicalRootIdentity(root);
      if (id !== null && noted[id] === undefined && !Object.values(noted).some((one) => one.root === identity)) noted[id] = { root: identity, ...decision };
    }
    if (all) record.earlier = true;
  });
}

/** Signing out of a server keeps out every repository that sent there, as it does the connected ones. Caller holds the registry lock. */
export function noteServerLeft(isServer: (serverUrl: string) => boolean, mycoHome: string): void {
  changeNoted(mycoHome, ({ folders }) => {
    for (const one of Object.values(folders)) if (one.left === undefined && isServer(one.serverUrl!)) one.left = { explicitJoinOnly: true };
  });
}

/** What was decided for the repository at `root` in the folder it was moved here from; null where it was not moved. */
export function decidedBeforeMove(root: string, mycoHome: string): Noted | 'unavailable' | null {
  const id = gitFolderId(root);
  if (id === null) return null;
  const noted = readNoted(mycoHome);
  if (noted === null) return 'unavailable';
  const before = noted.folders[id];
  return before === undefined || before.root === canonicalRootIdentity(root) || gitFolderId(before.root) === id ? null : before;
}
