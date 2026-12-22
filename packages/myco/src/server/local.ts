/**
 * A Deployment this machine runs itself, from the binary that is already here.
 *
 * The third subtree of `~/.myco/server/` beside `compose/` and `cloudflare/`
 * (`layout.ts`), holding everything one Deployment is: its stored settings, its
 * volume, its objects, and the secrets it is sealed under.
 *
 *   local/server.json   0600  the settings a start reads
 *   local/myco.sqlite         the volume
 *   local/blobs/              content-addressed objects
 *   local/secrets.env   0600  the wrapping key and the sign-in secrets
 *
 * Secrets sit in a `0600` file beside the volume rather than inside it: the key
 * a store is sealed under does not live in the store it protects
 * (`myco-2.0.md` §3.3.1), and a single-user machine's own file is the idiom
 * this project already holds machine secrets under.
 */
import nodeFs from 'node:fs';
const { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } = nodeFs;
import path from 'node:path';
import { serverProgramRoot } from '../paths/server-program.js';
import { resolveMycoHome } from '../paths/home.js';
import { ensureServerLayout } from './layout.js';
import { LocalVolume } from './local-volume.js';
import { isRunningExecutable } from '../runtime/binary-resolution.js';
import { inspectLocalProgram } from './local-program.js';
import { stampedSchemaVersion, bootstrapDatabase, migrateAndPlace, volumeMetaValue, type NativeSqlite } from '@goondocks/myco-server/native';
import { SERVER_SCHEMA_VERSION, RECOVERY_CREDENTIAL_NAMES, fromBase64, WRAPPING_KEY_BYTES, MIN_SESSION_SECRET_LENGTH } from '@goondocks/myco-server/contract';
import { atomicWriteFileSync } from '@myco/utils/atomic-write.js';

/** What a locally-run Deployment is, as its settings file holds it. */
export interface LocalDeploymentRecord {
  /** The port the Deployment binds. */
  port: number;
  /** The address members reach it at, when something other than its own loopback fronts it. */
  origin?: string;
  /** Where the caller's address comes from: `socket` for one reached directly, `proxy` for one behind a reverse proxy. */
  sourceFrom: 'socket' | 'proxy';
  /** The header a fronting proxy sets, required when `sourceFrom` is `proxy`. */
  trustedHeader?: string;
  /** How many proxies sit in front, required to be at least 1 when `sourceFrom` is `proxy`. */
  trustedHops?: number;
  /** How many runtimes an attached worker may run at once. */
  fleet?: number;
}

export interface LocalDeploymentPaths {
  root: string;
  recordFile: string;
  databasePath: string;
  blobDir: string;
  secretsFile: string;
}

const localSecretsPath = (root: string): string => path.join(root, 'secrets.env');

export const DEFAULT_LOCAL_PORT = 8787;

/** A record for a Deployment reached on its own machine and nothing else. */
export const DEFAULT_LOCAL_RECORD: LocalDeploymentRecord = {
  port: DEFAULT_LOCAL_PORT,
  sourceFrom: 'socket',
};

export class LocalDeploymentAbsent extends Error {}
export class LocalRecordUnreadable extends Error {}

export function resolveLocalPaths(mycoHome = resolveMycoHome()): LocalDeploymentPaths {
  ensureServerLayout(mycoHome);
  return peekLocalPaths(mycoHome);
}

/** Resolve native paths without migrating the layout or creating files. */
export function peekLocalPaths(mycoHome = resolveMycoHome()): LocalDeploymentPaths {
  const root = serverProgramRoot(mycoHome, 'local');
  return {
    root,
    recordFile: path.join(root, 'server.json'),
    databasePath: path.join(root, 'myco.sqlite'),
    blobDir: path.join(root, 'blobs'),
    secretsFile: localSecretsPath(root),
  };
}

/** Every address this machine's Deployment answers at: its own loopback, and the origin that fronts it where one does. */
export function localDeploymentUrls(record: Pick<LocalDeploymentRecord, 'port' | 'origin'>): string[] {
  return [`http://127.0.0.1:${record.port}`, ...(record.origin === undefined ? [] : [record.origin])];
}

/** Whether this machine holds a locally-run Deployment. */
export function localDeploymentPresent(paths = resolveLocalPaths()): boolean {
  return existsSync(paths.recordFile);
}

/** The Deployment this machine's volume holds, read from the volume itself; null when there is none to read. */
export function localDeploymentId(paths: LocalDeploymentPaths, native?: NativeSqlite): string | null {
  return volumeMetaValue(paths.databasePath, 'deployment_id', native);
}

export function readLocalRecord(paths = resolveLocalPaths()): LocalDeploymentRecord {
  if (!existsSync(paths.recordFile)) {
    throw new LocalDeploymentAbsent(`no Deployment on this machine (${paths.recordFile}). \`myco server create\` provisions one.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(paths.recordFile, 'utf8'));
  } catch (err) {
    throw new LocalRecordUnreadable(`${paths.recordFile} is not readable JSON: ${(err as Error).message}`);
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new LocalRecordUnreadable(`${paths.recordFile} does not hold a Deployment's settings`);
  }
  return { ...DEFAULT_LOCAL_RECORD, ...(parsed as Partial<LocalDeploymentRecord>) };
}

export function writeLocalRecord(record: LocalDeploymentRecord, paths = resolveLocalPaths()): void {
  new LocalVolume(paths).exclusive(() => writeRecord(record, paths));
}

function writeRecord(record: LocalDeploymentRecord, paths: LocalDeploymentPaths): void {
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(paths.recordFile, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, durable: true });
}

/**
 * A Deployment declaring a proxy source establishes identity only with a header
 * it trusts and at least one hop. Refused when the record is written, so the
 * settings a start reads are settings that can serve.
 */
export function assertRecordServable(record: LocalDeploymentRecord): void {
  // Port 0 asks the kernel to choose, which leaves the address a member was
  // told to reach unrelated to the one bound.
  if (!Number.isInteger(record.port) || record.port < 1 || record.port > 65_535) {
    throw new Error(`port must be a whole number from 1 to 65535, and is ${JSON.stringify(record.port)}`);
  }
  if (record.sourceFrom !== 'socket' && record.sourceFrom !== 'proxy') {
    throw new Error(`sourceFrom must be 'socket' or 'proxy', and is ${JSON.stringify(record.sourceFrom)}`);
  }
  if (record.sourceFrom === 'proxy') {
    if ((record.trustedHeader ?? '') === '') {
      throw new Error("sourceFrom 'proxy' requires trustedHeader to name the header this Deployment's proxy sets");
    }
    if ((record.trustedHops ?? 1) < 1) {
      throw new Error("sourceFrom 'proxy' requires trustedHops to be at least 1");
    }
  }
  if (record.fleet !== undefined && (!Number.isInteger(record.fleet) || record.fleet < 1)) {
    throw new Error('fleet must be a whole number of runtimes, 1 or more');
  }
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

/** Required native recovery material. */
export const LOCAL_SECRET_NAMES = RECOVERY_CREDENTIAL_NAMES;
const LOCAL_INFRASTRUCTURE_SECRET_NAMES = [...LOCAL_SECRET_NAMES, 'GITHUB_APP_PRIVATE_KEY'] as const;
export type LocalSecretName = typeof LOCAL_INFRASTRUCTURE_SECRET_NAMES[number];

/** The two a Deployment generates for itself; the sign-in pair is installed later. */
const GENERATED: readonly LocalSecretName[] = ['SECRET_WRAP_KEY', 'SESSION_SECRET'];

const base64Random = (bytes: number): string => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('base64');

function localSecretEntries(paths: Pick<LocalDeploymentPaths, 'secretsFile'> & { root?: string }): [LocalSecretName, string][] {
  // Recovery inputs and hosted keys share this parser but own no local volume.
  if (paths.root !== undefined && paths.secretsFile === localSecretsPath(paths.root)) {
    rmSync(`${paths.secretsFile}.bak`, { force: true });
  }
  if (!existsSync(paths.secretsFile)) return [];
  return readFileSync(paths.secretsFile, 'utf8').split('\n').flatMap(line => {
    const entry = localSecretEntry(line);
    return entry === undefined ? [] : [entry];
  });
}

function localSecretEntry(line: string): [LocalSecretName, string] | undefined {
  const trimmed = line.trim();
  if (trimmed === '' || trimmed.startsWith('#')) return undefined;
  const at = trimmed.indexOf('=');
  if (at < 1) return undefined;
  const name = trimmed.slice(0, at) as LocalSecretName;
  return (LOCAL_INFRASTRUCTURE_SECRET_NAMES as readonly string[]).includes(name) ? [name, trimmed.slice(at + 1)] : undefined;
}

export function readLocalSecrets(paths: Pick<LocalDeploymentPaths, 'secretsFile'> = resolveLocalPaths()): Partial<Record<LocalSecretName, string>> {
  return Object.fromEntries(localSecretEntries(paths));
}

/** Nonempty credential names, using the runtime's secrets-file grammar. */
export function localSecretNames(paths: Pick<LocalDeploymentPaths, 'secretsFile'>): Set<LocalSecretName> {
  return new Set([...new Map(localSecretEntries(paths))].filter(([, value]) => value !== '').map(([name]) => name));
}

export const LOCAL_STORAGE_KEYS_MISSING = 'storage keys missing for an existing volume; restore secrets.env';
/** A directory of stored objects with no database beside it: a new database would not know them. */
export const localBlobsWithoutDatabase = (paths: LocalDeploymentPaths): string =>
  `${paths.blobDir} holds stored objects, but there is no database at ${paths.databasePath}, so a new one would not know them. Nothing was changed. To bring that Deployment back, move its whole directory aside (mv ${paths.root} ${paths.root}.old), then run: myco server restore --target local --from <backup dir> --secrets-from <file> --source-retired --yes. To start empty, move them aside and create again: mv ${paths.blobDir} ${paths.blobDir}.old && myco server create --target local. If objects ever go back into a store, use mv, not cp: a copy gets a new date and the store treats it as new.`;

export const LOCAL_DATABASE_MISSING = 'database missing for an existing volume; restore myco.sqlite';

/** Storage keys must satisfy the same material requirements as the serving runtime. */
export function localStorageKeysReady(paths: Pick<LocalDeploymentPaths, 'secretsFile'>): boolean {
  const secrets = readLocalSecrets(paths);
  if ((secrets.SESSION_SECRET?.trim().length ?? 0) < MIN_SESSION_SECRET_LENGTH) return false;
  try { return fromBase64(secrets.SECRET_WRAP_KEY ?? '').byteLength === WRAPPING_KEY_BYTES; }
  catch { return false; }
}

export function writeLocalSecrets(values: Partial<Record<LocalSecretName, string>>, paths = resolveLocalPaths()): void {
  new LocalVolume(paths).exclusive(() => writeSecrets(values, paths));
}

export interface LocalSignInCredentials {
  clientId: string;
  clientSecret: string;
  privateKey?: string;
}

/** Holds a stopped volume throughout registration and installs App infrastructure credentials. */
export function configureLocalSignIn<T>(
  paths: LocalDeploymentPaths,
  configure: (install: (credentials: LocalSignInCredentials) => void, current: Partial<Record<LocalSecretName, string>>) => Promise<T>,
  origin?: string,
): Promise<T> {
  return new LocalVolume(paths).exclusive(async () => {
    const record = readLocalRecord(paths);
    assertRecordServable(record);
    const configuredOrigin = record.origin ?? `http://127.0.0.1:${record.port}`;
    if (origin !== undefined && new URL(origin).origin !== new URL(configuredOrigin).origin) {
      throw new Error(`sign-in URL must match the native Deployment origin ${configuredOrigin}`);
    }
    const secrets = readLocalSecrets(paths);
    if (GENERATED.some((name) => !secrets[name])) throw new Error('native Deployment storage and session keys must be configured before sign-in setup');
    let active = true;
    try {
      return await configure(({ clientId, clientSecret, privateKey }) => {
        if (!active) throw new Error('native sign-in setup no longer holds the volume');
        if ([clientId, clientSecret].some((value) => !value || value.trim() !== value || /[\r\n]/.test(value))) {
          throw new Error('GitHub sign-in credentials must be nonempty single-line values');
        }
        if (privateKey !== undefined && !/^[A-Za-z0-9+/]+=*$/.test(privateKey)) throw new Error('GitHub App key must be single-line base64 PKCS#8; run myco server github-app --private-key-file <downloaded.pem> to import it.');
        writeSecrets({ GITHUB_CLIENT_ID: clientId, GITHUB_CLIENT_SECRET: clientSecret, ...(privateKey === undefined ? {} : { GITHUB_APP_PRIVATE_KEY: privateKey }) }, paths);
      }, secrets);
    } finally { active = false; }
  });
}

function writeSecrets(values: Partial<Record<LocalSecretName, string>>, paths: LocalDeploymentPaths): void {
  mkdirSync(paths.root, { recursive: true, mode: 0o700 });
  const prior = existsSync(paths.secretsFile) ? readFileSync(paths.secretsFile) : null;
  const remaining = new Map(Object.entries({ ...readLocalSecrets(paths), ...values }));
  let contents = (prior?.toString('utf8').match(/[^\n]*\n|[^\n]+$/g) ?? []).map(line => {
    const entry = localSecretEntry(line);
    if (entry === undefined) return line;
    const value = remaining.get(entry[0]);
    remaining.delete(entry[0]);
    return value ? `${entry[0]}=${value}\n` : '';
  }).join('');
  const added = [...remaining].filter(([, value]) => value).map(([name, value]) => `${name}=${value}\n`).join('');
  if (added !== '' && contents !== '' && !contents.endsWith('\n')) contents += '\n';
  atomicWriteFileSync(paths.secretsFile, contents + added, { mode: 0o600, durable: true });
}

/**
 * Generate what a Deployment seals its own store under, keeping anything
 * already there.
 *
 * A Deployment given no wrapping key fails on the first credential it is asked
 * to hold, which is a failure that surfaces long after provisioning. Generating
 * at create makes a fresh Deployment able to hold one from its first minute.
 */
export function ensureLocalSecrets(paths = resolveLocalPaths()): LocalSecretName[] {
  return new LocalVolume(paths).exclusive(() => ensureSecrets(paths));
}

function ensureSecrets(paths: LocalDeploymentPaths): LocalSecretName[] {
  if (existsSync(paths.databasePath) && !localStorageKeysReady(paths)) throw new Error(LOCAL_STORAGE_KEYS_MISSING);
  const existing = readLocalSecrets(paths);
  const added = GENERATED.filter((name) => (existing[name] ?? '') === '');
  if (added.length === 0) return [];
  const next = { ...existing };
  for (const name of added) next[name] = base64Random(32);
  writeSecrets(next, paths);
  return added;
}

/** Remove the Deployment's directory and everything in it. */
export function removeLocalDeployment(paths = resolveLocalPaths()): void {
  new LocalVolume(paths).exclusive(() => rmSync(paths.root, { recursive: true, force: true }));
}

/** Only the selected service program may finish a migration on startup. */
export function guardPinnedMigration(paths: LocalDeploymentPaths, native?: NativeSqlite) {
  const selected = inspectLocalProgram(path.dirname(path.dirname(paths.root)));
  if (!selected || (selected !== 'damaged' && isRunningExecutable(selected.program))) return;
  if (existsSync(paths.databasePath) && stampedSchemaVersion(paths.databasePath, native) < SERVER_SCHEMA_VERSION) {
    throw new Error('This migration would leave the selected server program behind. Run myco server update --target local.');
  }
}

/** Provision configuration, credentials and schema while the volume is exclusively held. */
export type LocalCreateStep = 'directory' | 'secrets' | 'schema' | 'record';

export function createLocalDeployment(
  record: LocalDeploymentRecord, native: NativeSqlite, paths = resolveLocalPaths(),
  onProgress?: (step: LocalCreateStep) => void,
) {
  return new LocalVolume(paths).exclusive(() => {
    assertRecordServable(record);
    if (existsSync(paths.recordFile) && !existsSync(paths.databasePath)) throw new Error(LOCAL_DATABASE_MISSING);
    if (!existsSync(paths.databasePath) && existsSync(paths.blobDir) && readdirSync(paths.blobDir).length > 0) throw new Error(localBlobsWithoutDatabase(paths));
    mkdirSync(paths.root, { recursive: true, mode: 0o700 });
    guardPinnedMigration(paths, native);
    onProgress?.('directory');
    const generated = ensureSecrets(paths);
    onProgress?.('secrets');
    const applied = bootstrapDatabase(paths.databasePath, native);
    onProgress?.('schema');
    writeRecord(record, paths);
    onProgress?.('record');
    return { generated, applied };
  });
}

/** A serving process must release its volume before an operator applies migrations. */
export function updateLocalDeployment(native: NativeSqlite, paths = resolveLocalPaths(), check?: () => void): Promise<number> {
  return new LocalVolume(paths).exclusive(() => {
    check?.();
    return migrateAndPlace(paths.databasePath, native);
  });
}
