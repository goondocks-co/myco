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
type Noted = FolderDecision & { root: string };

export const gitFoldersPath = (mycoHome: string): string => path.join(memberRoot(mycoHome), 'git-folders.json');

const isNoted = (value: unknown): value is Noted => typeof value === 'object' && value !== null && typeof (value as Noted).root === 'string'
  && ((value as Noted).left !== undefined || typeof (value as Noted).serverUrl === 'string' && typeof (value as Noted).projectId === 'string');

/** Every noted folder, or null where the record is there and cannot be trusted. */
function readNoted(mycoHome: string): Record<string, Noted> | null {
  const file = gitFoldersPath(mycoHome), read = readPrivateJson<Record<string, unknown>>(file);
  if (!read.ok) return read.reason === 'missing' && pathIsAbsent(file) ? {} : null;
  if (typeof read.value !== 'object' || read.value === null || Array.isArray(read.value)) return null;
  return Object.values(read.value).every(isNoted) ? read.value as Record<string, Noted> : null;
}

/** Write what `change` makes of the record. One that cannot be read is left as it is: it says what must not be captured. */
function changeNoted(mycoHome: string, change: (noted: Record<string, Noted>) => void): void {
  const noted = readNoted(mycoHome);
  if (noted === null) return;
  const before = JSON.stringify(noted);
  change(noted);
  if (JSON.stringify(noted) !== before) writePrivateFileAtomic(gitFoldersPath(mycoHome), `${JSON.stringify(noted)}\n`);
}

/** What tells the git folder at `root` from every other; null where there is none, or its disk keeps no such facts. */
export function gitFolderId(root: string): string | null {
  try {
    const stat = fs.statSync(path.join(root, '.git'), { bigint: true });
    return stat.isDirectory() && stat.ino > 0n && stat.birthtimeNs > 0n ? `${stat.ino}:${stat.birthtimeNs}` : null;
  } catch { return null; }
}

/** Note what was decided for the repository at `root`, or for the one that was there where none is now. Caller holds the registry lock. */
export function noteDecision(root: string, decision: FolderDecision, mycoHome: string): void {
  const id = gitFolderId(root), identity = canonicalRootIdentity(root);
  changeNoted(mycoHome, (noted) => {
    const ids = id !== null ? [id] : Object.keys(noted).filter((one) => noted[one]!.root === identity);
    for (const one of ids) noted[one] = { root: identity, ...decision };
  });
}

/** Note the repositories connected or left before Myco noted any; what is noted of a folder already stands. Caller holds the registry lock. */
export function noteEarlierDecisions(earlier: ReadonlyArray<{ root: string; decision: FolderDecision }>, mycoHome: string): void {
  changeNoted(mycoHome, (noted) => {
    for (const { root, decision } of earlier) {
      const id = gitFolderId(root), identity = canonicalRootIdentity(root);
      if (id !== null && noted[id] === undefined && !Object.values(noted).some((one) => one.root === identity)) noted[id] = { root: identity, ...decision };
    }
  });
}

/** Signing out of a server keeps out every repository that sent there, as it does the connected ones. Caller holds the registry lock. */
export function noteServerLeft(isServer: (serverUrl: string) => boolean, mycoHome: string): void {
  changeNoted(mycoHome, (noted) => {
    for (const one of Object.values(noted)) if (one.left === undefined && isServer(one.serverUrl!)) one.left = { explicitJoinOnly: true };
  });
}

/** What was decided for the repository at `root` in the folder it was moved here from; null where it was not moved. */
export function decidedBeforeMove(root: string, mycoHome: string): Noted | 'unavailable' | null {
  const id = gitFolderId(root);
  if (id === null) return null;
  const noted = readNoted(mycoHome);
  if (noted === null) return 'unavailable';
  const before = noted[id];
  return before === undefined || before.root === canonicalRootIdentity(root) || gitFolderId(before.root) === id ? null : before;
}
