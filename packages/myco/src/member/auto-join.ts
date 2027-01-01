/**
 * Auto-join (#1547): a git repository this machine meets with no connection of its own joins the machine's default
 * Deployment by itself, the first time a hook runs in it.
 *
 * The hook never waits on the join. It decides from what is on disk alone, in this order:
 * - a repository the machine never captures (a temporary folder, an agent's or Myco's own home, the home folder, a
 *   folder with no git work tree) is left as it is, silently;
 * - any other spools what the hook captures into the repository's pending spool (`pending.ts`), until the join has
 *   found it outside the folders the machine captures (`capture.auto_join_roots`) and not told to connect from "Needs
 *   you" (`capture.connect_roots`), and the folders this machine last cached agree: the cache can be older than the
 *   Deployment's folders, which the join reads fresh.
 * Then, when the repository is due an attempt, the hook asks for one (`requestJoin`) and kicks the member helper's join
 * bucket (`JOIN_BUCKET`, `member/helper.ts`), started apart from the hook as every helper is. The helper asks the
 * Deployment, records what it answered, and on a join moves the pending capture into the project's spool and delivers
 * it. One helper holds the bucket at a time, and an attempt holds the repository's lock
 * (`takeRepositoryLock`, a `LifecycleLock` the system lets go of when its holder dies), so an attempt run by hand never
 * races it; a connection `myco member join` writes meanwhile is the one that stands (the registry lock).
 *
 * A repository that did not join, or lies outside the folders, is named to the person once per Deployment and session, in the answer
 * of a hook whose answer reaches the agent.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ENCLOSING_FOLDERS_MAX, HELD_CAPTURE_TTL_DAYS, REPOSITORY_HELD, REPOSITORY_LABEL_MAX, repositoryLabelRefusal, type EnclosingFolder, type HeldState, type UncapturedReason } from '@goondocks/myco-shared/member-protocol';
import { sha256 } from '../utils/sha256.js';
import { resolveRepositoryProjectRoot, isSafeProjectRoot } from '../project-root.js';
import { canonicalPath, canonicalRootIdentity, rootIdentityMayMatch } from '../utils/git-files.js';
import { cacheFolders, temporaryFolders, isAgentScratchDirectory } from '../utils/temporary-folders.js';
import { pathWithin } from '../utils/path-within.js';
export { temporaryFolders } from '../utils/temporary-folders.js';
import { HOOK_CONFIG } from '../hooks/hook-config.generated.js';
import { movedSettingsFolders } from './settings-folder-paths.js';
import { repositoryRemote } from '@myco/utils/git.js';
import { keptRepositoryName } from './git-facts.js';
import { assertDecisionsReadable, noteDecision, replacedKey } from './git-folders.js';
import { LifecycleLock, type LockHandle } from '../utils/lifecycle-lock.js';
import { assertMemberPathContained, ensureMemberDir, memberRoot, pathIsAbsent, readPrivateJson, reportSkippedPrivateFile, writePrivateFileAtomic } from './store.js';
import { PENDING_MAX_RECORDS, type HeldEnd } from './pending.js';
import { machineAutoJoinLeaves, type AutoJoinLeaves } from './machine-settings.js';
import type { ServerHold } from './server-hold.js';
import { isProjectId } from './constants.js';
import { waitsForAnother, type Login } from './session-owner.js';
import { acquireRegistryLock, deploymentKeyFor, deploymentUrl, listDeploymentMembershipsResult, readDeploymentMembership, readRegistryEntryResult, withRegistryLock, type RegistryEntry } from './registry.js';


export const AUTO_JOIN_DIRNAME = 'auto-join';
/**
 * How long after an attempt that did not join the next hook in the repository may try again: a repository connected
 * from "Needs you" joins at the first hook past it, and one still refused costs one request of a detached process.
 */
export const AUTO_JOIN_RETRY_MS = 2 * 60 * 1000;
/** How often a repository outside the folders is reported again while it keeps being met. */
export const UNCAPTURED_REPORT_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** How long a session's notice marker is kept: past it, the session is long over. */
const NOTICE_MARKER_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;
const STATE_VERSION = 1;
const SWEEP_MARKER = 'sweep.json';
const REQUESTS_DIRNAME = 'requests';
const IMPORTS_DIRNAME = 'imports';
const ROOT_KEY_PATTERN = /^[0-9a-f]{16,64}$/;
const DEPLOYMENT_KEY_PATTERN = /^[0-9a-f]{16,64}$/;

function readDirectoryIfPresent(dir: string): string[] | null {
  try { return fs.readdirSync(dir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && pathIsAbsent(dir)) return null;
    throw error;
  }
}

function directoryPresent(dir: string): boolean {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(dir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && pathIsAbsent(dir)) return false;
    throw error;
  }
  if (!stat.isDirectory()) throw new Error(`Auto-join directory unavailable: ${dir}`);
  return true;
}

function scopedFile(bucket: string, rootKey: string, mycoHome: string, serverUrl?: string, projectId?: string): string {
  if (!ROOT_KEY_PATTERN.test(rootKey)) throw new Error('Invalid auto-join repository key');
  if (projectId !== undefined && !isProjectId(projectId)) throw new Error('Invalid auto-join project id');
  return path.join(autoJoinDir(mycoHome), bucket, ...(serverUrl === undefined ? [] : [deploymentKeyFor(serverUrl)]),
    ...(projectId === undefined ? [] : [projectId]), `${rootKey}.json`);
}

function scopedFiles(bucket: string, rootKey: string, mycoHome: string, projects = false): string[] {
  if (!ROOT_KEY_PATTERN.test(rootKey)) throw new Error('Invalid auto-join repository key');
  const base = path.join(autoJoinDir(mycoHome), bucket);
  const names = readDirectoryIfPresent(base);
  if (names === null) return [];
  const deployments = names.filter((name) => DEPLOYMENT_KEY_PATTERN.test(name));
  const files: string[] = [];
  for (const deployment of deployments) {
    const dir = path.join(base, deployment);
    if (!directoryPresent(dir)) continue;
    if (!projects) { files.push(path.join(dir, `${rootKey}.json`)); continue; }
    const leaves = readDirectoryIfPresent(dir);
    if (leaves === null) continue;
    const projectIds = leaves.filter(isProjectId);
    for (const projectId of projectIds) {
      if (directoryPresent(path.join(dir, projectId))) files.push(path.join(dir, projectId, `${rootKey}.json`));
    }
  }
  for (const file of files) assertMemberPathContained(file, mycoHome);
  return files.sort((a, b) => a.length - b.length);
}

function latestByRoute<T extends { rootKey: string; serverUrl?: string; projectId?: string; at: number }>(
  rows: readonly T[], includeProject: boolean,
): T[] {
  const latest = new Map<string, T>();
  for (const row of rows) {
    const key = `${row.serverUrl === undefined ? '' : deploymentUrl(row.serverUrl)}\0${includeProject ? row.projectId ?? '' : ''}\0${row.rootKey}`;
    if ((latest.get(key)?.at ?? -Infinity) <= row.at) latest.set(key, row);
  }
  return [...latest.values()].sort((a, b) => a.at - b.at);
}

function listedFiles(bucket: string, mycoHome: string, projects = false): string[] {
  const base = path.join(autoJoinDir(mycoHome), bucket);
  const names = readDirectoryIfPresent(base);
  if (names === null) return [];
  const files: string[] = [];
  for (const name of names) {
    if (ROOT_KEY_PATTERN.test(name.slice(0, -'.json'.length)) && name.endsWith('.json')) {
      files.push(path.join(base, name));
      continue;
    }
    if (!DEPLOYMENT_KEY_PATTERN.test(name)) continue;
    const dir = path.join(base, name);
    if (!directoryPresent(dir)) continue;
    const leaves = readDirectoryIfPresent(dir);
    if (leaves === null) continue;
    for (const leaf of leaves) {
      if (projects) {
        if (!isProjectId(leaf)) continue;
        const projectDir = path.join(dir, leaf);
        if (!directoryPresent(projectDir)) continue;
        const nested = readDirectoryIfPresent(projectDir);
        if (nested === null) continue;
        for (const file of nested) if (ROOT_KEY_PATTERN.test(file.slice(0, -'.json'.length)) && file.endsWith('.json')) files.push(path.join(dir, leaf, file));
      } else if (ROOT_KEY_PATTERN.test(leaf.slice(0, -'.json'.length)) && leaf.endsWith('.json')) files.push(path.join(dir, leaf));
    }
  }
  for (const file of files) assertMemberPathContained(file, mycoHome);
  return files.sort((a, b) => a.length - b.length);
}

/**
 * The member helper's bucket for repositories joining a project (`member/helper.ts`): its lock and marks live in the
 * auto-join folder. The `:` keeps it apart from every project id, which never holds one (`PROJECT_ID_PATTERN`).
 */
export const JOIN_BUCKET = ':auto-join';

/** A repository as auto-join names it: its root on this machine, the key derived from it, its folder name and its remote. */
export interface Repository {
  root: string;
  rootKey: string;
  label: string;
  remote: string | null;
}

/** Where a repository stands for joining on this machine. Whether its person is asked about it is `askedAbout`'s alone. */
export type Placement = 'eligible' | 'connected' | 'outside_folders';

/** What the last attempt for a repository came to. */
export type AutoJoinOutcome = 'joined' | 'missed' | 'outside_folders' | 'unreachable';

export interface AutoJoinState {
  version: number;
  root: string;
  rootKey: string;
  label: string;
  outcome: AutoJoinOutcome;
  /** Why a repository did not join: the Deployment's reason, or the machine's own. */
  reason?: UncapturedReason;
  /** The Deployment's words for why, where it gave them. */
  detail?: string;
  /** The repository's address belongs to a Project its person is not in. */
  heldElsewhere?: true;
  projectId?: string;
  serverUrl: string;
  attemptAt: number;
  /** The member the attempt was made as: its answer and its wait are theirs alone. */
  memberId?: string;
  /** When the next attempt is due, after a miss: backed off while the same miss repeats under the same settings. */
  nextAttemptAt?: number;
  /** Why the Deployment could not answer the last attempt, where it took nothing for now. */
  hold?: ServerHold;
  /** How many attempts in a row came to the same miss under the same settings. */
  repeats?: number;
  /** Where the settings the attempt read placed the repository, and what they told it to connect to: a hook whose cached settings disagree tries again at once. */
  placement?: Placement;
  connectTo?: string | null;
  /** When this machine last reported the repository for "Needs you", and the hold it reported then. */
  reportedAt?: number;
  reportedHeld?: HeldState;
  /** Another repository took its folder, so that what was reported is withdrawn. */
  replaced?: true;
  /** `false` where the settings the attempt read say its person is never asked about it. */
  asked?: false;
  /** When the Deployment took this machine's word that the repository is never to be asked about. */
  quietAt?: number;
  /** The last attempt suppressed a connection through a local origin. */
  quietOrigin?: true;
  /** A connection through a local origin requires acknowledgment from the reporting Deployment. */
  originReportPending?: true;
  mcpReady?: string[];
}

/** This machine's saved records, held for one piece of work: the key and folder of each, and the repository that folder was. */
interface RepositoryRecords { home: string; recorded?: Array<{ root: string; rootKey: string; identity: string | null }> }
const repositoryRecords = new AsyncLocalStorage<RepositoryRecords>();
const heldRecords = (mycoHome: string): RepositoryRecords | undefined => {
  const held = repositoryRecords.getStore();
  return held?.home === path.resolve(mycoHome) ? held : undefined;
};

/**
 * Run `work` listing this machine's saved records once. What `work` adds or forgets is seen at once. The list only says
 * which records are worth a look: whether one names a repository, and what it holds, are read again where it is decided
 * on. A key another process saves meanwhile is the repository's current one, which needs no record to be known.
 */
export function withRepositoryRecords<T>(mycoHome: string, work: () => T): T {
  return heldRecords(mycoHome) === undefined ? repositoryRecords.run({ home: path.resolve(mycoHome) }, work) : work();
}

const SALT_FILE = 'salt';
/** A salt as it is written: 32 random bytes, as hex. Anything else is one still being written, or one a crash cut short. */
const SALT_SHAPE = /^[0-9a-f]{64}$/;
/** How long a read waits for a salt another process is placing. */
const SALT_WAIT_MS = 500;

/**
 * This machine's salt for repository keys: random, made once, and never sent anywhere. A key derived from a path alone
 * would let anyone holding the Deployment's rows confirm a guessed path; salted per machine, it names a repository on
 * that machine and nothing more.
 *
 * It appears whole or not at all: it is written to a file of its own and linked into place, so a reader never sees a
 * part of one, and racing writers place one between them. A salt file that is not one whole salt (left by a crash of a
 * build that wrote in place) is never hashed with: it is waited on briefly, then replaced.
 */
export function machineSalt(mycoHome: string): string {
  const file = path.join(autoJoinDir(mycoHome), SALT_FILE);
  const read = (): string | null => {
    try {
      const salt = fs.readFileSync(file, 'utf-8').trim();
      return SALT_SHAPE.test(salt) ? salt : null;
    } catch {
      return null;
    }
  };
  const held = read();
  if (held !== null) return held;
  ensureMemberDir(autoJoinDir(mycoHome), mycoHome);
  const fresh = path.join(autoJoinDir(mycoHome), `.salt-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  fs.writeFileSync(fresh, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  try {
    try {
      fs.linkSync(fresh, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // Another salt is in place, or a broken one: a whole one is used; a broken one is waited on, then replaced.
      const deadline = Date.now() + SALT_WAIT_MS;
      while (read() === null && Date.now() < deadline) { /* another process is placing it */ }
      if (read() === null) fs.renameSync(fresh, file);
    }
  } finally {
    fs.rmSync(fresh, { force: true });
  }
  const placed = read();
  if (placed === null) throw new Error(`machineSalt: ${file} holds no salt`);
  return placed;
}

interface RootKeyContext { home: string; identity: string; key: string; keys: Set<string> }
const rootKeyContexts = new Map<string, RootKeyContext>();
const rootContextKey = (rootKey: string, mycoHome: string): string => `${path.resolve(mycoHome)}\0${rootKey}`;
const saltedRootKey = (root: string, mycoHome: string, salt = machineSalt(mycoHome)): string => sha256(`${salt}\0${root}`).slice(0, 32);

function rootKeyContext(root: string, mycoHome: string): RootKeyContext {
  const identity = canonicalRootIdentity(root), replaced = replacedKey(identity, mycoHome), salt = machineSalt(mycoHome);
  // Another repository came to this folder: nothing kept under a key of the one before is this one's.
  if (replaced !== null) {
    const own = saltedRootKey(`${identity}\0${replaced}`, mycoHome, salt);
    return { home: path.resolve(mycoHome), identity, key: own, keys: new Set([own]) };
  }
  const key = saltedRootKey(identity, mycoHome, salt);
  return { home: path.resolve(mycoHome), identity, key, keys: new Set([key, saltedRootKey(real(root), mycoHome, salt), saltedRootKey(real(canonicalPath(root)), mycoHome, salt)]) };
}

function rememberRootKey(root: string, mycoHome: string, persistedKey?: string): RootKeyContext {
  const context = rootKeyContext(root, mycoHome);
  for (const known of rootKeyContexts.values()) if (known.home === context.home && known.identity === context.identity && known.key === context.key) for (const key of known.keys) context.keys.add(key);
  for (const key of context.keys) {
    const owner = rootKeyContexts.get(rootContextKey(key, mycoHome));
    if (owner !== undefined && owner.identity !== context.identity) context.keys.delete(key);
  }
  if (persistedKey !== undefined && !context.keys.has(persistedKey)) throw new Error('Saved repository identity changed; record retained');
  rootKeyContexts.set(rootContextKey(context.key, mycoHome), context);
  if (persistedKey !== undefined) rootKeyContexts.set(rootContextKey(persistedKey, mycoHome), context);
  return context;
}

/** Machine capture settings and registry bindings share one canonical root identity. */
export function rootKeyFor(root: string, mycoHome: string): string {
  return rememberRootKey(root, mycoHome).key;
}

/** A persisted key must name the current physical repository under the current or legacy hash. */
export function rootKeyMatches(rootKey: string, root: string, mycoHome: string): boolean {
  if (!ROOT_KEY_PATTERN.test(rootKey)) return false;
  try {
    const context = rootKeyContext(root, mycoHome);
    const owner = rootKeyContexts.get(rootContextKey(rootKey, mycoHome));
    return context.keys.has(rootKey) && (owner === undefined || owner.identity === context.identity);
  } catch { return false; }
}

function recordedRootKeys(mycoHome: string): Array<{ root: string; rootKey: string; identity: string | null }> {
  const held = heldRecords(mycoHome);
  if (held?.recorded !== undefined) return held.recorded;
  // What is still to be withdrawn of one that was in a folder before names nothing of the one there now.
  const recorded = [...listAutoJoinStates(mycoHome).filter((state) => !state.replaced),
    ...listLeftRepositories(mycoHome).flatMap(mark => 'root' in mark && mark.root !== undefined ? [{ root: mark.root, rootKey: mark.key }] : [])]
    .map(({ root, rootKey }) => {
      try { return { root, rootKey, identity: canonicalRootIdentity(root) }; } catch { return { root, rootKey, identity: null }; }
    });
  if (held !== undefined) held.recorded = recorded;
  return recorded;
}

/** Called before records are saved or forgotten: the list is read again, unless it already says exactly what is saved. */
function recordsChanged(mycoHome: string, saved?: { root: string; rootKey: string }): void {
  const held = heldRecords(mycoHome);
  const same = saved === undefined ? [] : held?.recorded?.filter(record => record.rootKey === saved.rootKey) ?? [];
  if (held !== undefined && (same.length === 0 || same.some(record => record.root !== saved!.root))) held.recorded = undefined;
}

function compatibleRootKeys(rootKey: string, mycoHome: string): string[] {
  const context = rootKeyContexts.get(rootContextKey(rootKey, mycoHome));
  if (context === undefined) return [rootKey];
  const keys = new Set(context.keys);
  for (const record of recordedRootKeys(mycoHome)) {
    if (record.identity !== context.identity || keys.has(record.rootKey)) continue;
    // Since another repository came to the folder, its key is no name for the one before.
    if (rootKeyMatches(record.rootKey, record.root, mycoHome) && canonicalRootIdentity(record.root) === context.identity
      && rootKeyContext(record.root, mycoHome).key === context.key) keys.add(record.rootKey);
  }
  return [...keys];
}

/** Current and validated persisted keys naming one repository. */
export function rootKeysFor(root: string, mycoHome: string): string[] {
  return compatibleRootKeys(rootKeyFor(root, mycoHome), mycoHome);
}

/** Orphaned settings are reported once per saved key, with a user resolution command. */
export function autoJoinIdentityIssues(mycoHome: string): Array<{ kind: 'opt-out' | 'choice'; key: string; root?: string; message: string }> {
  const records = recordedRootKeys(mycoHome);
  const issues: ReturnType<typeof autoJoinIdentityIssues> = [];
  for (const mark of listLeftRepositories(mycoHome)) {
    if ('error' in mark || mark.root === undefined || !rootKeyMatches(mark.key, mark.root, mycoHome)) {
      issues.push({ kind: 'opt-out', key: mark.key, root: 'root' in mark ? mark.root : undefined,
        message: `Saved opt-out for ${'root' in mark && mark.root ? mark.root : 'repository key ' + mark.key} needs review. Run \`myco member join\` from the affected repository to reconnect.` });
    }
  }
  for (const membership of listDeploymentMembershipsResult(mycoHome).memberships) for (const key of Object.keys(machineAutoJoinLeaves(membership.serverUrl, mycoHome).connectRoots)) {
    const record = records.find(record => record.rootKey === key);
    // A choice for a folder this machine holds no record of names nowhere a person can go; it joins nothing until a hook runs there.
    if (record === undefined || rootKeyMatches(key, record.root, mycoHome)) continue;
    issues.push({ kind: 'choice', key, root: record.root,
      message: `Saved Myco connection for ${record.root} needs review on ${membership.serverUrl}. Run \`myco member join\` from that folder to choose its connection.` });
  }
  return [...new Map(issues.map(issue => [issue.kind + ':' + issue.key, issue])).values()];
}

/** Saved connection choices follow proven aliases; an unattributed choice cannot become a default join. */
export function autoJoinLeavesFor(rootKey: string, serverUrl: string, mycoHome: string): AutoJoinLeaves & { connectionRootKey: string | null } {
  const leaves = machineAutoJoinLeaves(serverUrl, mycoHome);
  const keys = compatibleRootKeys(rootKey, mycoHome).filter(key => Object.prototype.hasOwnProperty.call(leaves.connectRoots, key));
  const choices = [...new Set(keys.map(key => leaves.connectRoots[key]!))];
  if (choices.length > 1) throw new Error('This folder has different saved Myco connections. Choose its connection before connecting automatically.');
  const context = rootKeyContexts.get(rootContextKey(rootKey, mycoHome));
  if (context !== undefined && recordedRootKeys(mycoHome).some(record => Object.prototype.hasOwnProperty.call(leaves.connectRoots, record.rootKey)
    && !keys.includes(record.rootKey) && rootIdentityMayMatch(record.root, context.identity))) {
    throw new Error('A saved Myco connection for this folder has an unavailable identity. Run `myco member join` here to choose its connection.');
  }
  return { ...leaves, ...(choices.length === 1 ? { connectRoots: { ...leaves.connectRoots, [rootKey]: choices[0]! } } : {}), connectionRootKey: keys.includes(rootKey) ? rootKey : keys[0] ?? null };
}

export function autoJoinDir(mycoHome: string): string {
  return path.join(memberRoot(mycoHome), AUTO_JOIN_DIRNAME);
}

const statePath = (rootKey: string, mycoHome: string, serverUrl?: string): string => serverUrl === undefined
  ? path.join(autoJoinDir(mycoHome), `${rootKey}.json`)
  : scopedFile('states', rootKey, mycoHome, serverUrl);
const lockPath = (rootKey: string, mycoHome: string): string => path.join(autoJoinDir(mycoHome), `${rootKey}.lock`);

/**
 * The repository at `root`: its key and repository name, and the remote `origin` names, or the first remote it has, as one
 * name with no credentials, port or scheme in it (`normalizeRemote`). A remote that is not one is none.
 */
export function repositoryAt(root: string, mycoHome: string): Repository {
  const resolved = resolveRepositoryProjectRoot(root) ?? path.resolve(root);
  const remote = repositoryRemote(resolved);
  return { root: resolved, rootKey: rootKeyFor(resolved, mycoHome), label: keptRepositoryName(resolved, { remote }), remote };
}

/** `target` with its links read, where it can be; as given where it cannot. */
function real(target: string): string {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

/** Whether `child` is `parent` or lies beneath it. */
function within(child: string, parent: string): boolean {
  return pathWithin(parent, child) !== null;
}

/**
 * Whether the machine never captures the repository at `root` and never mentions it: no git work tree, the home
 * folder or the filesystem root, a temporary or cache folder, an agent's own home or a settings folder a person moved it to,
 * or a Myco home (where the worker's runs live).
 */
export function silentRepository(root: string, opts: { mycoHome: string; env?: NodeJS.ProcessEnv; home?: string }): boolean {
  const env = opts.env ?? process.env;
  if (isAgentScratchDirectory(root, env) || !isSafeProjectRoot(root, env)) return true;
  const home = real(opts.home ?? os.homedir());
  const at = real(root);
  if ([...temporaryFolders(env), ...cacheFolders(home, env)].some((dir) => within(at, real(dir)))) return true;
  if (AGENT_HOMES.some((dir) => within(at, path.join(home, dir)))) return true;
  if (movedSettingsFolders(opts.mycoHome, env).some((dir) => within(at, real(dir)))) return true;
  if (within(at, real(opts.mycoHome))) return true;
  // Every Myco home directly under the home folder: the default home and any separately named homes.
  return pathWithin(home, at)?.split(path.sep)[0]!.startsWith('.myco') ?? false;
}

/**
 * Every agent's own home under the home folder, from the agents' manifests: the first component of each configuration
 * folder, and of each folder its transcripts are found under.
 */
export const AGENT_HOMES: readonly string[] = [...new Set(Object.values(HOOK_CONFIG).flatMap((agent) => [
  agent.configDir.split('/')[0]!,
  ...(agent.transcriptDiscovery?.roots ?? []).filter((r) => r.startsWith('~/')).map((r) => r.slice(2).split('/')[0]!),
]))].filter((dir) => dir.startsWith('.'));

/**
 * A folder from the capture setting, as a path on this machine: `~/` or `~\` against the home folder on every platform,
 * an absolute one as is. A relative one names nothing.
 */
export function folderOf(entry: string, home: string): string | null {
  if (entry === '~') return home;
  if (entry.startsWith('~/') || entry.startsWith('~\\')) return path.join(home, entry.slice(2));
  return path.isAbsolute(entry) ? entry : null;
}

/** Whether `root` lies in one of the folders a setting names. */
function underAny(root: string, entries: readonly string[], home: string): boolean {
  const at = real(root);
  return entries.map((entry) => folderOf(entry, home)).some((folder) => folder !== null && within(at, real(folder)));
}

/**
 * Where a repository stands for joining: told to connect, or a clone of a connected repository on this machine, its
 * `origin`; under a folder the machine captures; or outside them. A dismissed repository does not follow its origin, nor
 * does one its person is not asked about, unless it lies under a captured folder.
 */
export function placeRepository(
  repo: Pick<Repository, 'root' | 'rootKey'>,
  leaves: Pick<AutoJoinLeaves, 'autoJoinRoots' | 'connectRoots'> & Partial<Pick<AutoJoinLeaves, 'dismissedRoots'>>,
  opts: { home?: string; origin?: { asked: boolean } } = {},
): Placement {
  if (Object.hasOwn(leaves.connectRoots, repo.rootKey)) return 'connected';
  const captured = underAny(repo.root, leaves.autoJoinRoots, opts.home ?? os.homedir());
  if (opts.origin && (captured || opts.origin.asked) && !Object.hasOwn(leaves.dismissedRoots ?? {}, repo.rootKey)) return 'connected';
  return captured ? 'eligible' : 'outside_folders';
}

/** Every folder around `root`, nearest first, in the spelling the disk holds. */
function* foldersAround(root: string): Generator<string> {
  for (let at = canonicalPath(root), parent = path.dirname(at); parent !== at; at = parent, parent = path.dirname(at)) yield parent;
}

const folderKeyFor = (folder: string, mycoHome: string): string => saltedRootKey(canonicalRootIdentity(folder), mycoHome);

/**
 * Whether the person is asked about a repository that did not join: never where they dismissed it, or where it lies in a
 * folder they said never to ask about, by its path or by its key. Where it lies for joining makes no difference.
 */
export function askedAbout(
  repo: Pick<Repository, 'root' | 'rootKey'>, leaves: Pick<AutoJoinLeaves, 'quietRoots' | 'quietFolders' | 'dismissedRoots'>, mycoHome: string, opts: { home?: string } = {},
): boolean {
  if (Object.hasOwn(leaves.dismissedRoots, repo.rootKey) || underAny(repo.root, leaves.quietRoots, opts.home ?? os.homedir())) return false;
  if (Object.keys(leaves.quietFolders).length === 0) return true;
  for (const folder of foldersAround(repo.root)) if (Object.hasOwn(leaves.quietFolders, folderKeyFor(folder, mycoHome))) return false;
  return true;
}

/**
 * The folders around a repository that "Needs you" may group it by, nearest first: none that is, or holds, the home
 * folder or a folder the machine captures, one that cannot be read being known by its spelling. A folder whose name no
 * report may carry is left out. They only name a question, so where they cannot be read there are none.
 */
export function enclosingFolders(root: string, autoJoinRoots: readonly string[], mycoHome: string, opts: { home?: string } = {}): EnclosingFolder[] {
  const home = opts.home ?? os.homedir();
  const bounds = [home, ...autoJoinRoots.flatMap((entry) => folderOf(entry, home) ?? [])].flatMap((folder) => {
    const spelled = real(folder);
    try { return [spelled, canonicalRootIdentity(folder)]; } catch { return [spelled]; }
  });
  const named: EnclosingFolder[] = [];
  try {
    for (const folder of foldersAround(root)) {
      const identity = canonicalRootIdentity(folder);
      if (named.length === ENCLOSING_FOLDERS_MAX || bounds.some((bound) => within(bound, identity) || within(bound, folder))) break;
      const name = path.basename(folder);
      if (repositoryLabelRefusal(name, REPOSITORY_LABEL_MAX) === null) named.push({ key: saltedRootKey(identity, mycoHome), name });
    }
  } catch { return []; }
  return named;
}

function readStateFile(file: string): AutoJoinState | null {
  const read = readPrivateJson<AutoJoinState>(file);
  if (!read.ok) {
    if (read.reason !== 'missing') reportSkippedPrivateFile('auto-join state', file, read);
    return null;
  }
  const value = read.value;
  if (value?.version === STATE_VERSION && typeof value.root === 'string' && typeof value.attemptAt === 'number' && typeof value.outcome === 'string'
    && typeof value.serverUrl === 'string' && ROOT_KEY_PATTERN.test(value.rootKey)
    && (value.mcpReady === undefined || Array.isArray(value.mcpReady) && value.mcpReady.every(agent => typeof agent === 'string'))) return value;
  reportSkippedPrivateFile('auto-join state', file, { reason: 'invalid' });
  return null;
}

export function readAutoJoinState(rootKey: string, mycoHome: string, serverUrl?: string): AutoJoinState | null {
  return compatibleRootKeys(rootKey, mycoHome).flatMap(key => {
    const scoped = serverUrl === undefined ? null : readStateFile(statePath(key, mycoHome, serverUrl));
    const state = scoped ?? readStateFile(statePath(key, mycoHome));
    return state !== null && state.rootKey === key && (serverUrl === undefined || deploymentUrl(state.serverUrl) === deploymentUrl(serverUrl)) ? [state] : [];
  }).sort((a, b) => b.attemptAt - a.attemptAt).map(state => askedAsAnother(state, mycoHome) ? { ...state, nextAttemptAt: state.attemptAt, repeats: 0, hold: undefined } : state)[0] ?? null;
}

/** Whether a repository's last attempt was made as a member other than the one signed in, who is then due one of their own. */
export const askedAsAnother = (state: AutoJoinState, mycoHome: string): boolean =>
  state.outcome !== 'joined' && state.memberId !== undefined && waitsForAnother(state.memberId, readDeploymentMembership(state.serverUrl, mycoHome));

export function writeAutoJoinState(state: Omit<AutoJoinState, 'version'>, mycoHome: string): void {
  const file = statePath(state.rootKey, mycoHome, state.serverUrl);
  ensureMemberDir(path.dirname(file), mycoHome);
  const record: AutoJoinState = { version: STATE_VERSION, ...state, serverUrl: deploymentUrl(state.serverUrl) };
  recordsChanged(mycoHome, state);
  writePrivateFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`);
  const legacy = readStateFile(statePath(state.rootKey, mycoHome));
  if (legacy !== null && deploymentUrl(legacy.serverUrl) === record.serverUrl) fs.rmSync(statePath(state.rootKey, mycoHome), { force: true });
}

/** Forget what auto-join found of a repository, apart from the records to `keep`, and the sessions it counted there. */
export function forgetAutoJoinState(rootKey: string, mycoHome: string, keep: ReadonlySet<string> = new Set()): void {
  recordsChanged(mycoHome);
  fs.rmSync(statePath(rootKey, mycoHome), { force: true });
  for (const file of scopedFiles('states', rootKey, mycoHome)) if (!keep.has(file)) fs.rmSync(file, { force: true });
  fs.rmSync(seenPath(rootKey, mycoHome), { force: true });
  for (const file of scopedFiles('sessions', rootKey, mycoHome)) fs.rmSync(file, { force: true });
}

/** End what was found of a repository another one took the folder of: what a Deployment lists of it stays noted until that is withdrawn. */
export function endAutoJoinState(rootKey: string, mycoHome: string): void {
  const listed = listAutoJoinStates(mycoHome).filter((state) => state.rootKey === rootKey && (state.outcome === 'joined' ? state.originReportPending === true : state.reportedAt !== undefined));
  for (const state of listed) writeAutoJoinState({ ...state, replaced: true }, mycoHome);
  forgetAutoJoinState(rootKey, mycoHome, new Set(listed.map((state) => statePath(rootKey, mycoHome, state.serverUrl))));
}

/** Forget just this Deployment's report bookkeeping. Pending capture has its own retention. */
export function forgetUncapturedReport(state: AutoJoinState, mycoHome: string): void {
  recordsChanged(mycoHome);
  fs.rmSync(statePath(state.rootKey, mycoHome, state.serverUrl), { force: true });
  const legacy = statePath(state.rootKey, mycoHome);
  const saved = readStateFile(legacy);
  if (saved !== null && deploymentUrl(saved.serverUrl) === deploymentUrl(state.serverUrl)) fs.rmSync(legacy, { force: true });
}

/** Every repository auto-join has tried, newest attempt first. */
export function listAutoJoinStates(mycoHome: string): AutoJoinState[] {
  const legacy = (readDirectoryIfPresent(autoJoinDir(mycoHome)) ?? [])
    .filter((name) => /^[0-9a-f]{16,64}\.json$/.test(name)).map((name) => path.join(autoJoinDir(mycoHome), name));
  const byRoute = new Map<string, AutoJoinState>();
  for (const file of [...legacy, ...listedFiles('states', mycoHome)]) {
    const state = readStateFile(file);
    if (state !== null) byRoute.set(`${deploymentUrl(state.serverUrl)}\0${state.rootKey}`, state);
  }
  return [...byRoute.values()].sort((a, b) => b.attemptAt - a.attemptAt);
}

/** Report maintenance continues from the route after the cursor, whether or not that route still holds a state record. */
export function reportMaintenance(mycoHome: string): { states: AutoJoinState[]; checked: (state: AutoJoinState) => void } {
  const file = path.join(autoJoinDir(mycoHome), 'report-maintenance.json');
  assertMemberPathContained(file, mycoHome);
  const read = readPrivateJson<{ after: string }>(file);
  if (!read.ok && read.reason !== 'missing') reportSkippedPrivateFile('auto-join report maintenance', file, read);
  const after = read.ok && typeof read.value?.after === 'string' ? read.value.after : '';
  const key = (state: AutoJoinState) => `${deploymentKeyFor(state.serverUrl)}/${state.rootKey}`;
  const ordered = listAutoJoinStates(mycoHome).filter(needsReportMaintenance)
    .sort((a, b) => key(a).localeCompare(key(b)));
  const next = ordered.findIndex(state => key(state).localeCompare(after) > 0);
  return {
    states: next <= 0 ? ordered : [...ordered.slice(next), ...ordered.slice(0, next)],
    checked: state => {
      ensureMemberDir(path.dirname(file), mycoHome);
      writePrivateFileAtomic(file, `${JSON.stringify({ after: key(state) })}\n`);
    },
  };
}

export const needsReportMaintenance = (state: AutoJoinState): boolean =>
  state.outcome !== 'joined' || state.originReportPending === true;

/** A gone or silent folder, one another repository took, a joined local clone, or a repository no longer asked about can withdraw an outstanding report. */
export function uncapturedWithdrawal(state: AutoJoinState, mycoHome: string): 'withdrawn' | 'quiet' | null {
  if (!needsReportMaintenance(state)) return null;
  if (state.replaced || pathIsAbsent(state.root)) return 'withdrawn';
  if (fs.existsSync(state.root) && silentRepository(state.root, { mycoHome })) return 'withdrawn';
  if (state.originReportPending && readRegistryEntryResult(state.root, mycoHome).status === 'present') return 'withdrawn';
  if (state.outcome === 'joined') return null;
  return state.quietAt === undefined && (state.reportedAt !== undefined || state.asked === false)
    && readRegistryEntryResult(state.root, mycoHome).status === 'missing'
    && !askedAbout(state, machineAutoJoinLeaves(state.serverUrl, mycoHome), mycoHome) ? 'quiet' : null;
}

/** When a repository that did not join is tried again: at once under a clock set back past the last attempt. */
export const attemptDueAt = (state: Pick<AutoJoinState, 'attemptAt' | 'nextAttemptAt'>, now: number): number =>
  now < state.attemptAt ? now : state.nextAttemptAt ?? state.attemptAt + AUTO_JOIN_RETRY_MS;

/** A reported repository can have a new connection on the dashboard during the retry delay. */
export function canConnectOnDashboard(state: AutoJoinState | null): boolean {
  return state?.reportedAt !== undefined && state.asked !== false && !state.heldElsewhere && state.outcome !== 'joined';
}

/** Whether a repository is due an attempt: never tried, or tried and not joined at least `AUTO_JOIN_RETRY_MS` ago. */
export function autoJoinDue(state: AutoJoinState | null, now: number): boolean {
  return state === null || (state.outcome !== 'joined' && now >= attemptDueAt(state, now));
}

/** The longest an attempt that keeps missing waits for the next. */
export const AUTO_JOIN_RETRY_MAX_MS = 60 * 60 * 1000;

/** When the attempt after a miss is due: `AUTO_JOIN_RETRY_MS`, doubling with each repeat of the same miss, to the cap. */
export function nextAttemptAfter(now: number, repeats: number): number {
  return now + Math.min(AUTO_JOIN_RETRY_MS * 2 ** Math.max(0, repeats - 1), AUTO_JOIN_RETRY_MAX_MS);
}

/** Whether the settings a hook holds now place a repository elsewhere than the last attempt found it, or answer otherwise whether its person is asked about it. */
export function settingsMoved(state: AutoJoinState | null, { placement, connectTo, asked }: { placement: Placement; connectTo: string | null; asked: boolean }): boolean {
  if (state === null || state.outcome === 'joined' || state.placement === undefined) return false;
  return state.placement !== placement || (state.connectTo ?? null) !== connectTo || (state.asked !== false) !== asked;
}

/**
 * Take a repository's lock for one attempt, without waiting: null where another attempt (the helper's, `myco member
 * join`, one run by hand) holds it. A `LifecycleLock`: the system lets go of it when its holder dies, so a join that
 * crashed never holds the next off.
 */
export function takeRepositoryLock(rootKey: string, mycoHome: string): LockHandle | null {
  ensureMemberDir(autoJoinDir(mycoHome), mycoHome);
  const taken = LifecycleLock.acquire(lockPath(rootKey, mycoHome), { command: 'myco member auto-join' });
  return taken.acquired ? taken.lock : null;
}

export function sweepDone(mycoHome: string): boolean {
  return fs.existsSync(path.join(autoJoinDir(mycoHome), SWEEP_MARKER));
}

export function markSweepDone(mycoHome: string, now: number): void {
  ensureMemberDir(autoJoinDir(mycoHome), mycoHome);
  writePrivateFileAtomic(path.join(autoJoinDir(mycoHome), SWEEP_MARKER), `${JSON.stringify({ doneAt: now })}\n`);
}

/**
 * Where a repository stands for a join now, by the rule every caller applies (the hook that asks for one, and the
 * helper's pass that makes it): `left` while `myco member leave` holds it and "Needs you" has not connected it since;
 * `due` when never tried, past its backoff, or placed elsewhere by settings newer than the last attempt read; `waiting`
 * otherwise. A repository left and then connected from "Needs you" is no longer left.
 */
export function joinStanding(root: string, rootKey: string, serverUrl: string, mycoHome: string, now: number): {
  standing: 'left' | 'due' | 'waiting' | 'busy'; leaves: AutoJoinLeaves; state: AutoJoinState | null; asked: boolean;
} {
  return withRepositoryRecords(mycoHome, () => {
    const leaves = autoJoinLeavesFor(rootKey, serverUrl, mycoHome);
    const connectTo = Object.prototype.hasOwnProperty.call(leaves.connectRoots, rootKey) ? leaves.connectRoots[rootKey]! : null;
    const state = readAutoJoinState(rootKey, mycoHome, serverUrl);
    const left = leftForConnection(rootKey, mycoHome, connectTo);
    const asked = askedAbout({ root, rootKey }, leaves, mycoHome);
    if (left !== 'ready') return { standing: left, leaves, state, asked };
    const moved = settingsMoved(state, { placement: placeRepository({ root, rootKey }, leaves, { origin: state?.quietOrigin && { asked } }), connectTo, asked });
    return { standing: moved || autoJoinDue(state, now) ? 'due' : 'waiting', leaves, state, asked };
  });
}

/** A repository a hook asked the helper to try joining, when, and for which Deployment. */
export interface JoinRequest { root: string; rootKey: string; at: number; serverUrl?: string }

function verifiedRootRecord<T extends { root: string; rootKey: string }>(value: T, file: string, label: string, mycoHome: string): T[] {
  const physical = canonicalPath(value.root);
  if (rootKeyMatches(value.rootKey, value.root, mycoHome)) {
    rememberRootKey(value.root, mycoHome, value.rootKey);
    return [{ ...value, root: physical }];
  }
  reportSkippedPrivateFile(label, file, { reason: 'invalid', detail: 'repository identity changed; record retained' });
  return [];
}

const requestPath = (rootKey: string, mycoHome: string, serverUrl?: string): string => scopedFile(REQUESTS_DIRNAME, rootKey, mycoHome, serverUrl);

/** Ask the helper to try joining a repository, with the Deployment it was asked for: kept until an attempt is made, one per repository. */
export function requestJoin(root: string, rootKey: string, serverUrl: string, mycoHome: string, now: number): void {
  if (rootKey !== rootKeyFor(root, mycoHome)) throw new Error('Join request repository identity mismatch');
  const file = requestPath(rootKey, mycoHome, serverUrl);
  ensureMemberDir(path.dirname(file), mycoHome);
  writePrivateFileAtomic(file, `${JSON.stringify({ root: canonicalPath(root), rootKey, at: now, serverUrl: deploymentUrl(serverUrl) })}\n`);
}

/** Every repository waiting for an attempt, the oldest asked first. */
export function listJoinRequests(mycoHome: string): JoinRequest[] {
  const rows = listedFiles(REQUESTS_DIRNAME, mycoHome)
    .map((file) => {
      const read = readPrivateJson<JoinRequest>(file);
      if (!read.ok && read.reason !== 'missing') reportSkippedPrivateFile('auto-join request', file, read);
      return { file, read };
    })
    .flatMap(({ file, read }) => {
      if (!read.ok) return [];
      const value = read.value;
      if (typeof value?.root === 'string' && ROOT_KEY_PATTERN.test(value.rootKey)
        && typeof value.at === 'number' && path.basename(file) === `${value.rootKey}.json`
        && (value.serverUrl === undefined || typeof value.serverUrl === 'string')
        && (path.dirname(file) === path.join(autoJoinDir(mycoHome), REQUESTS_DIRNAME)
          || (value.serverUrl !== undefined && path.basename(path.dirname(file)) === deploymentKeyFor(value.serverUrl)))) return verifiedRootRecord(value, file, 'auto-join request', mycoHome);
      reportSkippedPrivateFile('auto-join request', file, { reason: 'invalid' });
      return [];
    });
  return latestByRoute(rows, false);
}

/** Drop a repository's request, once an attempt was made for it: a request asked again meanwhile stays. */
export function clearJoinRequest(request: JoinRequest, mycoHome: string): void {
  for (const file of [requestPath(request.rootKey, mycoHome), ...(request.serverUrl === undefined ? [] : [requestPath(request.rootKey, mycoHome, request.serverUrl)])]) {
    const held = readPrivateJson<JoinRequest>(file);
    if (held.ok && typeof held.value?.at === 'number' && held.value.at <= request.at
      && (held.value.serverUrl === undefined ? request.serverUrl === undefined
        : request.serverUrl !== undefined && deploymentUrl(held.value.serverUrl) === deploymentUrl(request.serverUrl))) fs.rmSync(file, { force: true });
  }
}

/** Drop whatever request a repository holds: it was joined, or left, by other means. */
export function dropJoinRequest(rootKey: string, mycoHome: string, serverUrl?: string): void {
  if (serverUrl === undefined) {
    for (const file of [requestPath(rootKey, mycoHome), ...scopedFiles(REQUESTS_DIRNAME, rootKey, mycoHome)]) fs.rmSync(file, { force: true });
    return;
  }
  fs.rmSync(requestPath(rootKey, mycoHome, serverUrl), { force: true });
  const legacy = requestPath(rootKey, mycoHome);
  const held = readPrivateJson<JoinRequest>(legacy);
  if (held.ok && held.value?.serverUrl !== undefined && deploymentUrl(held.value.serverUrl) === deploymentUrl(serverUrl)) fs.rmSync(legacy, { force: true });
}

/** A joined repository's past sessions, still to bring: the helper's join pass brings them a step at a time. */
export interface PendingImport {
  root: string; rootKey: string; projectId: string; serverUrl: string; at: number; retryAt?: number; attempts?: number;
  terminal?: { at: number; reason: string };
}

/** Connected hooks wake due history work through the same join bucket as unconnected hooks. */
export function pendingImportsDue(mycoHome: string, now: number): boolean {
  return pendingImportWork(mycoHome).some(({ pending }) => pending.terminal === undefined && (pending.retryAt === undefined || pending.retryAt <= now));
}

/** Verified history records with a readable binding decision: work a join pass can attempt or retire. */
export function pendingImportWork(mycoHome: string): Array<{ pending: PendingImport; entry: RegistryEntry | null }> {
  return listPendingImports(mycoHome).flatMap(pending => {
    const binding = readRegistryEntryResult(pending.root, mycoHome, { upgrade: true });
    return binding.status === 'unavailable' ? [] : [{ pending, entry: binding.status === 'present' ? binding.entry : null }];
  });
}

/** The persisted refusal and explicit action that resumes a held history import. */
export function pendingImportHolds(mycoHome: string): Array<{ root: string; message: string }> {
  return listPendingImports(mycoHome).flatMap(pending => pending.terminal === undefined ? [] : [{ root: pending.root,
    message: `history import: ${pending.root} on ${pending.serverUrl} is held (${pending.terminal.reason}); resolve the refusal, then run \`myco member join\` in this repository` }]);
}

const importPath = (rootKey: string, mycoHome: string, route?: Pick<PendingImport, 'serverUrl' | 'projectId'>): string =>
  scopedFile(IMPORTS_DIRNAME, rootKey, mycoHome, route?.serverUrl, route?.projectId);

export function queueImport(record: PendingImport, mycoHome: string): void {
  if (record.rootKey !== rootKeyFor(record.root, mycoHome)) throw new Error('Pending import repository identity mismatch');
  const file = importPath(record.rootKey, mycoHome, record);
  ensureMemberDir(path.dirname(file), mycoHome);
  writePrivateFileAtomic(file, `${JSON.stringify({ ...record, root: canonicalPath(record.root), serverUrl: deploymentUrl(record.serverUrl) })}\n`);
}

/** Stored import records, read without resolving repository paths. */
function* pendingImportRecords(mycoHome: string): Generator<{ file: string; value: PendingImport }> {
  for (const file of listedFiles(IMPORTS_DIRNAME, mycoHome, true)) {
    const read = readPrivateJson<PendingImport>(file);
    if (!read.ok && read.reason !== 'missing') reportSkippedPrivateFile('pending import', file, read);
    if (!read.ok) continue;
    const value = read.value;
    if (typeof value?.root === 'string' && ROOT_KEY_PATTERN.test(value.rootKey)
      && isProjectId(value.projectId) && typeof value.serverUrl === 'string' && typeof value.at === 'number'
      && (value.retryAt === undefined || Number.isFinite(value.retryAt))
      && (value.attempts === undefined || (Number.isSafeInteger(value.attempts) && value.attempts >= 0))
      && (value.terminal === undefined || (value.terminal !== null && Number.isFinite(value.terminal.at) && typeof value.terminal.reason === 'string'))
      && path.basename(file) === `${value.rootKey}.json`
      && (path.dirname(file) === path.join(autoJoinDir(mycoHome), IMPORTS_DIRNAME)
        || (path.basename(path.dirname(file)) === value.projectId
          && path.basename(path.dirname(path.dirname(file))) === deploymentKeyFor(value.serverUrl)))) yield { file, value };
    else reportSkippedPrivateFile('pending import', file, { reason: 'invalid' });
  }
}

/** Every joined repository whose past sessions are still to bring, the oldest joined first. */
export function listPendingImports(mycoHome: string): PendingImport[] {
  const rows = [...pendingImportRecords(mycoHome)].flatMap(({ file, value }) => verifiedRootRecord(value, file, 'pending import', mycoHome));
  return latestByRoute(rows, true);
}

export function clearPendingImport(rootKey: string, mycoHome: string, route?: Pick<PendingImport, 'serverUrl' | 'projectId'> & Partial<Pick<PendingImport, 'at'>>): void {
  if (route === undefined) {
    for (const file of [importPath(rootKey, mycoHome), ...scopedFiles(IMPORTS_DIRNAME, rootKey, mycoHome, true)]) fs.rmSync(file, { force: true });
    return;
  }
  const scoped = importPath(rootKey, mycoHome, route);
  const current = readPrivateJson<PendingImport>(scoped);
  if (current.ok && (route.at === undefined || current.value?.at === route.at)) fs.rmSync(scoped, { force: true });
  const legacy = importPath(rootKey, mycoHome);
  const held = readPrivateJson<PendingImport>(legacy);
  if (held.ok && held.value?.projectId === route.projectId && typeof held.value.serverUrl === 'string'
    && deploymentUrl(held.value.serverUrl) === deploymentUrl(route.serverUrl)
    && (route.at === undefined || held.value.at <= route.at)) fs.rmSync(legacy, { force: true });
}

const CONNECT_HINT = 'or run `myco member join` in it';

/**
 * What the person is told about a repository that is not captured, as the last attempt found it, or null where there is
 * nothing to tell: a repository that joined, one they are never asked about, or one whose attempt could not reach the
 * Deployment and is tried again. What is held of it is said too: held for the TTL, or held no more, past the cap or with age.
 */
export function notCapturedNotice(
  state: Pick<AutoJoinState, 'outcome' | 'reason' | 'heldElsewhere' | 'serverUrl'>, { autoJoinRoots, asked }: { autoJoinRoots: readonly string[]; asked: boolean }, end: Pick<HeldEnd, 'held'> | null,
): string | null {
  if (!asked) return null;
  const held = end?.held === 'full'
    ? `What your agents do here is no longer held: this machine held the ${PENDING_MAX_RECORDS} events it keeps for a repository waiting to be connected.`
    : end?.held === 'expired'
      ? `What your agents did here more than ${HELD_CAPTURE_TTL_DAYS} days ago is no longer held; what they do from now on is held until it is connected.`
      : `What your agents do here is held on this machine for ${HELD_CAPTURE_TTL_DAYS} days and delivered once it is connected.`;
  return connectionNotice(state, autoJoinRoots, held);
}

export function connectionNotice(state: Pick<AutoJoinState, 'outcome' | 'reason' | 'heldElsewhere' | 'serverUrl'>, autoJoinRoots: readonly string[], held: string): string | null {
  const where = `"Needs you" on ${state.serverUrl}`;
  if (state.outcome === 'outside_folders') {
    return `Myco is not capturing this repository yet: ${autoJoinRoots.length === 0 ? '' : `it is outside the folders this machine captures (${autoJoinRoots.join(', ')}), and `}Myco could not tell by itself which Project of yours it belongs to. Connect it from ${where}, ${CONNECT_HINT}. ${held}`;
  }
  if (state.outcome !== 'missed') return null;
  if (state.heldElsewhere === true) return `Myco is not capturing this repository yet on ${state.serverUrl}. ${REPOSITORY_HELD} ${held}`;
  switch (state.reason) {
    case 'no_remote': return `Myco is not capturing this repository yet: it has no git remote, so Myco cannot tell which project it belongs to. Connect it from ${where}, ${CONNECT_HINT}. ${held}`;
    case 'auto_create_off': return `Myco is not capturing this repository yet: ${state.serverUrl} creates projects only on its dashboard. An admin can connect it from "Needs you", ${CONNECT_HINT} with --project <name>. ${held}`;
    case 'archived': return `Myco is not capturing this repository yet: the project it belongs to on ${state.serverUrl} is archived. Connect it to another from ${where}, ${CONNECT_HINT}. ${held}`;
    case undefined:
    case 'outside_folders':
    case 'folder_gone':
    case 'refused':
    default: return `Myco is not capturing this repository yet: ${state.serverUrl} did not take it on. Connect it from ${where}, ${CONNECT_HINT}. ${held}`;
  }
}

/**
 * The sessions that met a repository on one Deployment while it had no connection, by a hash of their id, and how many
 * are not yet reported: those of each member who said who they are, and `unreported` of the rest.
 */
interface SeenSessions { seen: string[]; unreported: number; members?: Record<string, number> }
/** The most sessions a repository remembers having met. */
const SEEN_SESSIONS_MAX = 500;
const seenPath = (rootKey: string, mycoHome: string, serverUrl?: string): string => serverUrl === undefined
  ? path.join(autoJoinDir(mycoHome), `${rootKey}.sessions.json`)
  : scopedFile('sessions', rootKey, mycoHome, serverUrl);

function readSeen(rootKey: string, mycoHome: string, serverUrl?: string): SeenSessions {
  const file = seenPath(rootKey, mycoHome, serverUrl);
  const read = readPrivateJson<SeenSessions>(file);
  if (!read.ok && read.reason !== 'missing') reportSkippedPrivateFile('auto-join sessions', file, read);
  return read.ok && Array.isArray(read.value?.seen) && typeof read.value.unreported === 'number' ? read.value : { seen: [], unreported: 0 };
}

const seenSessionId = (sessionId: string): string => sha256(sessionId).slice(0, 16);

/** Whether this session met the repository before it had a connection. */
export function sessionMetUnconnected(rootKey: string, sessionId: string, mycoHome: string, serverUrl: string): boolean {
  return readSeen(rootKey, mycoHome, serverUrl).seen.includes(seenSessionId(sessionId));
}

/** Count a session that met the repository, once. A lost write costs a count, never the hook. */
export function recordSessionSeen(rootKey: string, sessionId: string, mycoHome: string, serverUrl: string | undefined, { memberId }: Login): void {
  try {
    const seen = readSeen(rootKey, mycoHome, serverUrl);
    const id = seenSessionId(sessionId);
    if (seen.seen.includes(id)) return;
    const file = seenPath(rootKey, mycoHome, serverUrl);
    ensureMemberDir(path.dirname(file), mycoHome);
    writePrivateFileAtomic(file, `${JSON.stringify({ ...seen, seen: [...seen.seen, id].slice(-SEEN_SESSIONS_MAX),
      ...(memberId === undefined ? { unreported: seen.unreported + 1 } : { members: { ...seen.members, [memberId]: (seen.members?.[memberId] ?? 0) + 1 } }) })}\n`);
  } catch {
    // Counted at the next session.
  }
}

/** How many sessions `login` may speak of met the repository after its last report. */
export function unreportedSessions(rootKey: string, mycoHome: string, serverUrl: string | undefined, { memberId }: Login): number {
  const seen = readSeen(rootKey, mycoHome, serverUrl);
  return seen.unreported + (memberId === undefined ? 0 : seen.members?.[memberId] ?? 0);
}

/** Note that `count` of the sessions `login` may speak of were reported. */
export function markSessionsReported(rootKey: string, count: number, mycoHome: string, serverUrl: string | undefined, { memberId }: Login): void {
  const seen = readSeen(rootKey, mycoHome, serverUrl);
  const own = memberId === undefined ? 0 : seen.members?.[memberId] ?? 0;
  if (count <= 0 || seen.unreported + own === 0) return;
  writePrivateFileAtomic(seenPath(rootKey, mycoHome, serverUrl), `${JSON.stringify({ ...seen, unreported: Math.max(0, seen.unreported - Math.max(0, count - own)),
    ...(memberId === undefined ? {} : { members: { ...seen.members, [memberId]: Math.max(0, own - count) } }) })}\n`);
}

interface LeftRepository { root: string; serverUrl?: string; projectId?: string }

const leftPath = (rootKey: string, mycoHome: string): string => path.join(autoJoinDir(mycoHome), 'left', `${rootKey}.json`);

/**
 * Opt a repository out of auto-join, as `myco member leave` there does: its hooks capture nothing, hold nothing and say
 * nothing, until it is joined again. Ordinary leave markers also accept a connection from "Needs you". A folder marked
 * `projectGone` comes back when its own Project is listed for this person again ({@link foldersAwaitingProject}).
 */
export function markLeft(rootKey: string, mycoHome: string, now: number, opts: { explicitJoinOnly?: true; projectGone?: true; locked?: true; repository?: LeftRepository } = {}): void {
  const mark = (): void => {
    if (!opts.projectGone) assertDecisionsReadable(mycoHome);
    const file = leftPath(rootKey, mycoHome);
    const held = readPrivateJson<{ explicitJoinOnly?: true; repository?: LeftRepository }>(file);
    if (!held.ok && !(held.reason === 'missing' && pathIsAbsent(file))) throw new Error('Could not read the repository opt-out; it was left in place');
    const strict = compatibleRootKeys(rootKey, mycoHome).some(key => {
      const read = readPrivateJson<{ explicitJoinOnly?: true }>(leftPath(key, mycoHome));
      if (!read.ok && !(read.reason === 'missing' && pathIsAbsent(leftPath(key, mycoHome)))) throw new Error('Could not read the repository opt-out; it was left in place');
      return read.ok && read.value?.explicitJoinOnly === true;
    });
    const explicitJoinOnly = opts.explicitJoinOnly === true || strict;
    recordsChanged(mycoHome);
    ensureMemberDir(path.dirname(file), mycoHome);
    // Leaving again without a server to name keeps the one the repository sent to before.
    const before = held.ok ? held.value.repository : undefined;
    const repository = opts.repository && { ...opts.repository, serverUrl: opts.repository.serverUrl ?? before?.serverUrl };
    writePrivateFileAtomic(file, `${JSON.stringify({ at: now, repository: repository ?? before, ...(explicitJoinOnly ? { explicitJoinOnly: true } : {}), ...(opts.projectGone ? { projectGone: true } : {}) })}\n`);
    const kept = repository ?? before;
    if (kept !== undefined) noteDecision(kept.root, { left: { ...(explicitJoinOnly ? { explicitJoinOnly: true } : {}), ...(opts.projectGone ? { projectGone: true } : {}) }, serverUrl: kept.serverUrl, projectId: kept.projectId }, mycoHome);
  };
  if (opts.locked) mark();
  else withRegistryLock(mark, mycoHome);
}

/** Local opt-outs, including older markers whose repository identity was not recorded. */
export function listLeftRepositories(mycoHome: string): ({ key: string; root?: string; serverUrl?: string; projectId?: string; explicitJoinOnly: boolean; projectGone: boolean } | { key: string; error: string })[] {
  const dir = path.join(autoJoinDir(mycoHome), 'left');
  if (pathIsAbsent(dir)) return [];
  return fs.readdirSync(dir).sort().filter(name => name.endsWith('.json')).map(name => {
    const file = path.join(dir, name);
    try {
      const read = readPrivateJson<{ at: number; explicitJoinOnly?: true; projectGone?: true; repository?: LeftRepository }>(file);
      if (!read.ok || !Number.isFinite(read.value?.at)) throw new Error(`Repository opt-out ${file} could not be read`);
      const repository = read.value.repository;
      if (repository !== undefined && (repository === null || typeof repository.root !== 'string' || (repository.serverUrl !== undefined && typeof repository.serverUrl !== 'string') || (repository.projectId !== undefined && typeof repository.projectId !== 'string'))) throw new Error(`Invalid repository opt-out ${file}`);
      return { key: name.slice(0, -'.json'.length), ...repository, explicitJoinOnly: read.value.explicitJoinOnly === true, projectGone: read.value.projectGone === true };
    } catch (error) {
      return { key: name.slice(0, -'.json'.length), error: error instanceof Error ? error.message : String(error) };
    }
  });
}

/** The server a repository sent its sessions to before it was left; null where its opt-out cannot be read, so it may have been any. */
export function repositorySentTo(root: string, mycoHome: string): string | null | undefined {
  const identity = canonicalRootIdentity(root), keys = rootKeysFor(root, mycoHome);
  const marks = listLeftRepositories(mycoHome);
  if (marks.some(mark => 'error' in mark && keys.includes(mark.key))) return null;
  for (const mark of marks) {
    if (!('error' in mark) && mark.serverUrl !== undefined && mark.root !== undefined && canonicalRootIdentity(mark.root) === identity) return deploymentUrl(mark.serverUrl);
  }
  return undefined;
}

export interface FolderAwaitingProject { key: string; root: string; serverUrl: string; projectId: string }

/** The folders disconnected because their Project no longer answered this person. */
export function foldersAwaitingProject(mycoHome: string): FolderAwaitingProject[] {
  return listLeftRepositories(mycoHome).flatMap(mark => 'error' in mark || !mark.projectGone || !mark.root || !mark.serverUrl || !mark.projectId ? []
    : [{ key: mark.key, root: mark.root, serverUrl: mark.serverUrl, projectId: mark.projectId }]);
}

const awaitingAskedPath = (mycoHome: string): string => path.join(autoJoinDir(mycoHome), 'awaiting-asked.json');

/** Who is signed in where folders await their Project: the answer for one member says nothing of another. */
const awaitingLogins = (mycoHome: string): string => JSON.stringify([...new Set(foldersAwaitingProject(mycoHome).map(folder => folder.serverUrl))].sort()
  .map(serverUrl => [serverUrl, readDeploymentMembership(serverUrl, mycoHome)?.memberId ?? null]));

/** Whether a folder awaits its Project and the Deployment was last asked, as whoever is signed in now, at least {@link AUTO_JOIN_RETRY_MS} ago. */
export function awaitingProjectDue(mycoHome: string, now: number): boolean {
  if (foldersAwaitingProject(mycoHome).length === 0) return false;
  const asked = readPrivateJson<{ at: number; as?: string }>(awaitingAskedPath(mycoHome));
  return !asked.ok || asked.value?.as !== awaitingLogins(mycoHome) || !Number.isFinite(asked.value?.at) || now < asked.value.at || now - asked.value.at >= AUTO_JOIN_RETRY_MS;
}

export function markAwaitingAsked(mycoHome: string, now: number): void {
  writePrivateFileAtomic(awaitingAskedPath(mycoHome), `${JSON.stringify({ at: now, as: awaitingLogins(mycoHome) })}\n`);
}

/** Logout opt-outs require an explicit local join; settings directives carry no proof of a new connection choice. */
export function leftForConnection(rootKey: string, mycoHome: string, connectTo: string | null): 'left' | 'busy' | 'ready' {
  const standing = (): 'absent' | 'left' | 'reconnect' => leftStanding(rootKey, mycoHome, connectTo);
  const observed = standing();
  if (observed !== 'reconnect') return observed === 'left' ? 'left' : 'ready';
  const lease = acquireRegistryLock(mycoHome);
  if (!lease.acquired) return 'busy';
  try {
    const current = standing();
    if (current !== 'reconnect') return current === 'left' ? 'left' : 'ready';
    clearLeft(rootKey, mycoHome);
    return 'ready';
  } finally {
    lease.lock.release();
  }
}

function leftStanding(rootKey: string, mycoHome: string, connectTo: string | null): 'absent' | 'left' | 'reconnect' {
  const keys = new Set(compatibleRootKeys(rootKey, mycoHome));
  const context = rootKeyContexts.get(rootContextKey(rootKey, mycoHome));
  let observed = false;
  for (const mark of listLeftRepositories(mycoHome)) {
    if ('error' in mark) { if (keys.has(mark.key)) throw new Error(mark.error); continue; }
    if (keys.has(mark.key)) {
      observed = true;
      if (mark.explicitJoinOnly || connectTo === null) return 'left';
    } else if (context !== undefined && mark.root !== undefined && rootIdentityMayMatch(mark.root, context.identity)) return 'left';
  }
  return observed ? 'reconnect' : 'absent';
}

export const isLeft = (rootKey: string, mycoHome: string): boolean => leftStanding(rootKey, mycoHome, null) === 'left';

/** Capture decisions distinguish a durable opt-out from unreadable opt-out evidence. */
export function readOptOutStatus(rootKey: string, mycoHome: string): { status: 'left' | 'absent' } | { status: 'unavailable'; message: string } {
  try { return { status: isLeft(rootKey, mycoHome) ? 'left' : 'absent' }; }
  catch (error) { return { status: 'unavailable', message: error instanceof Error ? error.message : String(error) }; }
}

export function clearLeft(rootKey: string, mycoHome: string): void {
  const keys = compatibleRootKeys(rootKey, mycoHome);
  recordsChanged(mycoHome);
  for (const key of keys) fs.rmSync(leftPath(key, mycoHome), { force: true });
}

/** Whether this session has not been told on this Deployment yet, marking it told. A marker that cannot be written tells it again next time. */
export function noticeOnce(sessionId: string, mycoHome: string, now: number, serverUrl?: string, purpose?: 'tools' | 'project-gone'): boolean {
  const dir = path.join(autoJoinDir(mycoHome), 'noticed');
  const identity = serverUrl === undefined ? sessionId : `${deploymentUrl(serverUrl)}\0${sessionId}`;
  const marker = path.join(dir, sha256(purpose === undefined ? identity : `${purpose}\0${identity}`).slice(0, 32));
  if (fs.existsSync(marker)) return false;
  try {
    ensureMemberDir(dir, mycoHome);
    fs.writeFileSync(marker, '', { mode: 0o600 });
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      try { if (now - fs.statSync(file).mtimeMs > NOTICE_MARKER_RETENTION_MS) fs.rmSync(file, { force: true }); } catch { /* gone */ }
    }
  } catch {
    // The person is told again at the next hook rather than never.
  }
  return true;
}
