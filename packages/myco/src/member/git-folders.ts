/**
 * Where this machine last saw the git folder of each repository it connected or keeps out. A git folder that is renamed
 * or moved on its disk keeps its file number and the instant it was made, so the repository is known again in its new
 * place and nothing is written into it. A copy or a new clone has a git folder of its own and is another repository.
 */
import fs from 'node:fs';
import path from 'node:path';
import { canonicalRootIdentity } from '../utils/git-files.js';
import { memberRoot, readPrivateJson, writePrivateFileAtomic } from './store.js';

const recordPath = (mycoHome: string): string => path.join(memberRoot(mycoHome), 'git-folders.json');

function readRecord(mycoHome: string): Record<string, string> {
  const read = readPrivateJson<Record<string, unknown>>(recordPath(mycoHome));
  if (!read.ok || typeof read.value !== 'object' || read.value === null) return {};
  return Object.fromEntries(Object.entries(read.value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

/** What tells the git folder at `root` from every other; null where there is none, or its disk keeps no such facts. */
export function gitFolderId(root: string): string | null {
  try {
    const stat = fs.statSync(path.join(root, '.git'), { bigint: true });
    return stat.isDirectory() && stat.ino > 0n && stat.birthtimeNs > 0n ? `${stat.ino}:${stat.birthtimeNs}` : null;
  } catch { return null; }
}

/**
 * Notes where these repositories' git folders are now. One that is not there keeps what was noted of it; `unnoted` notes
 * only the folders nothing was noted of. Caller holds the registry lock.
 */
export function noteGitFolders(roots: readonly string[], mycoHome: string, opts: { unnoted?: true } = {}): void {
  const held = readRecord(mycoHome), next = { ...held };
  for (const root of roots) {
    const id = gitFolderId(root);
    if (id === null) continue;
    const identity = canonicalRootIdentity(root);
    if (opts.unnoted && Object.values(next).includes(identity)) continue;
    for (const [other, at] of Object.entries(next)) if (at === identity) delete next[other];
    next[id] = identity;
  }
  if (JSON.stringify(held) !== JSON.stringify(next)) writePrivateFileAtomic(recordPath(mycoHome), `${JSON.stringify(next)}\n`);
}

/** The folder the repository at `root` was in before it was moved here; null where it was not, or nothing says so. */
export function movedFrom(root: string, mycoHome: string): string | null {
  const id = gitFolderId(root);
  const before = id === null ? undefined : readRecord(mycoHome)[id];
  return before === undefined || before === canonicalRootIdentity(root) || gitFolderId(before) === id ? null : before;
}
