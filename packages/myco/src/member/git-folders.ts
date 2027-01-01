/**
 * What was decided for each repository this machine connected or keeps out, by its git folder. A git folder that is
 * renamed or moved on its disk keeps its file number and the instant it was made, so the repository is known again in
 * its new place and nothing is written into it. A copy or a new clone has a git folder of its own and is another
 * repository: what is decided for one never changes what was decided for the other, also where they shared a path.
 * Its remote is kept too: a new clone where a connected repository was is the same one, and goes on as it did. Where it
 * is another one, the folder gets a new key, so nothing kept for the one before is ever taken for this one's.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { normalizeRemote } from '@goondocks/myco-shared/member-protocol';
import { canonicalRootIdentity, INCLUDE_CONFIG, locateRepo, UNUSUAL } from '../utils/git-files.js';
import { withFileLockSync } from '../utils/lifecycle-lock.js';
import { memberRoot, pathIsAbsent, readPrivateJson, writePrivateFileAtomic } from './store.js';

/** Kept out (`left`), or sending to a Project on a server. One kept out names the server it sent to before. */
export interface FolderDecision {
  left?: { explicitJoinOnly?: true; projectGone?: true };
  serverUrl?: string;
  projectId?: string;
}
/**
 * `movedAt` where the repository came to `root` after another one was there, and when that was met. `remote` is null where
 * it has none, and absent where that is not known. `within` tells the folder around its git folder from every other.
 */
type Noted = FolderDecision & { root: string; movedAt?: number; remote?: string | null; within?: string };
/**
 * A folder that holds another repository since `at`, and what its key is made with since. `undecided` is the one that is
 * there while nothing is decided for it. It is noted with the folder, not with its git folder: it says whose that key is.
 */
interface Replaced { at: number; key: string; undecided?: Facts & { id: string } }

export const gitFoldersPath = (mycoHome: string): string => path.join(memberRoot(mycoHome), 'git-folders.json');

const isNoted = (value: unknown): value is Noted => typeof value === 'object' && value !== null && typeof (value as Noted).root === 'string'
  && ((value as Noted).left !== undefined || typeof (value as Noted).serverUrl === 'string' && typeof (value as Noted).projectId === 'string');

/** `facts` once every repository connected or left before Myco noted what tells it from another is noted with that. */
interface NotedFolders { facts?: true; folders: Record<string, Noted>; replaced?: Record<string, Replaced> }
/** How many git folders are kept for one path: on a disk that keeps no stable instant of creation, every change looks like another. */
const NOTED_PER_ROOT = 8;

const isReplaced = (value: unknown): value is Replaced => typeof value === 'object' && value !== null && Number.isFinite((value as Replaced).at) && typeof (value as Replaced).key === 'string';

/** The record, or null where it is there and cannot be trusted. */
function readNoted(mycoHome: string): NotedFolders | null {
  const file = gitFoldersPath(mycoHome), read = readPrivateJson<Partial<NotedFolders> | null>(file);
  if (!read.ok) return read.reason === 'missing' && pathIsAbsent(file) ? { folders: {} } : null;
  const folders: unknown = read.value?.folders;
  if (typeof folders !== 'object' || folders === null || Array.isArray(folders) || !Object.values(folders).every(isNoted)) return null;
  const replaced: unknown = read.value!.replaced;
  if (replaced !== undefined && (typeof replaced !== 'object' || replaced === null || !Object.values(replaced).every(isReplaced))) return null;
  return { ...(read.value!.facts === true ? { facts: true } : {}), folders: folders as Record<string, Noted>, ...(replaced === undefined ? {} : { replaced: replaced as Record<string, Replaced> }) };
}

/**
 * Write what `change` makes of the record, one change at a time, also of a hook that does without the registry lock. One
 * that cannot be read is left as it is: it says what must not be captured.
 */
function changeNoted(mycoHome: string, change: (noted: NotedFolders) => void): void {
  withFileLockSync(`${gitFoldersPath(mycoHome)}.write`, () => {
    const noted = readNoted(mycoHome);
    if (noted === null) return;
    const before = JSON.stringify(noted);
    change(noted);
    if (JSON.stringify(noted) !== before) writePrivateFileAtomic(gitFoldersPath(mycoHome), `${JSON.stringify(noted)}\n`);
  });
}

/** What to do about a record that cannot be read. */
export const READABLE_AGAIN = 'Make the file readable, or delete it if no repository was moved or replaced';

/** Refuse a decision that could not be kept: the record would still hold the one before it. */
export function assertDecisionsReadable(mycoHome: string): void {
  if (readNoted(mycoHome) === null) throw new Error(`${gitFoldersPath(mycoHome)} cannot be read, so Myco cannot keep this decision for when the folder is moved. ${READABLE_AGAIN}`);
}

/** The repository that was decided about last in the folder `identity`. */
const lastAt = ({ folders }: NotedFolders, identity: string): Noted | undefined => Object.values(folders).filter((one) => one.root === identity).at(-1);

/** What tells the git folder at `root` from every other; null where there is none, or its disk keeps no such facts. */
export function gitFolderId(root: string): string | null {
  try {
    const at = path.join(root, '.git');
    // A submodule, or a repository made with `--separate-git-dir`, names its git folder in a file.
    const named = fs.statSync(at).isFile() ? /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(at, 'utf8'))?.[1] : undefined;
    return directoryId(named === undefined ? at : path.resolve(root, named));
  } catch { return null; }
}

type Facts = Pick<Noted, 'remote' | 'within'>;
/** What is noted of the repository at `root` to tell another one in its folder. A remote that is not known now stays as it `was`. */
function factsOf(root: string, was?: Facts): Facts {
  const remote = remoteOf(root);
  return { remote: remote === undefined ? was?.remote : remote, within: directoryId(root) ?? undefined };
}

/** What tells the folder at `dir` from every other; null as above. */
function directoryId(dir: string): string | null {
  try {
    const stat = fs.statSync(dir, { bigint: true });
    return stat.isDirectory() && stat.ino > 0n && stat.birthtimeNs > 0n ? `${stat.ino}:${stat.birthtimeNs}` : null;
  } catch { return null; }
}

/** The repository at `root` as held capture notes it: its git folder, and its remote as a Project holds it. Null where it has none, absent where that is not known. */
export interface HeldFrom { id: string | null; remote?: string | null }

/** What to note of the repository at `root`. A remote that names a folder, or that its files do not say, is not known. */
export function heldFrom(root: string): HeldFrom {
  const remote = remoteAt(root);
  return { id: gitFolderId(root), ...(remote === undefined || remote?.startsWith('/') ? {} : { remote }) };
}

/** The remote of the repository at `root` by the one name its host's addresses share, to tell repositories apart; as `remoteAt` where there is none. */
function remoteOf(root: string): string | null | undefined {
  const name = remoteAt(root);
  return name ? sameName(name) : name;
}

/**
 * The normalized remote of the repository at `root`: `origin`, or its first by name, as git lists them. Null where it has none, and
 * undefined where its own files do not say. Read without git, since every hook asks.
 */
function remoteAt(root: string): string | null | undefined {
  const repo = locateRepo(root, {}, { layoutOnly: true });
  if (repo === null || repo === UNUSUAL) return undefined;
  let config: string;
  try { config = fs.readFileSync(path.join(repo.layout.commonDir, 'config'), 'utf8'); } catch { return undefined; }
  // Its remotes may be written elsewhere too, or stand for other addresses.
  if (INCLUDE_CONFIG.test(config) || /^\s*\[url\b/im.test(config)) return undefined;
  const urls = new Map<string, string>();
  let remote: string | undefined;
  for (const line of config.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]*)\]/.exec(line);
    if (section !== null) remote = /^\s*remote(?:\s+"|\.)(.*?)"?\s*$/i.exec(section[1]!)?.[1];
    const url = remote === undefined ? null : /^\s*url\s*=\s*(.*)$/i.exec(section === null ? line : line.slice(section[0].length));
    if (url === null || urls.has(remote!)) continue;
    // Whole in quotes, or with none. Written in any other way it is not read here.
    const [, quoted, plain] = /^(?:"((?:[^"\\]|\\\\)*)"|((?:[^"\\#;]|\\\\)*?))\s*(?:[#;].*)?$/.exec(url[1]!) ?? [];
    const value = quoted ?? plain;
    if (value === undefined) return undefined;
    urls.set(remote!, value.replaceAll('\\\\', '\\'));
  }
  const url = urls.get('origin') ?? urls.get([...urls.keys()].sort()[0]!);
  if (url === undefined) return null;
  const name = normalizeRemote(url);
  // A folder, on Windows too. Led by a slash it has no host, so only the same folder is the same remote.
  if (name === null) return path.win32.isAbsolute(url) || /^(?:file:|\.{1,2}[\\/])/i.test(url) ? `/${url}` : undefined;
  return name;
}

/** The hosts that take any case for a name. Another one may hold two repositories that differ in it. */
const ANY_CASE = /^(?:github\.com|gitlab\.com|bitbucket\.org|dev\.azure\.com)\//i;

/** One name for the addresses a known host has for one repository. What the paths of any other mean is not known here. */
export function sameName(name: string): string {
  const one = name.replace(/^ssh\.(?=github\.com\/)/i, '').replace(/^altssh\.(?=gitlab\.com\/|bitbucket\.org\/)/i, '')
    .replace(/^ssh\.dev\.azure\.com\/v3\//i, 'dev.azure.com/').replace(/^(dev\.azure\.com\/.*\/)_git\//i, '$1');
  return ANY_CASE.test(one) ? one.toLowerCase() : one;
}

/** Whether two noted remotes name one repository on a host that takes any case, or more than one address, for it. */
export const sameRemote = (one: string | null | undefined, other: string | null | undefined): boolean => !!one && !!other && sameName(one) === sameName(other);

/** Whether `from` is another repository than the one at `root` now. */
export function fromAnother(from: HeldFrom | undefined, root: string): boolean {
  const id = gitFolderId(root);
  return !!from && id !== null && another(from, id, remoteOf(root));
}

/**
 * Whether `from` is another repository than the one of git folder `id` and `remote`. One with a changed remote is not,
 * nor is a new clone. Where their remotes do not tell, as with none, a git folder with another file number is another
 * repository: not every disk keeps the instant one was made.
 */
function another(from: HeldFrom, id: string, remote: string | null | undefined): boolean {
  if (id === from.id) return false;
  const was = from.remote && sameName(from.remote);
  return remote !== undefined && was !== undefined && (remote || was) ? !mayBeSame(was, remote) : from.id !== null && !id.startsWith(from.id.replace(/\d*$/, ''));
}

/** What was decided for the repository whose git folder is `id`, wherever it is now; null where nothing was. */
export function decisionOf(id: string, mycoHome: string): FolderDecision | 'unavailable' | null {
  const noted = readNoted(mycoHome);
  return noted === null ? 'unavailable' : noted.folders[id] ?? null;
}

/**
 * Whether what is held `from` a repository goes to the Project: where that was decided for the repository itself, or,
 * with nothing decided for it, for one that may be the same. Also where nothing says, but not while the record cannot be read.
 */
export function sendsTo(from: HeldFrom | undefined, projectId: string, mycoHome: string): boolean {
  const folders = readNoted(mycoHome)?.folders;
  if (!from || !folders) return !from;
  const sends = (one: Noted): boolean => !one.left && one.projectId === projectId;
  const own = folders[from.id!];
  if (own) return sends(own);
  const there = Object.entries(folders).filter(([, one]) => sends(one));
  return !there[0] || there.some(([id, one]) => !another(from, id, one.remote));
}

/** Whether two remotes may name one repository. A host without a dot is a name from someone's own SSH or git settings, for any host. */
function mayBeSame(one: string | null, other: string | null): boolean {
  if (one === other || one === null || other === null) return one === other;
  const a = one.indexOf('/'), b = other.indexOf('/');
  return a > 0 && b > 0 && one.slice(a).toLowerCase() === other.slice(b).toLowerCase() && !(one.slice(0, a).includes('.') && other.slice(0, b).includes('.'));
}

/**
 * What is at `root`, where a connected repository was noted: `other` where it is certainly another repository, `same`
 * where it is that one with something new to note (a new clone, or a changed remote), or may be, and `first` where it is
 * one that nothing is decided for in a folder that held another. Null for nothing new.
 */
export function foundAt(root: string, mycoHome: string): 'same' | 'other' | 'first' | null {
  const id = gitFolderId(root), noted = readNoted(mycoHome);
  if (noted === null) return null;
  const identity = canonicalRootIdentity(root), replaced = noted.replaced?.[identity];
  const met = replaced?.undecided, own = id === null ? undefined : noted.folders[id], latest = lastAt(noted, identity), last = met ?? own ?? latest;
  // One that was decided about in another folder is followed from there.
  if (own !== undefined && own.root !== identity) return null;
  if (last === undefined) return id !== null && replaced !== undefined ? 'first' : null;
  if (met === undefined && (last as Noted).left !== undefined && (last as Noted).left!.projectGone !== true) return null;
  // The folder was made again, and has no repository yet.
  if (id === null) return last.within !== undefined && pathIsAbsent(path.join(root, '.git')) && ![null, last.within].includes(directoryId(root)) ? 'other' : null;
  const remote = remoteOf(root);
  // With nothing decided for it, what is new of it is noted as of the first one.
  const same = met === undefined ? 'same' : 'first';
  if (met === undefined ? own !== undefined && own === latest : met.id === id) return remote === undefined || last.remote === remote ? null : same;
  return remote === undefined || last.remote === undefined || mayBeSame(last.remote, remote) ? same : 'other';
}

/**
 * Note that another repository is at `root` since `at`: from here on the folder has a new key. Where that one is `decided`
 * about, the one met there before it stays noted until that decision is, so that a stop in between still finds it due.
 * Caller holds the registry lock.
 */
export function noteReplaced(root: string, at: number, mycoHome: string, decided: boolean): void {
  const identity = canonicalRootIdentity(root);
  changeNoted(mycoHome, (noted) => {
    const undecided = decided ? noted.replaced?.[identity]?.undecided : undefined;
    noted.replaced = { ...noted.replaced, [identity]: { at, key: crypto.randomUUID(), ...(undecided === undefined ? {} : { undecided }) } };
  });
}

/** Note the repository at `root` before anything is decided for it, so that the next one there is told from it. Caller holds the registry lock. */
export function noteUndecided(root: string, mycoHome: string): void {
  const id = gitFolderId(root), identity = canonicalRootIdentity(root);
  if (id !== null) changeNoted(mycoHome, ({ folders, replaced }) => {
    delete folders[id];
    const here = replaced?.[identity];
    if (here !== undefined) here.undecided = { id, ...factsOf(root, here.undecided) };
  });
}

/** What the key of the folder `identity` is made with beside its path, since another repository came there; null where none did. */
export const replacedKey = (identity: string, mycoHome: string): string | null => readNoted(mycoHome)?.replaced?.[identity]?.key ?? null;

/** Note what was decided for the repository at `root`, or for the one that was there where none is now. Caller holds the registry lock. */
export function noteDecision(root: string, decision: FolderDecision, mycoHome: string): void {
  const id = gitFolderId(root), identity = canonicalRootIdentity(root);
  changeNoted(mycoHome, (record) => {
    const noted = record.folders, replaced = record.replaced?.[identity], met = replaced?.undecided;
    delete replaced?.undecided;
    const here = Object.keys(noted).filter((one) => noted[one]!.root === identity), movedAt = lastAt(record, identity)?.movedAt;
    // With no repository there, it is decided for the last one that was: those before it are elsewhere.
    const one = id ?? met?.id ?? here.at(-1);
    if (one !== undefined) {
      const was: Facts | undefined = met?.id === one ? met : noted[one];
      // The one that is there now is the last of its path.
      delete noted[one];
      noted[one] = { root: identity, ...decision, movedAt, ...(id === null ? { remote: was?.remote, within: was?.within } : factsOf(root, was)) };
    }
    for (const old of here.filter((one) => one !== id).slice(0, -NOTED_PER_ROOT)) delete noted[old];
  });
}

/** Note that the repository at `root` was moved there. Caller holds the registry lock, and has noted what was decided for it. */
export function noteMovedHere(root: string, now: number, mycoHome: string): void {
  const id = gitFolderId(root);
  changeNoted(mycoHome, ({ folders }) => { if (id !== null && folders[id] !== undefined) folders[id]!.movedAt = now; });
}

/** Until when the folder at `root` held another repository, or may have: what is of that time is not of this one. Null where it held none. */
export function anotherUntil(root: string, mycoHome: string): number | null {
  const id = gitFolderId(root), noted = readNoted(mycoHome);
  if (noted === null) return id === null ? null : Infinity;
  const identity = canonicalRootIdentity(root);
  const until = Math.max(noted.replaced?.[identity]?.at ?? 0, lastAt(noted, identity)?.movedAt ?? 0);
  return until === 0 ? null : until;
}

/** Whether what was kept for the folder at `root` since `at` is of a repository that was there before this one, or may be. */
export function keptForAnother(root: string, at: number, mycoHome: string): boolean {
  const until = anotherUntil(root, mycoHome);
  return until !== null && at <= until;
}

/** Whether the repositories connected or left before Myco noted these facts still have to be noted. */
export function earlierDecisionsDue(mycoHome: string): boolean {
  const noted = readNoted(mycoHome);
  return noted !== null && noted.facts === undefined;
}

/** Note those repositories, once `all` of them could be read. What was decided and is noted already stands, and gets the facts it lacks. Caller holds the registry lock. */
export function noteEarlierDecisions(earlier: ReadonlyArray<{ root: string; decision: FolderDecision }>, all: boolean, mycoHome: string): void {
  changeNoted(mycoHome, (record) => {
    for (const { root, decision } of earlier) {
      const id = gitFolderId(root), identity = canonicalRootIdentity(root), last = lastAt(record, identity);
      // Neither this repository nor another is noted there, or this one is.
      if (id !== null && record.folders[id] === last) record.folders[id] = { ...(last ?? { root: identity, ...decision }), ...factsOf(root, last) };
    }
    if (all) record.facts = true;
  });
}

/** Signing out of a server keeps out every repository that sent there, as it does the connected ones. Caller holds the registry lock. */
export function noteServerLeft(isServer: (serverUrl: string) => boolean, mycoHome: string): void {
  changeNoted(mycoHome, ({ folders }) => {
    for (const one of Object.values(folders)) if (one.left === undefined && one.serverUrl !== undefined && isServer(one.serverUrl)) one.left = { explicitJoinOnly: true };
  });
}

/**
 * What was decided for the repository at `root` in the folder it was moved here from, or in this one before another was
 * connected or kept out here meanwhile; null where neither is so.
 */
export function decidedBeforeMove(root: string, mycoHome: string): Noted | 'unavailable' | null {
  const id = gitFolderId(root);
  if (id === null) return null;
  const noted = readNoted(mycoHome);
  if (noted === null) return 'unavailable';
  const before = noted.folders[id];
  if (before === undefined) return null;
  const identity = canonicalRootIdentity(root);
  if (before.root !== identity) return gitFolderId(before.root) === id ? null : before;
  if (noted.replaced?.[identity]?.undecided !== undefined) return before;
  const last = lastAt(noted, identity)!;
  return last.serverUrl === before.serverUrl && last.projectId === before.projectId && isDeepStrictEqual(last.left, before.left) ? null : before;
}
