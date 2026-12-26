/**
 * The self-hosted PROCESS entry: environment in, listening server out.
 *
 * It sits in `platform/bun/`, with the rest of this target's code. `src/entry/`
 * holds request-handler wiring only, where a file may reach the pipeline and
 * its own platform and nothing else; shared source stays platform-neutral. This
 * reads the environment, validates it, and migrates, and it names `bun:sqlite`
 * and `node:fs` — a decision-making, target-specific bootstrap belongs in
 * neither of the other two zones.
 *
 * `serve()` binds a socket and answers requests; nothing in the repository
 * calls it. This is what a container runs.
 *
 * Migration is deliberately NOT here. `entry/bun.ts` refuses to serve a volume
 * whose schema is not current, and that refusal is the backstop for a volume
 * reached without the entrypoint. The entrypoint applies migrations and then
 * execs this, so a container that starts is a container already migrated, and
 * a volume that skipped the entrypoint is refused rather than migrated by the
 * first request that happens to arrive.
 *
 * Secrets may arrive as files under /run/secrets or as operator environment values.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { serve } from '../../entry/bun.js';
import { operatorSnapshotSql, requestTablesSql, stoppedJobsWords } from '@goondocks/myco-shared/server-update';
import { SERVER_SCHEMA_VERSION } from '../../constants.js';
import { ownerLinkState, type OwnerLinkState } from '../../core/first-owner.js';
import { storedDeploymentId, storedSchemaVersion } from '../../db/meta/deployment.js';
import { SCHEMA_STEPS } from '../../db/schema.js';
import { commit } from '../../db/index.js';
import { releaseRunsLapsedInUpdate } from '../../db/runs/update-stop.js';
import { budgetMigration,budgetCompletionMessage } from '../../db/meta/budget-activation.js';
import { thinLearningUpgradeAdmission } from '../../db/thin-learning-admission.js';
import { assertPrivateRecoveryCopy, recoveryCopyAdmission, type PrivateRecoveryCopy } from './private-recovery-copy.js';
import { EmbeddingRuntime } from './embedding-runtime.js';
import { RuntimeDraining } from '../../core/harness.js';
import type { ServerEnv } from '../../core/adapters.js';
import { configureSqliteLibrary } from './sqlite-library.js';
import type { StaticAssets } from './static.js';
import type { NativeSqlite } from './native.js';
import type { BunServerEnv } from './env.js';
import type { TrustedProxyConfig } from './source.js';
import { openExistingDatabase, placePeople, withNativeStore } from './database.js';
import { needsPlacement } from '../../db/identity/placement-guard.js';

class StartupError extends Error {}

/** The port a deployment binds when none is named. */
export const DEFAULT_PORT = 8787;

/** A required value, from the file its `*_FILE` variable names or from the variable itself. */
function secretOf(name: string, required: boolean): string | undefined {
  const path = process.env[`${name}_FILE`];
  if (path !== undefined && path !== '') {
    try {
      return readFileSync(path, 'utf8').trim();
    } catch (err) {
      throw new StartupError(`${name}_FILE names ${path}, which cannot be read: ${(err as Error).message}`);
    }
  }
  const direct = process.env[name];
  if ((direct === undefined || direct === '') && required) {
    throw new StartupError(`${name} is not set, and ${name}_FILE names no readable file`);
  }
  return direct === '' ? undefined : direct;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new StartupError(`${name} is not set`);
  return value;
}

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new StartupError(`${name} must be a non-negative integer, and is ${JSON.stringify(raw)}`);
  }
  return parsed;
}

/** What this process is once it serves. */
export interface StartedDeployment {
  /** The port the socket bound, which is the port the runtime calls back to. */
  port: number;
  /** Private authenticated dispatch for work owned by this process. */
  handleInProcess: Awaited<ReturnType<typeof serve>>['handleInProcess'];
  stop(): Promise<void>;
  /** The in-process launch this Deployment bound. */
  harnessLaunch?: NonNullable<ServerEnv['harnessLaunch']>;
  /** The environment this deployment serves against, for a caller that acts on it beside serving it. */
  env: BunServerEnv;
}

/** Answers each read an upgrade admission asks; one it refuses throws. */
function settleAdmission(sqlite: Database, admission: Generator<string, void, Record<string, unknown>[]>): void {
  let step = admission.next();
  while (!step.done) step = admission.next(sqlite.query(step.value).all() as Record<string, unknown>[]);
}

/** Refuses an upgrade this volume cannot take yet, read while its Deployment still serves and before anything stops. */
export function admitNativeUpgrade(databasePath: string, stamped: number, options: { native?: NativeSqlite; report: (line: string) => void }): void {
  configureSqliteLibrary(options.native);
  const sqlite = new Database(databasePath, { readonly: true });
  try { settleAdmission(sqlite, thinLearningUpgradeAdmission(stamped, SCHEMA_STEPS.at(-1)!.version, options.report)); }
  finally { sqlite.close(); }
}

/**
 * Bring the mounted volume's schema current, applying only the steps it is
 * behind.
 *
 * The entrypoint calls this on EVERY container start, so replaying every step
 * would fail the second start on a table that already exists. Each step stamps
 * `schema_meta.version` as its last statement, which is the ledger: steps at or
 * below the stamped version are already applied.
 *
 * Each step applies in one transaction, as `wrangler d1 migrations apply`
 * applies each file: a step that fails part-way leaves nothing behind, and a
 * step that rebuilds a table other tables reference (step 48) defers the
 * foreign key check to its own commit.
 *
 * This is the only production path that applies migrations for this target. The
 * request handler refuses a volume that is behind rather than migrating it, and
 * the Cloudflare target migrates through `wrangler d1 migrations apply` —
 * equally an operator action, off the request path.
 */
export function migrateOnly(databasePath: string, native?: NativeSqlite, recovery?: PrivateRecoveryCopy): number {
  if (recovery !== undefined) assertPrivateRecoveryCopy(recovery, databasePath);
  const sqlite = openExistingDatabase(databasePath, native);
  try {
    sqlite.exec('PRAGMA foreign_keys = ON');

    let stamped = 0;
    try {
      const row = sqlite.query(`SELECT value FROM schema_meta WHERE key = 'version'`)
        .get() as { value: string } | null;
      stamped = row ? Number(row.value) : 0;
    } catch (err) {
      // An absent meta table is a volume at version 0, not a failure.
      if (!/no such table/i.test((err as Error).message)) throw err;
    }

    const target = SCHEMA_STEPS.at(-1)!.version;
    const report = (line: string) => console.warn(line);
    settleAdmission(sqlite, recovery === undefined ? thinLearningUpgradeAdmission(stamped, target, report)
      : recoveryCopyAdmission(recovery, databasePath, stamped, target, report));

    let applied = 0;
    for (const step of SCHEMA_STEPS) {
      if (step.version <= stamped) continue;
      // One transaction per step. A volume a build before this one left
      // part-way through a step still re-runs it: every statement but ADD
      // COLUMN is written to re-apply, and a column that is already there is
      // the one shape SQLite cannot express as IF NOT EXISTS.
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        for (const statement of step.statements) {
          try {
            sqlite.exec(statement);
          } catch (err) {
            const duplicateColumn = /^ALTER TABLE \w+ ADD COLUMN/.test(statement) && /duplicate column name/i.test((err as Error).message);
            if (!duplicateColumn) throw err;
          }
        }
        sqlite.exec('COMMIT');
      } catch (err) {
        // SQLite ends the transaction itself on some failures; roll back only one still open.
        if (sqlite.inTransaction) sqlite.exec('ROLLBACK');
        throw err;
      }
      applied += 1;
    }
    const completion = budgetMigration(Date.now());
    let next = completion.next();
    while (!next.done) {
      const step = next.value;
      let rows:Record<string,unknown>[];
      try {rows=step.read ? sqlite.query(step.sql).all() as Record<string, unknown>[] : (sqlite.exec(step.sql), []);}
      catch(error) {next=completion.throw(error);continue;}
      next = completion.next(rows);
    }
    const message=budgetCompletionMessage(next.value);
    if(message!==null)console.warn(message);
    return applied;
  } finally {
    sqlite.close();
  }
}

/** Gives back the jobs whose machines could not renew them while the service was stopped for its update. */
async function releaseLapsedJobs(databasePath: string, native?: NativeSqlite): Promise<void> {
  const results = await withNativeStore(databasePath, { mode: 'write', native }, db => commit(db, ...releaseRunsLapsedInUpdate(Date.now())));
  const stopped = results.flatMap(({ results: rows }) => rows).length;
  if (stopped > 0) console.warn(stoppedJobsWords(stopped));
}

/** Brings the volume's schema current, then places its people where an update still has to and gives back the jobs it interrupted. Answers the steps applied. */
export async function migrateAndPlace(databasePath: string, native?: NativeSqlite): Promise<number> {
  const applied = migrateOnly(databasePath, native);
  await placePeople(databasePath, native);
  if (applied > 0) await releaseLapsedJobs(databasePath, native);
  return applied;
}

/** Explicit bootstrap creates the database before applying the normal volume migration. */
export function bootstrapDatabase(databasePath: string, native?: NativeSqlite): number {
  if (!databasePath) throw new StartupError('bootstrap requires a database path on its mounted volume');
  configureSqliteLibrary(native);
  const sqlite = new Database(databasePath, { create: true });
  try {
    if (sqlite.query(requestTablesSql().sql).get() && sqlite.query<{ state: string }, []>(operatorSnapshotSql().sql).get()?.state === 'accepted') {
      throw new StartupError('Finish the accepted request with myco server update --target local before creating this Deployment again.');
    }
  } finally { sqlite.close(); }
  return migrateOnly(databasePath, native);
}

export type VolumeMetaKey = 'deployment_id' | 'version' | 'maintenance_claim';

/**
 * A `schema_meta` value of the volume `databasePath` holds, read without changing it: the ledger a start reads before it
 * decides whether the volume needs migrating, and the values a volume's identity is made of. A volume that does not
 * exist yet, or holds no meta table, answers null rather than being created or migrated by the read.
 */
export function volumeMetaValue(databasePath: string, key: VolumeMetaKey, native?: NativeSqlite): string | null {
  if (!existsSync(databasePath)) return null;
  configureSqliteLibrary(native);
  const sqlite = new Database(databasePath, { readonly: true });
  try {
    sqlite.exec('PRAGMA busy_timeout = 5000');
    return (sqlite.query('SELECT value FROM schema_meta WHERE key = ?').get(key) as { value: string } | null)?.value ?? null;
  } catch (err) {
    // An absent meta table is a volume at version 0, not a failure; anything else is the caller's to see.
    if (/no such table/i.test((err as Error).message)) return null;
    throw err;
  } finally {
    sqlite.close();
  }
}

/** What a volume holds, as an inspection shows it: `owner` is null until the volume is at this build's schema. */
export interface NativeInspection { version: number | null; deploymentId: string | null; owner: OwnerLinkState | null }

/** Reads a volume's stamp and its first administrator over one open, so a volume replaced meanwhile cannot mix the two. */
export function inspectNativeDeployment(databasePath: string, native?: NativeSqlite): Promise<NativeInspection> {
  return withNativeStore(databasePath, { mode: 'read', native }, async db => {
    const version = await storedSchemaVersion(db);
    const deploymentId = await storedDeploymentId(db);
    return { version, deploymentId, owner: deploymentId && version === SERVER_SCHEMA_VERSION ? await ownerLinkState(db) : null };
  });
}

/** The schema step this volume is stamped at: 0 for a volume with no ledger yet. */
export function stampedSchemaVersion(databasePath: string, native?: NativeSqlite): number {
  return Number(volumeMetaValue(databasePath, 'version', native) ?? 0);
}

/** Whether a start must change this volume before it serves it: its schema is behind this build, or its people are not yet placed. */
export async function nativeNeedsUpdate(databasePath: string, native?: NativeSqlite): Promise<boolean> {
  return stampedSchemaVersion(databasePath, native) < SERVER_SCHEMA_VERSION
    || withNativeStore(databasePath, { mode: 'read', native }, needsPlacement);
}

/** What a process that died before it served says on its way out: a read command names the read, a start names the start. */
export function exitFailureLine(_argv: readonly string[], message: string): string {
  return `myco-server failed to start: ${message}\n`;
}

/**
 * What a deployment needs to start, whoever assembled it.
 *
 * The environment is one source and a deployment's own stored configuration is
 * another; both land here, and the start path below reads nothing else.
 */
export interface DeploymentOptions extends TrustedProxyConfig {
  databasePath: string;
  blobDir: string;
  port?: number;
  transport?: 'loopback' | 'proxy';
  sourceFrom?: 'socket' | 'proxy';
  bind?: 'loopback' | 'all';
  /** A dashboard build mounted as a directory. */
  uiDir?: string;
  /** A dashboard build the deployment carries. */
  uiAssets?: StaticAssets;
  /** The native artifacts the deployment carries, or absent to locate them on the host. */
  native?: NativeSqlite;
  /** This Deployment's own recovery producer, where the host process gives it one. */
  recovery?: ServerEnv['recovery'];
  canUpdateServer?: ServerEnv['canUpdateServer'];
  origin?: string;
  fleet?: number;
  SECRET_WRAP_KEY?: string;
  SESSION_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  /**
   * The launch this deployment binds, built from a callback origin it can only
   * read once the socket is bound. Absent, the in-process embedding runtime is bound.
   */
  harnessLaunchFor?: (callbackOrigin: () => string) => NonNullable<Parameters<typeof serve>[0]['harnessLaunch']>;
  harnessTasks?: readonly string[];
  /** Stop attached runtime work while the run-control listener and database remain available. */
  beforeStop?: () => Promise<void>;
}

/** What an operator sets a source-identity value under, in the vocabulary of the surface that holds it. */
export interface SourceNames {
  sourceFrom: string;
  header: string;
  hops: string;
}

/**
 * A deployment declaring a proxy source establishes identity only with a header
 * it trusts and at least one hop; declaring neither leaves it answering 503 to
 * every request while reporting healthy. Refusing at startup reports it once.
 */
export function assertSourceIdentity(
  config: { sourceFrom?: string; header?: string; trustedHops?: number },
  names: SourceNames,
): void {
  if (config.sourceFrom !== 'proxy') return;
  if ((config.header ?? '') === '') {
    throw new StartupError(`${names.sourceFrom}=proxy requires ${names.header} to name the header this deployment's proxy sets`);
  }
  if ((config.trustedHops ?? 1) < 1) {
    throw new StartupError(`${names.sourceFrom}=proxy requires ${names.hops} to be at least 1`);
  }
}

/** The names a caller that supplies options directly would fix a source-identity value under. */
const OPTION_NAMES: SourceNames = { sourceFrom: 'sourceFrom', header: 'trustedHeader', hops: 'trustedHops' };

/**
 * Where a deployment reads its caller's address from, decided rather than left
 * open.
 *
 * A deployment that names neither a socket source nor a trusted header
 * establishes no identity, and the core answers 503 to every request while
 * `/health` stays 200 — a server that looks up and serves nothing. A deployment
 * that names a header is behind a proxy and keeps reading it; one that names
 * nothing at all is reached directly, which is the only remaining shape.
 */
export function resolvedSourceFrom(options: { sourceFrom?: 'socket' | 'proxy'; header?: string }): 'socket' | 'proxy' {
  if (options.sourceFrom !== undefined) return options.sourceFrom;
  return (options.header ?? '') === '' ? 'socket' : 'proxy';
}

/**
 * Bring a deployment up: validate its options, bind the launch to the
 * port the socket resolves to, serve, and drain on the orchestrator's signal.
 *
 * Every value is decided by the caller. This is the one start path, and the two
 * front doors differ only in where they read their values from — so the
 * refusals live here, where both meet them, rather than in one caller.
 */
export async function startDeployment(options: DeploymentOptions): Promise<StartedDeployment> {
  const sourceFrom = resolvedSourceFrom(options);
  assertSourceIdentity({ ...options, sourceFrom }, OPTION_NAMES);

  // The requested port is not the bound one where the kernel chooses it, and a
  // runtime told the wrong address posts its ending nowhere. The origin is read
  // at each launch, from the socket, and a launch before the socket is bound is
  // one the queue holds rather than one the row fails on.
  let boundPort: number | null = null;
  let started: Awaited<ReturnType<typeof serve>> | undefined;
  const deployment = () => {
    if (started === undefined) throw new RuntimeDraining('the deployment is not ready for in-process work');
    return started;
  };
  const runtime = options.harnessLaunchFor === undefined
    ? new EmbeddingRuntime(() => deployment().env, (input, init) => deployment().handleInProcess(new Request(input, init)))
    : undefined;
  const launchFor = options.harnessLaunchFor ?? ((origin) => runtime!.launchFor(origin));
  const harnessLaunch = launchFor(() => {
    if (boundPort === null) throw new RuntimeDraining('the deployment has not bound its port, so no runtime can be told where to call back');
    return `http://127.0.0.1:${boundPort}`;
  });

  started = await serve({
    databasePath: options.databasePath,
    blobDir: options.blobDir,
    port: options.port ?? DEFAULT_PORT,
    transport: options.transport ?? 'loopback',
    bind: options.bind ?? 'loopback',
    sourceFrom,
    header: options.header,
    trustedHops: options.trustedHops ?? 1,
    uiDir: options.uiDir,
    ...(options.uiAssets === undefined ? {} : { uiAssets: options.uiAssets }),
    ...(options.native === undefined ? {} : { native: options.native }),
    ...(options.recovery === undefined ? {} : { recovery: options.recovery }),
    canUpdateServer: options.canUpdateServer ?? (() => false),
    ...(harnessLaunch === undefined ? {} : { harnessLaunch }),
    harnessTasks: options.harnessTasks ?? runtime?.tasks,
    origin: options.origin,
    ...(options.fleet === undefined ? {} : { fleet: options.fleet }),
    SECRET_WRAP_KEY: options.SECRET_WRAP_KEY,
    SESSION_SECRET: options.SESSION_SECRET,
    GITHUB_CLIENT_ID: options.GITHUB_CLIENT_ID,
    GITHUB_CLIENT_SECRET: options.GITHUB_CLIENT_SECRET,
    GITHUB_APP_PRIVATE_KEY: options.GITHUB_APP_PRIVATE_KEY,
  });
  boundPort = started.port;

  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => stopping ??= (async () => {
    try { await options.beforeStop?.(); }
    finally {
      try { await runtime?.stop(); }
      finally { await deployment().stop(); }
    }
  })();

  // SIGTERM is the orchestrator asking for a drain, and the drain is what is
  // awaited here: exiting on the same tick as the stop call ends the process
  // with in-flight requests still open, which is the thing
  // `stop_grace_period` exists to avoid. A second signal exits immediately, so
  // an operator is never stuck behind a request that will not finish.
  let draining = false;
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      if (draining) process.exit(0);
      draining = true;
      void stop().then(() => process.exit(0), () => process.exit(1));
    });
  }

  return { port: started.port, handleInProcess: started.handleInProcess, stop, env: started.env, ...(harnessLaunch === undefined ? {} : { harnessLaunch }) };
}

export async function main(): Promise<StartedDeployment | undefined> {
  if (process.argv.includes('--bootstrap-only')) {
    bootstrapDatabase(requireEnv('MYCO_DATABASE'));
    return undefined;
  }
  if (process.argv.includes('--migrate-only')) {
    await migrateAndPlace(requireEnv('MYCO_DATABASE'));
    return undefined;
  }

  const transport = process.env.MYCO_TRANSPORT ?? 'loopback';
  if (transport !== 'loopback' && transport !== 'proxy') {
    throw new StartupError(`MYCO_TRANSPORT must be 'loopback' or 'proxy', and is ${JSON.stringify(transport)}`);
  }

  const sourceFrom = process.env.MYCO_SOURCE_FROM;
  if (sourceFrom !== undefined && sourceFrom !== 'socket' && sourceFrom !== 'proxy') {
    throw new StartupError(`MYCO_SOURCE_FROM must be 'socket' or 'proxy', and is ${JSON.stringify(sourceFrom)}`);
  }
  assertSourceIdentity(
    { sourceFrom, header: process.env.MYCO_TRUSTED_HEADER, trustedHops: positiveInt('MYCO_TRUSTED_HOPS', 1) },
    { sourceFrom: 'MYCO_SOURCE_FROM', header: 'MYCO_TRUSTED_HEADER', hops: 'MYCO_TRUSTED_HOPS' },
  );

  // A fleet of none is not a fleet: refusing at startup reports it once, rather than as every dispatch running unbounded.
  const fleetEnv = (): number => {
    const n = positiveInt('MYCO_FLEET', 1);
    if (n < 1) throw new StartupError('MYCO_FLEET must be a whole number of runtimes, 1 or more');
    return n;
  };

  const bind = process.env.MYCO_BIND ?? 'loopback';
  if (bind !== 'loopback' && bind !== 'all') {
    throw new StartupError(`MYCO_BIND must be 'loopback' or 'all', and is ${JSON.stringify(bind)}`);
  }

  // A dashboard directory is optional; one that is named must hold the shell.
  const uiDir = process.env.MYCO_UI_DIR === '' ? undefined : process.env.MYCO_UI_DIR;
  if (uiDir !== undefined && statSync(join(uiDir, 'index.html'), { throwIfNoEntry: false })?.isFile() !== true) {
    throw new StartupError(`MYCO_UI_DIR names ${uiDir}, which holds no index.html`);
  }

  return startDeployment({
    bind,
    uiDir,
    databasePath: requireEnv('MYCO_DATABASE'),
    blobDir: requireEnv('MYCO_BLOB_DIR'),
    port: positiveInt('MYCO_PORT', DEFAULT_PORT),
    transport,
    sourceFrom,
    header: process.env.MYCO_TRUSTED_HEADER,
    origin: process.env.MYCO_ORIGIN,
    ...(process.env.MYCO_FLEET === undefined ? {} : { fleet: fleetEnv() }),
    trustedHops: positiveInt('MYCO_TRUSTED_HOPS', 1),
    SECRET_WRAP_KEY: secretOf('SECRET_WRAP_KEY', false),
    SESSION_SECRET: secretOf('SESSION_SECRET', false),
    GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID,
    GITHUB_CLIENT_SECRET: secretOf('GITHUB_CLIENT_SECRET', false),
    GITHUB_APP_PRIVATE_KEY: secretOf('GITHUB_APP_PRIVATE_KEY', false),
  });
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    // One line, no stack: a stack in a container log discloses paths and
    // surrounding source to whoever can read the log.
    process.stderr.write(exitFailureLine(process.argv, err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
}
