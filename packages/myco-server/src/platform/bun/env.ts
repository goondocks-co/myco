import { guardDeploymentBlobWrites } from '../../core/recovery-objects.js';
import { configuredCompletionProvider } from '../../core/completion/configured-provider.js';
/**
 * The self-hosted adapter: a SQLite file and a mounted volume in, `ServerEnv` out.
 *
 * This file and its siblings are the ONLY place the self-hosted server may name a
 * filesystem path or a container primitive.
 */
import type { Database } from 'bun:sqlite';
import type { BlobFailureClassifier, JobBudget, OwnerBindings, PlatformDescriptor, ServerEnv } from '../../core/adapters.js';
import { classifySqliteError, sqliteAnswers, sqliteRelationalStore } from './sqlite.js';
import { diskBlobStore, DIGEST_MISMATCH_MESSAGE } from './blobs.js';
import { inProcessRateLimiter } from './limiter.js';
import { wrappingKeyFromText } from '../wrapping-key.js';
import { sqliteVectorStore } from './vectors.js';
import type { NativeSqlite } from './native.js';
import { configuredEmbeddingProvider, embeddingProviderFor, type EmbeddingPlatform } from '../../core/embedding/configured-provider.js';
import { sqliteStoreMaintenance } from './store-maintenance.js';
import { fenceWrites } from '../../db/meta/write-fence.js';

/** The self-hosted embedding platform: no binding of its own, so every provider is reached over HTTP. */
export const BUN_EMBEDDING_PLATFORM: EmbeddingPlatform = { target: 'bun' };

const SOURCE_LIMIT = { limit: 600, periodMs: 60_000 };
const TOKEN_LIMIT = { limit: 300, periodMs: 60_000 };

export interface BunServerConfig extends OwnerBindings {
  /** The open SQLite database on the mounted volume. */
  sqlite: Database;
  /** Directory on the mounted volume holding content-addressed blobs. */
  blobDir: string;
  /** Base64 key that Deployment secrets are sealed under; supplied from the environment, never from the store it protects. */
  SECRET_WRAP_KEY?: string;
  now?: () => number;
  /** The harness launch this process is given — the self-hosted runner, or the parity harness's recording launch. Absent, every dispatch answers that no runtime is bound. */
  harnessLaunch?: (spec: { runId: string; timeoutSeconds: number; envVars: Record<string, string> }) => Promise<void>;
  /** Tasks this runtime accepts; omitted means every runtime-served task. */
  harnessTasks?: readonly string[];
  /** The origin this Deployment is reached at (`MYCO_ORIGIN`): where the clock's runs call back to. */
  origin?: string;
  /** How many runtimes the self-hosted runner may start at once (`MYCO_FLEET`). */
  fleet?: number;
  /** The native artifacts this deployment carries, or absent to locate them on the host. */
  native?: NativeSqlite;
  /**
   * This Deployment's own recovery producer, where the host process gives it one.
   *
   * The self-hosted producer's work runs in a process this server does not host, so the host hands the capability
   * in rather than this file building it: naming a filesystem path or spawning is the host's business.
   */
  recovery?: ServerEnv['recovery'];
}

/** This store reports a digest rejection in its own words; nothing else does. */
export const classifyBlobFailureOf: BlobFailureClassifier = (message) =>
  message.includes(DIGEST_MISMATCH_MESSAGE) ? 'digest' : null;

/**
 * One pass of a draining job on this target. Its store and blobs are local, so no platform caps the calls; the count
 * bounds one pass's work so the wake loop answers between passes, and the wall time is the same as every target's.
 */
const BUN_JOB_BUDGET: JobBudget = { calls: 2_000, wallMs: 15_000 };

export function bunPlatform(config: BunServerConfig): PlatformDescriptor {
  // Usability, not merely presence: an open handle that cannot answer a trivial query is as missing as no handle at all.
  const storeUsable = (): boolean => sqliteAnswers(config.sqlite);

  return {
    name: 'bun',
    capabilities: () => [
      { capability: 'relational-store', label: 'Project storage', present: storeUsable(), operatorNames: ['MYCO_DATABASE'] },
      { capability: 'blob-store', label: 'Blob storage', present: Boolean(config.blobDir), operatorNames: ['MYCO_BLOB_DIR'] },
      {
        capability: 'rate-limiting',
        label: 'Request rate limiting',
        // In-process here, so there is nothing for an operator to configure and
        // nothing that can be absent. Reporting a missing binding for it would
        // be false on this target.
        present: true,
        operatorNames: [],
      },
      { capability: 'harness-runtime', label: 'Harness runtime', present: config.harnessLaunch !== undefined, operatorNames: [] },
    ],
    classifyError: classifySqliteError,
    classifyBlobFailure: classifyBlobFailureOf,
    jobBudget: BUN_JOB_BUDGET,
  };
}

/** The self-hosted env, which also knows how to wait for the work it deferred. */
export interface BunServerEnv extends ServerEnv {
  /** Resolves once every deferred piece of work has settled, including work deferred while it waited. */
  settle(): Promise<void>;
}

export function serverEnvFromBunConfig(config: BunServerConfig): BunServerEnv {
  const now = config.now ?? (() => Date.now());
  // The migrator, which runs before this process serves, keeps the unfenced store; everything served from here writes
  // only while the stamp is this build's and no maintenance claim is held.
  const db = fenceWrites(sqliteRelationalStore(config.sqlite));
  const wrappingKey = wrappingKeyFromText(async () => config.SECRET_WRAP_KEY, 'SECRET_WRAP_KEY', undefined, config);
  const pending = new Set<Promise<void>>();
  return {
    vectors: sqliteVectorStore(config.sqlite, config.native?.vec0),
    completionProvider: () => configuredCompletionProvider(db, wrappingKey, fetch, { target: 'bun' }),
    embeddingProvider: () => configuredEmbeddingProvider(db, wrappingKey, fetch, BUN_EMBEDDING_PLATFORM),
    embeddingProviderFor: (choice) => embeddingProviderFor(db, wrappingKey, fetch, BUN_EMBEDDING_PLATFORM, choice),
    embeddingPlatform: BUN_EMBEDDING_PLATFORM,
    afterResponse: (work) => {
      const tracked: Promise<void> = work().catch(() => undefined).finally(() => { pending.delete(tracked); });
      pending.add(tracked);
    },
    settle: async () => { while (pending.size > 0) await Promise.allSettled([...pending]); },
    outbound: fetch,
    secrets: {
      GITHUB_CLIENT_ID: config.GITHUB_CLIENT_ID,
      GITHUB_CLIENT_SECRET: config.GITHUB_CLIENT_SECRET,
      GITHUB_APP_PRIVATE_KEY: config.GITHUB_APP_PRIVATE_KEY,
      SESSION_SECRET: config.SESSION_SECRET,
    },
    platform: bunPlatform(config),
    releaseRetention: 'journal-due',
    ...(config.harnessLaunch === undefined ? {} : { harnessLaunch: config.harnessLaunch }),
    ...(config.recovery === undefined ? {} : { recovery: config.recovery }),
    ...(config.sqlite === undefined || config.sqlite === null ? {} : { storeMaintenance: sqliteStoreMaintenance(config.sqlite) }),
    ...(config.harnessTasks === undefined ? {} : { harnessTasks: config.harnessTasks }),
    ...(config.origin === undefined || config.origin === '' ? {} : { origin: config.origin }),
    ...(config.fleet === undefined || !Number.isInteger(config.fleet) || config.fleet < 1 ? {} : { fleet: config.fleet }),
    // Self-hosted holds the key the way this project already holds machine
    // secrets: an env value outside the store it protects.
    wrappingKey,
    db,
    blobs: guardDeploymentBlobWrites(diskBlobStore(config.blobDir)),
    sourceLimit: inProcessRateLimiter({ ...SOURCE_LIMIT, now }),
    tokenLimit: inProcessRateLimiter({ ...TOKEN_LIMIT, now }),
  };
}
