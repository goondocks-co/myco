import { MYCO_TOKENS, RANDOM_TOKEN_PATTERN } from '@goondocks/myco-shared/secret-shapes';
import { DEPLOYMENTS_DIRNAME } from './capture-credentials.js';
/**
 * The member registry, in two parts.
 *
 * A credential is Deployment-wide, so it is held once per Deployment rather than
 * once per project: `<MYCO_HOME>/member/deployments/<sha256(serverUrl)[0:16]>.json`
 * holds the MEMBERSHIP — the credential, the member, the machine — and
 * `<MYCO_HOME>/member/projects/<sha256(root)[0:16]>.json` holds a BINDING naming
 * the Project a root works in and the Deployment it belongs to.
 *
 * Keeping the credential in every project file would mean N copies of one secret
 * on a machine working in N projects, and rotation revokes the predecessor at the
 * successor's first use — so each copy rotating would revoke the others' token
 * out from under them. One membership is what makes rotation coherent.
 *
 * Callers see neither file. `readRegistryEntry` composes the two into the same
 * `RegistryEntry` they have always read, and `writeRegistryEntry` takes one back
 * apart, so the split is a property of the store rather than of its surface.
 *
 * Both files are written atomically under the registry lock and read fail-closed;
 * lookup is by the worktree-aware project root, exact match.
 */
import { markLeft, rootKeyFor } from './auto-join.js';
import { noteConnected, noteDisconnected, type EndedConnection } from './left-behind.js';
import { assertDecisionsReadable, noteDecision, noteServerLeft } from './git-folders.js';
import { pinLegacySpoolDestinationForProject } from './spool-migration-pin.js';
import { clearJoinedProvisionLogouts } from './provision-record.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { rootTopologyWitnesses, filesystemWitnessesCurrent, type FilesystemWitness } from '../utils/filesystem-proof.js';
import { canonicalRootIdentity, rootIdentityMayMatch } from '../utils/git-files.js';
import { resolveMycoHome } from '../paths/home.js';
import { LifecycleLock, withFileLockSync, type AcquireResult } from '../utils/lifecycle-lock.js';
import { isProjectId, type RefreshTerminalReason } from './constants.js';
import { assertMemberPathContained, pathIsAbsent, ensureMemberDir, ensurePrivateFile, memberRoot, readPrivateJson, reportSkippedPrivateFile, writePrivateFileAtomic } from './store.js';

export const REGISTRY_VERSION = 2;
export const BINDING_FORMAT_VERSION = 3;
const PROJECTS_DIRNAME = 'projects';
const REGISTRY_LOCK = '.lock';
const KEY_HEX_CHARS = 16;
const MIGRATION_STUB_VERSION = 0;
const MIGRATION_STUB_KIND = 'canonical-root';
const LEFT_STUB_KIND = 'left-root';
const CANONICAL_PROOF_VERSION = 7;

/** A Deployment this machine holds a credential for. One per server URL, whatever number of projects are bound to it. */
export interface DeploymentMembership {
  version: number;
  serverUrl: string;
  token: string;
  tokenId?: string;
  memberId?: string;
  /** Since when this member has been the one signed in; absent on a sign-in recorded before this was. */
  memberSince?: number;
  expiresAt?: number;
  /** The server-announced instant the token's refresh window opens; absent until the first window answer. */
  refreshAfter?: number;
  /** When the `route_missing` refresh diagnostic was last printed. */
  routeMissingNoticedAt?: number;
  /** Set once the server has refused this token's rotation terminally; nothing dials again until a new credential replaces the token, or a build other than the one that recorded it asks once more. */
  refreshTerminal?: boolean;
  /** The build that recorded `refreshTerminal`; absent on a refusal recorded before builds said so. */
  refreshTerminalBy?: string;
  /** Why `refreshTerminal` was recorded; absent on a refusal recorded before members said why. */
  refreshTerminalReason?: RefreshTerminalReason;
  /** When each build last asked about a terminal refusal another build recorded, by build identity. */
  refreshRetries?: Record<string, number>;
  /** Set once the Deployment answered that this token does not rotate: its issuer minted it for an environment. Nothing dials the refresh route again for it, and nothing about it is terminal; it delivers until it expires, and a new credential replaces it. */
  nonRotating?: boolean;
  /** The instant the Deployment refused this non-rotating token's refresh with a 401, confirming it no longer authenticates; null once a send on it is acknowledged again. */
  refusedAt?: number | null;
  machineId: string;
  joinedAt: number;
  updatedAt: number;
}

/** A project root and the Project it works in, on one Deployment. Holds no credential. */
export interface ProjectBinding {
  version: number;
  /** Canonical filesystem identity. */
  root: string;
  /** The spelling the user connected. */
  displayRoot?: string;
  projectId: string;
  serverUrl: string;
  joinedAt: number;
  updatedAt: number;
}

/** The composed view: a binding and the membership it names, as one record. This is what every caller reads and writes. */
export interface RegistryEntry {
  version: number;
  projectId: string;
  serverUrl: string;
  token: string;
  tokenId?: string;
  /** The member this machine joined the Deployment as; absent on an entry recorded before the server named one. */
  memberId?: string;
  expiresAt?: number;
  /** The server-announced instant the token's refresh window opens; absent until the first window answer. */
  refreshAfter?: number;
  /** When the `route_missing` refresh diagnostic was last printed. */
  routeMissingNoticedAt?: number;
  /** Set once the server has refused this token's rotation terminally; nothing dials again until a new credential replaces the token, or a build other than the one that recorded it asks once more. */
  refreshTerminal?: boolean;
  /** The build that recorded `refreshTerminal`; absent on a refusal recorded before builds said so. */
  refreshTerminalBy?: string;
  /** Why `refreshTerminal` was recorded; absent on a refusal recorded before members said why. */
  refreshTerminalReason?: RefreshTerminalReason;
  /** When each build last asked about a terminal refusal another build recorded, by build identity. */
  refreshRetries?: Record<string, number>;
  /** Set once the Deployment answered that this token does not rotate: its issuer minted it for an environment. Nothing dials the refresh route again for it, and nothing about it is terminal; it delivers until it expires, and a new credential replaces it. */
  nonRotating?: boolean;
  /** The instant the Deployment refused this non-rotating token's refresh with a 401, confirming it no longer authenticates; null once a send on it is acknowledged again. */
  refusedAt?: number | null;
  /** The display path of the worktree-aware project root; the store keys its canonical identity. */
  root: string;
  displayRoot?: string;
  machineId: string;
  joinedAt: number;
  updatedAt: number;
}

export function projectsDir(mycoHome: string = resolveMycoHome()): string {
  return path.join(memberRoot(mycoHome), PROJECTS_DIRNAME);
}

export function deploymentsDir(mycoHome: string = resolveMycoHome()): string {
  return path.join(memberRoot(mycoHome), DEPLOYMENTS_DIRNAME);
}

/** A Deployment's identity: its server URL without a trailing slash. Two URLs name one Deployment exactly when these are equal. */
export function deploymentUrl(serverUrl: string): string {
  return serverUrl.replace(/\/+$/, '');
}

/** The key a Deployment is filed under: the hash of its {@link deploymentUrl}. */
export function deploymentKeyFor(serverUrl: string): string {
  return crypto.createHash('sha256').update(deploymentUrl(serverUrl)).digest('hex').slice(0, KEY_HEX_CHARS);
}

export function deploymentPath(serverUrl: string, mycoHome: string = resolveMycoHome()): string {
  return path.join(deploymentsDir(mycoHome), `${deploymentKeyFor(serverUrl)}.json`);
}

/** Feature advertisements are separate from the registry's membership JSON files. */
export function deploymentFeaturesPath(serverUrl: string, mycoHome: string = resolveMycoHome()): string {
  return path.join(deploymentsDir(mycoHome), `${deploymentKeyFor(serverUrl)}.features`);
}

/**
 * Where this machine keeps the settings a Deployment holds for it (`machine-settings.ts`), beside that Deployment's
 * membership. Named apart from `.json` so no reader of memberships ever takes it for one.
 */
export function machineSettingsPath(serverUrl: string, mycoHome: string = resolveMycoHome()): string {
  return path.join(deploymentsDir(mycoHome), `${deploymentKeyFor(serverUrl)}.machine-settings`);
}

export function registryKeyFor(root: string): string {
  return crypto.createHash('sha256').update(canonicalRootIdentity(root)).digest('hex').slice(0, KEY_HEX_CHARS);
}

export function registryEntryPath(root: string, mycoHome: string = resolveMycoHome()): string {
  return path.join(projectsDir(mycoHome), `${registryKeyFor(root)}.json`);
}

function registryLockPath(mycoHome: string): string {
  return path.join(projectsDir(mycoHome), REGISTRY_LOCK);
}

/** The registry directory with its modes and its lock file in place, before any lock is taken. */
function prepareRegistryDir(mycoHome: string): void {
  ensureMemberDir(projectsDir(mycoHome), mycoHome);
  ensureMemberDir(deploymentsDir(mycoHome), mycoHome);
  ensurePrivateFile(registryLockPath(mycoHome));
}

/**
 * Whether `value` is an entry this build can read, at any version up to its own.
 *
 * This deliberately is NOT an equality check. Under an equality check, a version
 * bump makes every entry on disk fail it: `readRegistryEntry` returns null, the
 * hook finds no membership, capture goes silent, and `member status --all` shows
 * nothing at all — a machine that has simply not upgraded yet is indistinguishable
 * from one that never joined, and that is the reading which stops anyone looking
 * for an upgrade.
 *
 * An entry from a NEWER build is a different case and is refused as malformed, and left as it is: this
 * build cannot know what a later format means, and guessing at it is how a
 * downgrade quietly rewrites what the newer one wrote.
 */
function readableVersion(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const version = (value as Record<string, unknown>).version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null;
  return version;
}

function isEntry(value: unknown): value is RegistryEntry {
  const version = readableVersion(value);
  if (version === null || version > REGISTRY_VERSION) return false;
  const e = value as Record<string, unknown>;
  return typeof e.projectId === 'string' && e.projectId.length > 0
    && typeof e.serverUrl === 'string' && e.serverUrl.length > 0
    && typeof e.token === 'string' && e.token.length > 0
    && typeof e.root === 'string' && e.root.length > 0
    && typeof e.machineId === 'string';
}

/** A v2 binding on disk: a root, its Project, and the Deployment holding the credential. */
function isBinding(value: unknown): value is ProjectBinding {
  const version = readableVersion(value);
  if (version === null || version > BINDING_FORMAT_VERSION) return false;
  const b = value as Record<string, unknown>;
  return typeof b.root === 'string' && b.root.length > 0
    && (b.displayRoot === undefined || typeof b.displayRoot === 'string' && b.displayRoot.length > 0)
    && typeof b.projectId === 'string' && b.projectId.length > 0
    && typeof b.serverUrl === 'string' && b.serverUrl.length > 0;
}

/** A v2 membership on disk: the credential this machine holds for one Deployment. */
function isMembership(value: unknown): value is DeploymentMembership {
  const version = readableVersion(value);
  if (version === null || version > REGISTRY_VERSION) return false;
  const m = value as Record<string, unknown>;
  return typeof m.serverUrl === 'string' && m.serverUrl.length > 0
    && typeof m.token === 'string' && m.token.length > 0
    && typeof m.machineId === 'string';
}

/** The fields that describe one token rather than the membership: they are true of the token they were recorded for and of no other. */
export const TOKEN_SCOPED_FIELDS = ['tokenId', 'expiresAt', 'refreshAfter', 'refreshTerminal', 'refreshTerminalBy', 'refreshTerminalReason', 'refreshRetries', 'nonRotating', 'refusedAt'] as const;

/**
 * The membership `fresh` leaves on disk over `held`: the held one with every
 * field `fresh` defines laid over it, and `joinedAt` kept, since no one
 * project's write knows when the machine joined the Deployment. A `fresh`
 * carrying a different token replaces the credential, so none of the held
 * token's own fields survive it: a new token starts with no expiry, no refresh
 * window and no terminal refusal but the ones `fresh` itself records. Nor does
 * the member: only `fresh` can say whose token it is.
 */
function mergeMembership(held: DeploymentMembership | null, fresh: DeploymentMembership): DeploymentMembership {
  if (held === null) return { ...fresh, memberSince: fresh.updatedAt };
  const base: Partial<DeploymentMembership> = { ...held };
  if (held.token !== fresh.token) for (const field of [...TOKEN_SCOPED_FIELDS, 'memberId'] as const) delete base[field];
  return {
    ...base,
    ...Object.fromEntries(Object.entries(fresh).filter(([, v]) => v !== undefined)),
    joinedAt: held.joinedAt,
    memberSince: (fresh.memberId ?? base.memberId) === held.memberId ? held.memberSince : fresh.updatedAt,
  } as DeploymentMembership;
}

/** The membership for `serverUrl`, or null when absent or unreadable. */
export function readDeploymentMembership(serverUrl: string, mycoHome: string = resolveMycoHome()): DeploymentMembership | null {
  const file = deploymentPath(serverUrl, mycoHome);
  const read = readPrivateJson<DeploymentMembership>(file);
  if (!read.ok) {
    if (read.reason !== 'missing') reportSkippedPrivateFile('deployment membership', file, read);
    return null;
  }
  if (!isMembership(read.value)) {
    reportSkippedPrivateFile('deployment membership', file, { reason: 'malformed', detail: 'not a deployment membership' });
    return null;
  }
  if (deploymentUrl(read.value.serverUrl) !== deploymentUrl(serverUrl)) {
    reportSkippedPrivateFile('deployment membership', file, { reason: 'malformed', detail: 'destination mismatch' });
    return null;
  }
  return read.value;
}

/** A binding and its membership as one record; null when the membership is gone, which is a machine that has not joined this Deployment. */
function compose(binding: ProjectBinding, mycoHome: string, identity: string, queriedRoot?: string): RegistryEntry | null {
  const display = binding.displayRoot ?? binding.root;
  let displayMatches = false;
  try { displayMatches = display === binding.root || display === queriedRoot || canonicalRootIdentity(display) === identity; } catch { /* The canonical binding remains authoritative. */ }
  const membership = readDeploymentMembership(binding.serverUrl, mycoHome);
  if (membership === null) return null;
  // The lookup is by a truncated hash of the URL, so agreement is asserted rather than
  // assumed: a membership whose recorded URL differs from the binding's would otherwise
  // silently send this project's capture to the server the membership names.
  if (membership.serverUrl.replace(/\/+$/, '') !== binding.serverUrl.replace(/\/+$/, '')) return null;
  return {
    version: REGISTRY_VERSION,
    projectId: binding.projectId,
    serverUrl: membership.serverUrl,
    token: membership.token,
    tokenId: membership.tokenId,
    memberId: membership.memberId,
    expiresAt: membership.expiresAt,
    refreshAfter: membership.refreshAfter,
    routeMissingNoticedAt: membership.routeMissingNoticedAt,
    refreshTerminal: membership.refreshTerminal,
    refreshTerminalBy: membership.refreshTerminalBy,
    refreshTerminalReason: membership.refreshTerminalReason,
    refreshRetries: membership.refreshRetries,
    nonRotating: membership.nonRotating,
    refusedAt: membership.refusedAt,
    root: displayMatches ? display : binding.root,
    ...(!displayMatches ? { displayRoot: display } : {}),
    machineId: membership.machineId,
    joinedAt: binding.joinedAt,
    updatedAt: binding.updatedAt,
  };
}

/** One composed entry taken apart into the two files it is stored as. */
function decompose(entry: RegistryEntry): { membership: DeploymentMembership; binding: ProjectBinding } {
  const root = canonicalRootIdentity(entry.root);
  return {
    membership: {
      version: REGISTRY_VERSION,
      serverUrl: entry.serverUrl,
      token: entry.token,
      tokenId: entry.tokenId,
      memberId: entry.memberId,
      expiresAt: entry.expiresAt,
      refreshAfter: entry.refreshAfter,
      routeMissingNoticedAt: entry.routeMissingNoticedAt,
      refreshTerminal: entry.refreshTerminal,
      refreshTerminalBy: entry.refreshTerminalBy,
      refreshTerminalReason: entry.refreshTerminalReason,
      refreshRetries: entry.refreshRetries,
      nonRotating: entry.nonRotating,
      refusedAt: entry.refusedAt,
      machineId: entry.machineId,
      joinedAt: entry.joinedAt,
      updatedAt: entry.updatedAt,
    },
    binding: {
      version: BINDING_FORMAT_VERSION,
      root,
      ...(entry.displayRoot !== undefined || root !== entry.root ? { displayRoot: entry.displayRoot ?? entry.root } : {}),
      projectId: entry.projectId,
      serverUrl: entry.serverUrl,
      joinedAt: entry.joinedAt,
      updatedAt: entry.updatedAt,
    },
  };
}

/**
 * Upgrades every v1 entry on disk to the split layout, in place, under the
 * registry lock.
 *
 * A v1 entry carries its own credential, so the upgrade lifts that into a
 * membership keyed by server URL and leaves the project file holding only the
 * binding. Several v1 entries on one Deployment each carry a credential of their
 * own — one per project, which is what v1 meant — and they consolidate into one
 * membership; the most recently updated wins, and the consolidation is reported
 * rather than done silently.
 *
 * Memberships are written before bindings. An upgrade interrupted between the two
 * leaves the project files still at v1, so the next read runs it again from the
 * start; running twice changes nothing.
 */
export function migrateRegistry(mycoHome: string = resolveMycoHome()): { upgraded: number; consolidated: number } {
  const dir = projectsDir(mycoHome);
  if (!fs.existsSync(dir)) return { upgraded: 0, consolidated: 0 };
  return withRegistryLock(() => migrateRegistryLocked(mycoHome), mycoHome);
}

/**
 * Publish each complete membership independently. The original stays authoritative
 * through the rename and a resumed pass skips every finished record.
 */
function convertMemberTokens(mycoHome: string) {
  return withRegistryLock(() => {
    const unavailable = new Set<string>();
    const { upgraded } = migrateRegistryLocked(mycoHome, unavailable);
    const listed = membershipListing(mycoHome, true);
    for (const file of listed.unavailableFiles) unavailable.add(file);
    let failed = unavailable.size;
    for (const held of listed.memberships) {
      if (MYCO_TOKENS.member.pattern.test(held.token)) continue;
      if (!RANDOM_TOKEN_PATTERN.test(held.token)) {
        failed++;
        continue;
      }
      const token = MYCO_TOKENS.member.format(held.token);
      try {
        writePrivateFileAtomic(deploymentPath(held.serverUrl, mycoHome), JSON.stringify({ ...held, token }, null, 2) + '\n');
      } catch (error) {
        failed++;
        process.stderr.write(`myco: could not upgrade a Deployment membership (${(error as NodeJS.ErrnoException).code ?? 'write failed'})\n`);
      }
    }
    return { failed, upgraded, unavailable };
  }, mycoHome);
}

export function upgradeMemberTokens(mycoHome: string): void {
  const { failed } = convertMemberTokens(mycoHome);
  if (failed) throw new Error(`Could not upgrade ${failed} Deployment membership(s). Check the registry with myco doctor and rerun myco update.`);
}

/** Credential use can resume an interrupted installation even with no bound Projects. */
export function membershipForUse(serverUrl: string, mycoHome: string): DeploymentMembership | null {
  const held = readDeploymentMembership(serverUrl, mycoHome);
  if (!held || !RANDOM_TOKEN_PATTERN.test(held.token)) return held;
  convertMemberTokens(mycoHome);
  const current = readDeploymentMembership(serverUrl, mycoHome);
  if (current && RANDOM_TOKEN_PATTERN.test(current.token)) throw new Error('Could not upgrade the selected Deployment membership');
  return current;
}

/** Caller holds the registry lock. */
function migrateRegistryLocked(mycoHome: string, unavailable?: Set<string>): { upgraded: number; consolidated: number } {
  const dir = projectsDir(mycoHome);
  const legacy: Array<{ file: string; entry: RegistryEntry }> = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const read = readPrivateJson<RegistryEntry>(file);
    if (!read.ok || readableVersion(read.value) !== 1 || !isEntry(read.value)) continue;
    legacy.push({ file, entry: read.value });
  }
  if (legacy.length === 0) return { upgraded: 0, consolidated: 0 };
  invalidateCanonicalRegistry(mycoHome);

  const byDeployment = new Map<string, RegistryEntry>();
  for (const { entry } of legacy) {
    const key = deploymentKeyFor(entry.serverUrl);
    const held = byDeployment.get(key);
    if (held === undefined || entry.updatedAt > held.updatedAt) byDeployment.set(key, entry);
  }
  for (const entry of byDeployment.values()) {
    // Existing memberships remain authoritative while v1 bindings are split.
    const held = readDeploymentMembershipResult(entry.serverUrl, mycoHome);
    if (held.status === 'unavailable') {
      if (!unavailable) throw new Error('Cannot consolidate an unreadable Deployment membership');
      unavailable.add(deploymentPath(entry.serverUrl, mycoHome));
      byDeployment.delete(deploymentKeyFor(entry.serverUrl));
      continue;
    }
    if (held.status === 'present') continue;
    const { membership } = decompose(entry);
    writePrivateFileAtomic(deploymentPath(entry.serverUrl, mycoHome), `${JSON.stringify(membership, null, 2)}\n`);
  }
  let upgraded = 0;
  for (const { file, entry } of legacy) {
    if (!byDeployment.has(deploymentKeyFor(entry.serverUrl))) continue;
    const { binding } = decompose(entry);
    writePrivateFileAtomic(file, `${JSON.stringify({ ...binding, version: REGISTRY_VERSION }, null, 2)}\n`);
    upgraded++;
  }
  const consolidated = upgraded - byDeployment.size;
  if (consolidated > 0) {
    process.stderr.write(`myco: consolidated ${upgraded} project credentials into ${byDeployment.size} deployment membership(s); a credential is now held once per deployment\n`);
  }
  return { upgraded, consolidated };
}

/** The entry for `root`, or null when absent, loose-moded, malformed, keyed on another root, or naming a Deployment this machine holds no membership for (one stderr line for the latter four). */
export function readRegistryEntry(root: string, mycoHome: string = resolveMycoHome()): RegistryEntry | null {
  const result = readRegistryEntryResult(root, mycoHome, { upgrade: true });
  if (result.status === 'unavailable' && result.conflict) process.stderr.write(`myco: ${registryConflictWords(result.conflict)}\n`);
  return result.status === 'present' ? result.entry : null;
}

/** A binding's original spelling remains a valid key until it is migrated. */
function legacyRegistryKey(root: string): string {
  return crypto.createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, KEY_HEX_CHARS);
}

type RootBindingFile = { file: string; binding: ProjectBinding; identity: string; witness?: FilesystemWitness };
interface MigrationStub { version: typeof MIGRATION_STUB_VERSION; kind: typeof MIGRATION_STUB_KIND | typeof LEFT_STUB_KIND; root: string; displayRoot?: string }
type MigrationStubFile = { file: string; stub: MigrationStub; witness: FilesystemWitness };
type BindingRead = { ok: true; binding: ProjectBinding; identity: string; witness?: FilesystemWitness }
  | { ok: false; reason: RegistryRefusal; stderrReason: RegistryRefusal; detail?: string; roots?: string[]; stub?: MigrationStub; witness?: FilesystemWitness };
const bindingReadCache = new Map<string, { stamp: string; read: Extract<BindingRead, { ok: true }> }>();

function isMigrationStub(value: unknown, name: string): value is MigrationStub {
  if (value === null || typeof value !== 'object' || !/^[a-f0-9]{16}\.json$/.test(name)) return false;
  const stub = value as Record<string, unknown>;
  return stub.version === MIGRATION_STUB_VERSION && (stub.kind === MIGRATION_STUB_KIND || stub.kind === LEFT_STUB_KIND)
    && typeof stub.root === 'string' && path.isAbsolute(stub.root)
    && (stub.displayRoot === undefined || typeof stub.displayRoot === 'string' && path.isAbsolute(stub.displayRoot)
      && name === legacyRegistryKey(stub.displayRoot) + '.json')
    && Object.keys(stub).every(key => ['version', 'kind', 'root', 'displayRoot'].includes(key));
}

function stubMayName(record: MigrationStubFile, root: string, identity: string): boolean {
  return unavailableMayName({ file: record.file, roots: [record.stub.root], reason: 'malformed' }, root, identity);
}

function spellingAtKey(file: string, roots: readonly (string | undefined)[]): string | undefined {
  return roots.find(root => root !== undefined && path.basename(file) === legacyRegistryKey(root) + '.json');
}

function writeRootStub(file: string, root: string, kind: MigrationStub['kind'], displayRoot?: string): void {
  const stub: MigrationStub = { version: MIGRATION_STUB_VERSION, kind, root, ...(displayRoot ? { displayRoot } : {}) };
  writePrivateFileAtomic(file, JSON.stringify(stub) + '\n');
}

/** Atomic replacement keeps each old key present while its binding becomes a rollback refusal. Caller holds the registry lock. */
function writeMigrationStub(record: RootBindingFile): void {
  const displayRoot = spellingAtKey(record.file, [record.binding.root, record.binding.displayRoot]);
  if (displayRoot === undefined) throw new Error(`Could not identify the old repository key ${record.file}`);
  writeRootStub(record.file, record.identity, MIGRATION_STUB_KIND, displayRoot);
}

/** Metadata guards cached parses against replacement, in-place edits and permission changes. */
type QueriedIdentity = { root: string; value: string };

function readBindingFile(file: string, name: string, mycoHome: string, directoryChecked = false, queried?: QueriedIdentity): BindingRead {
  const malformed = (detail: string): BindingRead => ({ ok: false, reason: 'malformed', stderrReason: 'malformed', detail });
  let stamp: string | undefined;
  try {
    if (!directoryChecked) assertMemberPathContained(path.dirname(file), mycoHome);
    const stat = fs.lstatSync(file, { bigint: true });
    if (stat.isFile()) {
      stamp = [stat.dev, stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs].join(':');
      const cached = bindingReadCache.get(file);
      if (cached?.stamp === stamp) return validateBinding(cached.read.binding, name, queried, { at: file, kind: 'file', stamp });
    } else assertMemberPathContained(file, mycoHome);
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === 'ENOENT' && pathIsAbsent(file) ? 'missing' : 'unreadable';
    return { ok: false, reason, stderrReason: reason };
  }
  const read = readPrivateJson<unknown>(file);
  if (!read.ok) return { ...read, stderrReason: read.reason };
  if (stamp !== undefined && isMigrationStub(read.value, name)) return { ok: false, reason: 'malformed', stderrReason: 'malformed', stub: read.value,
    witness: { at: file, kind: 'file', stamp } };
  if (!isBinding(read.value)) return malformed('not a registry entry');
  const binding = read.value;
  if (!isProjectId(binding.projectId)) return malformed('project id out of grammar');
  const result = validateBinding(binding, name, queried, stamp === undefined ? undefined : { at: file, kind: 'file', stamp });
  if (stamp !== undefined && result.ok) bindingReadCache.set(file, { stamp, read: result });
  return result;
}

function validateBinding(binding: ProjectBinding, name: string, queried?: QueriedIdentity, witness?: FilesystemWitness): BindingRead {
  const roots = [binding.root, ...(binding.displayRoot ? [binding.displayRoot] : [])];
  if (binding.version >= BINDING_FORMAT_VERSION && name !== legacyRegistryKey(binding.root) + '.json') {
    return { ok: false, reason: 'malformed', stderrReason: 'malformed', detail: 'root mismatch' };
  }
  try {
    const identity = queried !== undefined && (binding.root === queried.root || binding.root === queried.value)
      ? queried.value : canonicalRootIdentity(binding.root);
    if (![legacyRegistryKey(identity), legacyRegistryKey(binding.root), legacyRegistryKey(binding.displayRoot ?? binding.root)].some(key => name === `${key}.json`)) {
      return { ok: false, reason: 'malformed', stderrReason: 'malformed', detail: 'root mismatch' };
    }
    return { ok: true, binding, identity, witness };
  } catch (error) {
    return { ok: false, reason: 'unreadable', stderrReason: 'unreadable', detail: (error as NodeJS.ErrnoException).code ?? 'identity unavailable', roots };
  }
}

type UnavailableBinding = { file: string; roots?: string[]; reason: RegistryRefusal; detail?: string };

function unavailableMayName(record: UnavailableBinding, root: string, identity: string): boolean {
  if ([legacyRegistryKey(root), legacyRegistryKey(identity)].some(key => path.basename(record.file) === `${key}.json`)) return true;
  return record.roots?.some(saved => rootIdentityMayMatch(saved, identity, root)) ?? false;
}

const canonicalProofPath = (home: string): string => path.join(memberRoot(home), 'registry-canonical');
const registryStamp = (home: string): string => {
  const stat = fs.statSync(projectsDir(home), { bigint: true });
  return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':');
};

interface CanonicalRegistryProof { version: number; stamp: string; witnesses: FilesystemWitness[] }

function canonicalRegistryProof(home: string): CanonicalRegistryProof | null {
  try {
    assertMemberPathContained(canonicalProofPath(home), home);
    const proof = readPrivateJson<CanonicalRegistryProof>(canonicalProofPath(home));
    return proof.ok && proof.value.version === CANONICAL_PROOF_VERSION && proof.value.stamp === registryStamp(home)
      && Array.isArray(proof.value.witnesses) && filesystemWitnessesCurrent(proof.value.witnesses) ? proof.value : null;
  } catch { return null; }
}

function invalidateCanonicalRegistry(home: string): void {
  assertMemberPathContained(path.dirname(canonicalProofPath(home)), home);
  fs.rmSync(canonicalProofPath(home), { force: true });
}

/** Caller holds the registry lock; the proof certifies a fully canonical directory generation. */
function certifyCanonicalRegistry(home: string): void {
  try {
    const snapshot = rootBindingFiles(home);
    if (snapshot.unavailable.length || snapshot.records.some(record => record.binding.version !== BINDING_FORMAT_VERSION
      || record.binding.root !== record.identity || record.witness === undefined || path.basename(record.file) !== `${legacyRegistryKey(record.identity)}.json`)) return;
    const identities = new Set(snapshot.records.map(record => record.identity));
    if (snapshot.stubs.some(record => record.stub.kind === MIGRATION_STUB_KIND && !identities.has(canonicalRootIdentity(record.stub.root)))) return;
    const stamp = registryStamp(home);
    const witnesses = [...rootTopologyWitnesses(snapshot.records.map(record => record.binding.root)),
      ...snapshot.records.flatMap(record => record.witness ? [record.witness] : []), ...snapshot.stubs.map(record => record.witness)];
    if (snapshot.records.some(record => canonicalRootIdentity(record.binding.root) !== record.identity)
      || !filesystemWitnessesCurrent(witnesses) || registryStamp(home) !== stamp) return;
    writePrivateFileAtomic(canonicalProofPath(home), JSON.stringify({ version: CANONICAL_PROOF_VERSION, stamp, witnesses }));
  } catch (error) {
    reportSkippedPrivateFile('registry identity cache', canonicalProofPath(home), { reason: 'unreadable', detail: error instanceof Error ? error.message : String(error) });
  }
}

/** Every binding is accounted for; an unreadable predecessor cannot prove a repository unconnected. */
function rootBindingFiles(mycoHome: string): { records: RootBindingFile[]; unavailable: UnavailableBinding[]; stubs: MigrationStubFile[] } {
  const dir = projectsDir(mycoHome);
  assertMemberPathContained(dir, mycoHome);
  let names: string[];
  try { names = fs.readdirSync(dir).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && pathIsAbsent(dir)) return { records: [], unavailable: [], stubs: [] };
    throw error;
  }
  const records: RootBindingFile[] = [];
  const unavailable: UnavailableBinding[] = [];
  const stubs: MigrationStubFile[] = [];
  for (const name of names.filter(name => name.endsWith('.json'))) {
    const file = path.join(dir, name);
    const read = readBindingFile(file, name, mycoHome, true);
    if (read.ok) records.push({ file, binding: read.binding, identity: read.identity, witness: read.witness });
    else if (read.stub !== undefined && read.witness !== undefined) stubs.push({ file, stub: read.stub, witness: read.witness });
    else if (read.reason !== 'missing') {
      let roots = read.roots;
      if (roots === undefined && read.detail !== 'root mismatch') {
        try {
          assertMemberPathContained(file, mycoHome);
          if (!fs.lstatSync(file).isFile()) throw new Error('Not a binding file');
          const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (fs.lstatSync(file).isFile() && isBinding(value)) roots = [value.root, ...(value.displayRoot ? [value.displayRoot] : [])];
        } catch { /* The filename still identifies its own unavailable binding. */ }
      }
      unavailable.push({ file, roots, reason: read.stderrReason, detail: read.detail });
    }
  }
  return { records, unavailable, stubs };
}

export interface RegistryConflict {
  root: string;
  bindings: Array<{ root: string; serverUrl: string; projectId: string }>;
}

/** Disagreeing destinations for one physical repository require an explicit user resolution. */
function bindingConflict(records: readonly RootBindingFile[]): RegistryConflict | undefined {
  if (new Set(records.map(({ binding }) => `${deploymentUrl(binding.serverUrl)}\0${binding.projectId}`)).size < 2) return undefined;
  return { root: records[0].identity, bindings: records.map(({ binding }) => ({
    root: binding.displayRoot ?? binding.root, serverUrl: binding.serverUrl, projectId: binding.projectId,
  })) };
}

export function registryConflictWords(conflict: RegistryConflict): string {
  return `Repository connection conflict: ${conflict.bindings.map(b => `"${b.root}" connects to ${b.serverUrl} / ${b.projectId}`).join('; ')}. Capture and automatic connection are stopped; run \`myco member join <server-url> --project <project>\` from this repository to choose its connection, or \`myco member leave\` to disconnect it.`;
}

/** Caller holds the registry lock. The canonical file lands before old keys become data-free rollback refusals. */
function migrateRootBindings(root: string, mycoHome: string): void {
  const identity = canonicalRootIdentity(root);
  const snapshot = rootBindingFiles(mycoHome);
  const target = registryEntryPath(root, mycoHome);
  if (snapshot.unavailable.some(record => unavailableMayName(record, root, identity) && record.file !== target)) throw new Error('This repository connection could not be read; run `myco member join` here to repair it');
  let records = snapshot.records.filter(record => record.identity === identity);
  const conflict = bindingConflict(records);
  if (conflict) throw new Error(registryConflictWords(conflict));
  if (records.some(({ binding }) => binding.version === 1)) {
    migrateRegistryLocked(mycoHome);
    records = rootBindingFiles(mycoHome).records.filter(record => record.identity === identity);
  }
  if (records.length === 0) return;
  const file = registryEntryPath(identity, mycoHome);
  const chosen = records.find(r => r.file === file) ?? records.reduce((a, b) => a.binding.updatedAt >= b.binding.updatedAt ? a : b);
  const binding: ProjectBinding = { ...chosen.binding, version: BINDING_FORMAT_VERSION, root: identity,
    ...(chosen.binding.displayRoot !== undefined || chosen.binding.root !== identity ? { displayRoot: chosen.binding.displayRoot ?? chosen.binding.root } : {}) };
  if (chosen.file !== file || JSON.stringify(chosen.binding) !== JSON.stringify(binding)) {
    if (fs.existsSync(file) && !records.some(r => r.file === file)) throw new Error(`Could not read repository binding ${file}; migration refused`);
    invalidateCanonicalRegistry(mycoHome);
    writePrivateFileAtomic(file, `${JSON.stringify(binding, null, 2)}\n`);
  }
  for (const record of records) if (record.file !== file) writeMigrationStub(record);
  certifyCanonicalRegistry(mycoHome);
}

/** Run `fn` holding the registry lock (blocking). */
export function withRegistryLock<T>(fn: () => T, mycoHome: string = resolveMycoHome()): T {
  prepareRegistryDir(mycoHome);
  return withFileLockSync(registryLockPath(mycoHome), fn);
}

/** Take the registry lock without blocking, or waiting `timeoutMs` at most; the refresh path holds it across its dial. */
export function acquireRegistryLock(mycoHome: string = resolveMycoHome(), timeoutMs?: number): AcquireResult {
  prepareRegistryDir(mycoHome);
  return LifecycleLock.acquire(registryLockPath(mycoHome), { command: 'myco member registry', ...(timeoutMs === undefined ? {} : { wait: true, timeoutMs }) });
}

/**
 * Write the entry atomically (tmp + rename, 0600) as its two parts. Callers that
 * already hold the registry lock pass `locked: true`.
 *
 * The membership lands first. A write interrupted between the two leaves a
 * credential no binding names yet — inert, and replaced by the next write — where
 * the other order leaves a binding pointing at a credential that is not there,
 * which is a root that cannot capture.
 *
 * Rotation goes through here, so a rotated token reaches every project bound to
 * that Deployment at once: they read one membership, not a copy each.
 *
 * Answers the connections to other Deployments this one replaced.
 */
export function writeRegistryEntry(entry: RegistryEntry, opts: { mycoHome?: string; locked?: boolean; resolveConflict?: boolean } = {}): EndedConnection[] {
  const mycoHome = opts.mycoHome ?? resolveMycoHome();
  const write = (): EndedConnection[] => {
    prepareRegistryDir(mycoHome);
    const identity = canonicalRootIdentity(entry.root);
    const bound = rootBindingFiles(mycoHome);
    const before = endedConnections(bound.records.filter(record => record.identity === identity), mycoHome);
    if (!before.some(held => held.projectId === entry.projectId && held.serverUrl === deploymentUrl(entry.serverUrl))) assertDecisionsReadable(mycoHome);
    const snapshot = opts.resolveConflict ? bound : null;
    const predecessors = snapshot === null ? [] : [
      ...snapshot.records.filter(record => record.identity === identity).map(record => record.file),
      ...snapshot.unavailable.filter(record => unavailableMayName(record, entry.root, identity)).map(record => record.file),
      ...snapshot.stubs.filter(record => stubMayName(record, entry.root, identity)).map(record => record.file),
    ];
    if (!opts.resolveConflict) migrateRootBindings(entry.root, mycoHome);
    invalidateCanonicalRegistry(mycoHome);
    const file = registryEntryPath(entry.root, mycoHome);
    pinLegacySpoolDestinationForProject(entry.projectId, mycoHome);
    const { membership, binding } = decompose(entry);
    // The membership is MERGED, never replaced. One membership serves every project
    // bound to a Deployment, so a write on behalf of one project must not discard what
    // the others depend on: binding a second project would otherwise replace the live
    // credential with whatever that call happened to carry, drop the rotation state so
    // the next hook refreshes immediately, and strand the displaced credential live on
    // the server with no local record of the id to revoke it by.
    //
    // `joinedAt` is when this machine joined the DEPLOYMENT, which no one project's
    // binding knows, so an existing membership keeps the instant it already has.
    writeDeploymentMembership(membership, { mycoHome, locked: true });
    writePrivateFileAtomic(file, `${JSON.stringify(binding, null, 2)}\n`);
    for (const predecessor of predecessors) if (predecessor !== file) {
      const record = snapshot?.records.find(record => record.file === predecessor);
      const stub = snapshot?.stubs.find(record => record.file === predecessor)?.stub;
      const unavailable = snapshot?.unavailable.find(record => record.file === predecessor);
      const displayRoot = spellingAtKey(predecessor, [stub?.displayRoot, record?.binding.root, record?.binding.displayRoot, ...(unavailable?.roots ?? []), entry.root, identity]);
      // Explicit connections replace old-key guards with the chosen binding until canonical migration.
      if (displayRoot === undefined) writeRootStub(predecessor, identity, MIGRATION_STUB_KIND);
      else writePrivateFileAtomic(predecessor, JSON.stringify({ ...binding, version: REGISTRY_VERSION, root: displayRoot, displayRoot: undefined }) + '\n');
    }
    certifyCanonicalRegistry(mycoHome);
    noteDecision(entry.root, { serverUrl: entry.serverUrl, projectId: entry.projectId }, mycoHome);
    return noteConnected(identity, deploymentUrl(entry.serverUrl), before, mycoHome);
  };
  return opts.locked ? write() : withRegistryLock(write, mycoHome);
}

/** The connections these bindings hold, each with the member signed in at its Deployment now. */
const endedConnections = (records: readonly RootBindingFile[], mycoHome: string): EndedConnection[] => records.map(({ identity, binding }) => {
  const memberId = readDeploymentMembership(binding.serverUrl, mycoHome)?.memberId;
  return { identity, root: binding.displayRoot ?? binding.root, serverUrl: deploymentUrl(binding.serverUrl), projectId: binding.projectId, ...(memberId === undefined ? {} : { memberId }) };
});

/**
 * Write the Deployment membership alone, merged the way `writeRegistryEntry`
 * merges it, with no project binding.
 *
 * Joining a Deployment and binding a project to it are two acts. A person who
 * redeems an invite has a credential and no project yet; writing a binding for
 * them would invent a project id nobody chose. `myco member join --project`
 * adds the binding afterwards, through the write above.
 *
 * This is also what creates the member directory, which every hook needs before
 * it can read anything at all.
 */
export function writeDeploymentMembership(
  membership: Omit<DeploymentMembership, 'version'>, opts: { mycoHome?: string; locked?: boolean } = {},
): void {
  const mycoHome = opts.mycoHome ?? resolveMycoHome();
  const write = () => {
    prepareRegistryDir(mycoHome);
    const merged = mergeMembership(readDeploymentMembership(membership.serverUrl, mycoHome), { version: REGISTRY_VERSION, ...membership });
    writePrivateFileAtomic(deploymentPath(membership.serverUrl, mycoHome), `${JSON.stringify(merged, null, 2)}\n`);
    clearJoinedProvisionLogouts(mycoHome, deploymentUrl(membership.serverUrl));
  };
  if (opts.locked) write();
  else withRegistryLock(write, mycoHome);
}

/**
 * Delete the binding for `root`, and the Deployment membership with it when no
 * other binding still names that Deployment. Returns whether a binding existed.
 *
 * The membership holds the bearer token. Before the credential was Deployment-wide
 * it lived in the very file this deletes, so leaving a project ended its local
 * life; now it outlives every binding unless the last one takes it. A credential
 * left behind is a live secret on disk that nothing references and no local record
 * names well enough to revoke.
 */
export function removeRegistryEntry(root: string, mycoHome: string = resolveMycoHome(), opts: { locked?: boolean; expectedIdentity?: string } = {}): boolean {
  const remove = (): boolean => {
    const identity = canonicalRootIdentity(root);
    if (opts.expectedIdentity !== undefined && identity !== opts.expectedIdentity) return false;
    const servers = disconnectRootBindings(root, mycoHome, undefined, identity);
    if (servers === null) return false;
    for (const serverUrl of servers) if (!anyBindingMayName(serverUrl, mycoHome) && !isDefaultDeployment(serverUrl, mycoHome)) {
      fs.rmSync(deploymentPath(serverUrl, mycoHome), { force: true });
    }
    certifyCanonicalRegistry(mycoHome);
    return true;
  };
  return opts.locked ? remove() : withRegistryLock(remove, mycoHome);
}

/** Disconnect one repository and retain data-free refusals at its previous keys. Caller holds the registry lock. */
export function disconnectRootBindings(root: string, mycoHome: string, serverUrl?: string, identity = canonicalRootIdentity(root)): Set<string> | null {
  const snapshot = rootBindingFiles(mycoHome);
  const records = snapshot.records.filter(record => record.identity === identity);
  const files = new Set(records.filter(record => serverUrl === undefined || deploymentUrl(record.binding.serverUrl) === serverUrl).map(record => record.file));
  for (const record of snapshot.unavailable) if (serverUrl === undefined && unavailableMayName(record, root, identity)) files.add(record.file);
  const retained = serverUrl !== undefined && records.some(record => deploymentUrl(record.binding.serverUrl) !== serverUrl);
  for (const record of snapshot.stubs) if (!retained && stubMayName(record, root, identity)) files.add(record.file);
  if (files.size === 0) return null;
  const ended = endedConnections(records.filter(record => files.has(record.file)), mycoHome);
  invalidateCanonicalRegistry(mycoHome);
  const servers = new Set<string>();
  for (const file of files) {
    const read = readPrivateJson<ProjectBinding>(file);
    if (read.ok && isBinding(read.value)) {
      pinLegacySpoolDestinationForProject(read.value.projectId, mycoHome);
      servers.add(read.value.serverUrl);
    }
    if (file === path.join(projectsDir(mycoHome), `${legacyRegistryKey(identity)}.json`)) fs.unlinkSync(file);
    else {
      const stub = snapshot.stubs.find(record => record.file === file)?.stub;
      const record = snapshot.records.find(record => record.file === file);
      const displayRoot = stub?.displayRoot ?? spellingAtKey(file, [record?.binding.root, record?.binding.displayRoot]);
      writeRootStub(file, identity, LEFT_STUB_KIND, displayRoot);
    }
  }
  noteDisconnected(ended, mycoHome);
  return servers;
}

/** Whether `serverUrl` is the Deployment this machine's new repositories join (`default-deployment.ts`). */
function isDefaultDeployment(serverUrl: string, mycoHome: string): boolean {
  const read = readPrivateJson<{ serverUrl?: unknown }>(path.join(memberRoot(mycoHome), 'default.json'));
  return read.ok && typeof read.value?.serverUrl === 'string' && deploymentUrl(read.value.serverUrl) === deploymentUrl(serverUrl);
}

/** Whether a binding names `serverUrl`, or an unreadable binding prevents ruling out that reference. Caller holds the registry lock. */
function anyBindingMayName(serverUrl: string, mycoHome: string): boolean {
  const dir = projectsDir(mycoHome);
  if (!fs.existsSync(dir)) return false;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const read = readEntryFile(file, name, mycoHome, true);
    if (!read.ok) {
      if (read.reason === 'missing' || read.stub !== undefined) continue;
      reportSkippedPrivateFile('binding reference check', file, read);
      return true;
    }
    if (deploymentUrl(read.entry.serverUrl) === deploymentUrl(serverUrl)) return true;
  }
  return false;
}

/** Every readable entry, fail-closed per file. Upgrades v1 entries first, so a machine that has not run since the split lists its memberships rather than nothing. */
export function listRegistryEntries(mycoHome: string = resolveMycoHome()): RegistryEntry[] {
  const dir = projectsDir(mycoHome);
  if (!fs.existsSync(dir)) return [];
  migrateRegistry(mycoHome);
  withRegistryLock(() => {
    const snapshot = rootBindingFiles(mycoHome);
    const groups = new Map<string, RootBindingFile[]>();
    for (const record of snapshot.records) {
      const identity = record.identity;
      groups.set(identity, [...(groups.get(identity) ?? []), record]);
    }
    for (const [root, records] of groups) if (!bindingConflict(records) && !snapshot.unavailable.some(record => unavailableMayName(record, root, root))) migrateRootBindings(root, mycoHome);
  }, mycoHome);
  const result = listRegistryEntriesResult(mycoHome);
  for (const conflict of result.conflicts ?? []) process.stderr.write(`myco: ${registryConflictWords(conflict)}\n`);
  return result.entries;
}

/** Why one entry file yielded no entry. `missing` is absence; every other value is a file that is there and unusable. */
export type RegistryRefusal = 'missing' | 'unreadable' | 'loose-mode' | 'malformed';

/**
 * The one read of one entry file: the private read, the shape, the key, and the
 * membership a v2 binding composes with. A v1 file is already a whole entry and
 * is read as one, so nothing here migrates or writes.
 */
function readEntryFile(file: string, name: string, mycoHome: string, readLegacy = false, queried?: QueriedIdentity):
  { ok: true; entry: RegistryEntry; identity: string } | { ok: false; reason: RegistryRefusal; stderrReason: RegistryRefusal; detail?: string; stub?: MigrationStub; serverUrl?: string } {
  const read = readBindingFile(file, name, mycoHome, false, queried);
  if (!read.ok) return read;
  const binding = read.binding;
  const malformed = (detail: string) => ({ ok: false as const, reason: 'malformed' as const, stderrReason: 'malformed' as const, detail });
  if (readLegacy && readableVersion(binding) === 1) {
    const v1 = binding as unknown;
    if (!isEntry(v1)) return malformed('not a registry entry');
    return { ok: true, entry: { ...v1 }, identity: read.identity };
  }
  try {
    assertMemberPathContained(deploymentPath(binding.serverUrl, mycoHome), mycoHome);
  } catch {
    return { ok: false, reason: 'unreadable', stderrReason: 'unreadable' };
  }
  const composed = compose(binding, mycoHome, read.identity, queried?.root);
  if (composed === null) return { ok: false, reason: 'malformed', stderrReason: 'malformed', detail: `no membership for ${binding.serverUrl}`, serverUrl: binding.serverUrl };
  return { ok: true, entry: composed, identity: read.identity };
}

/** An entry a report asked for: held, never written, or there and unusable. */
export type RegistryEntryResult =
  | { status: 'present'; entry: RegistryEntry }
  | { status: 'missing' }
  /** `serverUrl` names the server of a connection whose login is gone. */
  | { status: 'unavailable'; conflict?: RegistryConflict; serverUrl?: string };

/** Every membership this machine holds, with what the registry could not answer for. Reads only: no migration, no lock, nothing written. `readable` is false only where the projects directory itself could not be listed. */
export function listRegistryEntriesResult(mycoHome: string = resolveMycoHome()): { entries: RegistryEntry[]; readable: boolean; unavailableEntries: number; conflicts?: RegistryConflict[] } {
  let snapshot: ReturnType<typeof rootBindingFiles>;
  try { snapshot = rootBindingFiles(mycoHome); }
  catch (err) {
    return { entries: [], readable: (err as NodeJS.ErrnoException).code === 'ENOENT' && pathIsAbsent(projectsDir(mycoHome)), unavailableEntries: 0 };
  }
  const entries = new Map<string, RegistryEntry>();
  let unavailableEntries = snapshot.unavailable.length;
  const groups = new Map<string, RootBindingFile[]>();
  for (const record of snapshot.records) {
    const read = readEntryFile(record.file, path.basename(record.file), mycoHome, true);
    if (read.ok) entries.set(record.identity, read.entry);
    else unavailableEntries += 1;
    const identity = record.identity;
    groups.set(identity, [...(groups.get(identity) ?? []), record]);
  }
  const conflicts = [...groups.values()].flatMap(records => {
    const conflict = bindingConflict(records);
    return conflict ? [conflict] : [];
  });
  const blocked = new Set([...conflicts.map(c => c.root), ...[...entries.keys()].filter(root => snapshot.unavailable.some(record => unavailableMayName(record, root, root)))]);
  return { entries: [...entries].filter(([identity]) => !blocked.has(identity)).map(([, entry]) => entry), readable: true, unavailableEntries, ...(conflicts.length ? { conflicts } : {}) };
}

/** A binding distinguishes proven absence from unavailable state; upgrading is explicit. */
export function readRegistryEntryResult(root: string, mycoHome: string = resolveMycoHome(), opts: { upgrade?: boolean } = {}): RegistryEntryResult {
  const result = lookupRegistryEntry(root, mycoHome, opts);
  if (!opts.upgrade || result.status !== 'present' || !RANDOM_TOKEN_PATTERN.test(result.entry.token)) return result;
  convertMemberTokens(mycoHome);
  const current = lookupRegistryEntry(root, mycoHome, {});
  return current.status === 'present' && RANDOM_TOKEN_PATTERN.test(current.entry.token) ? { status: 'unavailable' } : current;
}

function lookupRegistryEntry(root: string, mycoHome: string, opts: { upgrade?: boolean }): RegistryEntryResult {
  let identity: string;
  try { identity = canonicalRootIdentity(root); } catch { return { status: 'unavailable' }; }
  const directFile = path.join(projectsDir(mycoHome), `${legacyRegistryKey(identity)}.json`);
  const direct = readEntryFile(directFile, path.basename(directFile), mycoHome, false, { root, value: identity });
  const proof = canonicalRegistryProof(mycoHome);
  if (proof !== null && registryStamp(mycoHome) === proof.stamp) {
    if (direct.ok && direct.identity === identity) return { status: 'present', entry: direct.entry };
    if (!direct.ok && direct.reason === 'missing') {
      if (path.basename(identity) === path.basename(identity).toLowerCase()) return { status: 'missing' };
      const alternate = path.join(canonicalRootIdentity(path.dirname(root)), path.basename(root).toLowerCase());
      const file = path.join(projectsDir(mycoHome), legacyRegistryKey(alternate) + '.json');
      if (file !== directFile && rootIdentityMayMatch(alternate, identity)) {
        const aliased = readEntryFile(file, path.basename(file), mycoHome);
        if (aliased.ok && aliased.identity === identity && filesystemWitnessesCurrent(proof.witnesses)) {
          if (opts.upgrade) {
            const lease = acquireRegistryLock(mycoHome);
            if (lease.acquired) {
              try { migrateRootBindings(root, mycoHome); } finally { lease.lock.release(); }
            }
          }
          return { status: 'present', entry: aliased.entry };
        }
        if (!aliased.ok && aliased.reason !== 'missing') return { status: 'unavailable' };
      }
      return { status: 'missing' };
    }
  }
  let snapshot: ReturnType<typeof rootBindingFiles>;
  try { snapshot = rootBindingFiles(mycoHome); }
  catch { return { status: 'unavailable' }; }
  const records = snapshot.records.filter(record => record.identity === identity);
  if (records.length === 0 && snapshot.stubs.some(record => record.stub.kind === MIGRATION_STUB_KIND && stubMayName(record, root, identity))) return { status: 'unavailable' };
  const unavailable = snapshot.unavailable.filter(record => unavailableMayName(record, root, identity));
  if (unavailable.length) {
    for (const record of unavailable) reportSkippedPrivateFile('registry entry', record.file, record);
    return { status: 'unavailable' };
  }
  if (records.length === 0 && snapshot.stubs.some(record => record.stub.kind === LEFT_STUB_KIND && stubMayName(record, root, identity))) return { status: 'missing' };
  const conflict = bindingConflict(records);
  if (conflict) return { status: 'unavailable', conflict };
  if (opts.upgrade && records.some(({ binding }) => binding.version === 1)) {
    const { upgraded, unavailable } = convertMemberTokens(mycoHome);
    if (records.some(({ binding }) => unavailable.has(deploymentPath(binding.serverUrl, mycoHome)))) return { status: 'unavailable' };
    return lookupRegistryEntry(root, mycoHome, { upgrade: upgraded > 0 });
  }
  if (records.some(({ binding }) => binding.version === 1 && !isEntry(binding))) {
    reportSkippedPrivateFile('registry entry', records[0].file, { reason: 'malformed', detail: 'not upgradable from v1' });
    return { status: 'unavailable' };
  }
  if (opts.upgrade && records.some(({ binding, file }) => file !== registryEntryPath(identity, mycoHome) || binding.root !== identity || binding.version < BINDING_FORMAT_VERSION)) {
    const lock = acquireRegistryLock(mycoHome);
    if (lock.acquired) {
      try { migrateRootBindings(root, mycoHome); }
      finally { lock.lock.release(); }
      return readRegistryEntryResult(root, mycoHome);
    }
  }
  const file = registryEntryPath(identity, mycoHome);
  const selected = records.find(record => record.file === file) ?? records[0];
  const at = selected?.file ?? file;
  let read = readEntryFile(at, path.basename(at), mycoHome, true);
  if (!read.ok && read.reason === 'missing' && at !== file) read = readEntryFile(file, path.basename(file), mycoHome, true);
  if (read.ok && read.identity === identity) {
    if (opts.upgrade && proof === null) {
      const lease = acquireRegistryLock(mycoHome);
      if (lease.acquired) {
        try { certifyCanonicalRegistry(mycoHome); } finally { lease.lock.release(); }
      }
    }
    return { status: 'present', entry: read.entry };
  }
  if (!read.ok && read.reason !== 'missing') reportSkippedPrivateFile('registry entry', at, { reason: read.stderrReason, detail: read.detail });
  if (read.ok) reportSkippedPrivateFile('registry entry', at, { reason: 'malformed', detail: 'root mismatch' });
  if (!read.ok && read.reason === 'missing') return { status: 'missing' };
  return { status: 'unavailable', ...(read.ok || read.serverUrl === undefined ? {} : { serverUrl: read.serverUrl }) };
}

/** Every Deployment this home holds a membership of, whether or not a project is bound to it. Reads only. */
export function listDeploymentMemberships(mycoHome: string = resolveMycoHome()): DeploymentMembership[] {
  return membershipListing(mycoHome, true).memberships;
}

/** A complete membership listing for decisions that require proof of unique ownership. */
export function listDeploymentMembershipsResult(mycoHome: string = resolveMycoHome()): { memberships: DeploymentMembership[]; readable: boolean; unavailableEntries: number; unavailableFiles: string[] } {
  return membershipListing(mycoHome, false);
}

function membershipListing(mycoHome: string, report: boolean): ReturnType<typeof listDeploymentMembershipsResult> {
  const dir = deploymentsDir(mycoHome);
  let names: string[];
  try { names = fs.readdirSync(dir).sort(); }
  catch (error) {
    const absent = (error as NodeJS.ErrnoException).code === 'ENOENT' && pathIsAbsent(dir);
    if (report && !absent) throw error;
    return { memberships: [], readable: absent, unavailableEntries: 0, unavailableFiles: absent ? [] : [dir] };
  }
  const memberships: DeploymentMembership[] = [];
  let unavailableEntries = 0;
  const unavailableFiles: string[] = [];
  for (const name of names.filter((name) => name.endsWith('.json'))) {
    const read = readPrivateJson<DeploymentMembership>(path.join(dir, name));
    if (!read.ok || !isMembership(read.value) || `${deploymentKeyFor(read.value.serverUrl)}.json` !== name) {
      unavailableEntries += 1;
      unavailableFiles.push(path.join(dir, name));
      if (report) reportSkippedPrivateFile('deployment membership', path.join(dir, name), read.ok ? { reason: 'malformed', detail: 'not a deployment membership at its URL key' } : read);
      continue;
    }
    memberships.push(read.value);
  }
  return { memberships, readable: true, unavailableEntries, unavailableFiles };
}

/** A Deployment membership as a reader that must tell absence from damage sees it. */
export type DeploymentMembershipResult =
  | { status: 'present'; membership: DeploymentMembership }
  | { status: 'missing' }
  | { status: 'unavailable'; reason: string };

/**
 * The membership for `serverUrl`, distinguishing a file that is not there from
 * one that is there and cannot be read, has loose permissions, or is not a
 * membership. Reads only, and reports nothing to stderr.
 */
export function readDeploymentMembershipResult(serverUrl: string, mycoHome: string = resolveMycoHome()): DeploymentMembershipResult {
  const read = readPrivateJson<DeploymentMembership>(deploymentPath(serverUrl, mycoHome));
  if (!read.ok) return read.reason === 'missing' ? { status: 'missing' } : { status: 'unavailable', reason: read.detail === undefined ? read.reason : `${read.reason} (${read.detail})` };
  return isMembership(read.value) && deploymentUrl(read.value.serverUrl) === deploymentUrl(serverUrl) ? { status: 'present', membership: read.value } : { status: 'unavailable', reason: 'not a deployment membership' };
}

/** All raw bindings, including orphaned bindings. Caller holds the registry lock. */
export function logoutBindings(mycoHome: string): ProjectBinding[] {
  const dir = projectsDir(mycoHome);
  assertMemberPathContained(dir, mycoHome);
  const bindings: ProjectBinding[] = [];
  for (const name of fs.readdirSync(dir).sort().filter((name) => name.endsWith('.json'))) {
    const file = path.join(dir, name);
    assertMemberPathContained(file, mycoHome);
    const read = readPrivateJson<ProjectBinding>(file);
    if (read.ok && isMigrationStub(read.value, name)) continue;
    if (!read.ok || !isBinding(read.value) || !isProjectId(read.value.projectId) || name !== `${registryKeyFor(read.value.root)}.json`) {
      throw new Error(`Could not read binding ${file}; logout refused`);
    }
    bindings.push(read.value);
  }
  return bindings;
}

/** Remove only unchanged target records; captured data stays in its Deployment namespace. Caller holds the registry lock. */
export function removeDeploymentForLogout(serverUrl: string, tokenDigest: string, snapshot: readonly ProjectBinding[], mycoHome: string, beforeRemove?: () => void, afterBindingsRemoved?: () => void, now: number = Date.now()): void {
  const membership = readDeploymentMembershipResult(serverUrl, mycoHome);
  if (membership.status === 'unavailable') throw new Error(`Could not read ${deploymentPath(serverUrl, mycoHome)}`);
  assertDecisionsReadable(mycoHome);
  if (membership.status === 'present' && membershipTokenDigest(membership.membership) !== tokenDigest) {
    throw new Error('The membership changed during logout; retry logout for its current credential');
  }
  const bindings = logoutBindings(mycoHome).filter((binding) => deploymentUrl(binding.serverUrl) === serverUrl);
  if (bindings.some((binding) => !snapshot.some((held) => JSON.stringify(held) === JSON.stringify(binding)))) {
    throw new Error('Project bindings changed during logout; local state was left in place');
  }
  const files = [deploymentPath(serverUrl, mycoHome), deploymentFeaturesPath(serverUrl, mycoHome), machineSettingsPath(serverUrl, mycoHome)];
  for (const file of files) assertMemberPathContained(file, mycoHome);
  for (const binding of bindings) pinLegacySpoolDestinationForProject(binding.projectId, mycoHome);
  beforeRemove?.();
  for (const binding of bindings) markLeft(rootKeyFor(binding.root, mycoHome), mycoHome, now, { explicitJoinOnly: true, locked: true, repository: { root: binding.displayRoot ?? binding.root, serverUrl } });
  noteServerLeft((other) => deploymentUrl(other) === deploymentUrl(serverUrl), mycoHome);
  for (const binding of bindings) disconnectRootBindings(binding.root, mycoHome, serverUrl);
  certifyCanonicalRegistry(mycoHome);
  afterBindingsRemoved?.();
  for (const file of files) fs.rmSync(file, { force: true });
}

export function environmentTokenId(record: Pick<DeploymentMembership, 'token'>): string {
  return 'env:' + membershipTokenDigest(record);
}

/** A journal may identify a credential without retaining its secret. */
export function membershipTokenDigest(membership: Pick<DeploymentMembership, 'token'>): string {
  const { member } = MYCO_TOKENS;
  const input = member.pattern.test(membership.token) ? member.digestInput(membership.token) : membership.token;
  return crypto.createHash('sha256').update(input).digest('hex');
}
