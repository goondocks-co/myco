import { guardDeploymentBlobWrites } from '../../core/recovery-objects.js';
import { countFailedWrites } from '../../core/stored-files.js';
import { cloudflareCompletionProvider, type CompletionBinding } from './completion.js';
import { cloudflareDecisionModel, type DecisionBinding } from './decision.js';
import { configuredCompletionProvider } from '../../core/completion/configured-provider.js';
/**
 * The Cloudflare adapter: bindings in, `ServerEnv` out.
 *
 * This file and its siblings are the ONLY place in the server where a Cloudflare
 * product, header, or error string may be named. The bindings keep the names
 * `wrangler.toml` declares — renaming them would force a binding change on a live
 * deployment for no architectural gain — and the mapping to product vocabulary
 * happens here.
 */
import { d1StoreMaintenance } from './store-maintenance.js';
import type {
  BlobFailureClassifier, BlobStore, ErrorClassifier, JobBudget, OwnerBindings,
  PlatformDescriptor, RateLimiter, RelationalStore, ServerEnv,
} from '../../core/adapters.js';
import { cloudflareSourceOf } from './source.js';
import { CLOCK_MANUAL, clockStub, type DeploymentClock } from './deployment-clock.js';
import { PRODUCER_NAME, type RecoveryProducer } from './recovery-producer-object.js';
import { boundRecoveryConfiguration, recoveryAdmissionWire, type StagingBucket } from './recovery-export.js';
import { classifyR2BlobFailure } from './r2-digest.js';
import { markRecordedLaunch } from '../../db/runs/claim.js';
import { deploymentStore } from './deployment-store.js';
import { wrappingKeyFromText } from '../wrapping-key.js';
import { cloudflareVectorStore, type VectorIndex } from './vectors.js';
import { cloudflareEmbeddingProvider, type EmbeddingBinding } from './embedding.js';
import { cloudflareEmbeddingLaunch, type HostedRunLifetime } from './embedding-runtime.js';
import { EMBEDDING_TASK } from '../../core/embedding/task.js';
import { configuredEmbeddingProvider, embeddingProviderFor, type EmbeddingPlatform } from '../../core/embedding/configured-provider.js';

/** This Worker's embedding platform: the Cloudflare target, and Workers AI where the binding is declared. */
function embeddingPlatform(bindings: Pick<CloudflareBindings, 'AI'>): EmbeddingPlatform {
  const ai = bindings.AI;
  return { target: 'cloudflare', ...(ai === undefined ? {} : { bindingProvider: (selection, mask) => cloudflareEmbeddingProvider(ai, selection, mask) }) };
}

/** The edge's asset store, read through its binding. */
export interface DashboardAssets {
  fetch(request: Request): Promise<Response>;
}

/** The bindings `wrangler.toml` declares, exactly as the Worker receives them. */
export interface CloudflareBindings extends OwnerBindings {
  VECTORIZE?: VectorIndex;
  AI?: EmbeddingBinding & CompletionBinding & DecisionBinding;
  MYCO_DB: RelationalStore;
  BUCKET: BlobStore;
  /** The edge's dashboard build: the shell a page request no route serves is answered with. Absent where the configuration serves no dashboard. */
  ASSETS?: DashboardAssets;
  SOURCE_LIMIT: RateLimiter;
  TOKEN_LIMIT: RateLimiter;
  /**
   * The Secrets Store binding holding the secret wrapping key.
   *
   * Optional: a deployment that never stores a Deployment secret
   * serves every other route without one, and the failure should land on the first
   * attempt to seal or open rather than refusing unrelated traffic at boot.
   */
  SECRET_WRAP_KEY?: { get(): Promise<string> };
  /** The Deployment's clock: one Durable Object holding the next wake. Absent under a configuration that declares none. */
  CLOCK?: DurableObjectNamespace<DeploymentClock>;
  /** `record`: a launch that records the run and starts nothing — the parity harness's runtime, never an operator's. */
  HARNESS_LAUNCH_MODE?: string;
  /** `manual` for a Deployment whose clock ticks only when a caller asks; accepted only beside a recording runtime. */
  CLOCK_MODE?: string;
  /** The origin this Deployment is reached at, rendered into the deploy config from the deployment record. */
  MYCO_ORIGIN?: string;
  /** The container fleet's size, rendered into the deploy config beside `max_instances` from the same record. */
  MYCO_FLEET?: string;
  /** The recovery producer: one Durable Object holding an attempt's checkpoint. Absent where none is declared. */
  RECOVERY?: DurableObjectNamespace<RecoveryProducer>;
  /** Where a staging is written. Never the Deployment's own object store. */
  RECOVERY_BUCKET?: StagingBucket;
  /**
   * The account credential the provider's export API requires.
   *
   * It is read by the recovery producer's adapter and by nothing else: it is not lifted into `ServerEnv`, so no
   * route, job, snapshot, manifest or status can carry it, and it is sent to the provider's own API origin only.
   */
  RECOVERY_EXPORT_TOKEN?: string;
  /** The account and database a recovery export may name, rendered from the deployment record. */
  MYCO_RECOVERY_ACCOUNT_ID?: string;
  MYCO_RECOVERY_DATABASE_ID?: string;
  /** The Deployment's public configuration a recovery records, rendered from the deployment record as JSON. */
  MYCO_RECOVERY_CONFIGURATION?: string;
  /** A loopback stand-in for the provider API. A deployed Worker declares none. */
  MYCO_RECOVERY_API_ORIGIN?: string;
}

// Compile-time proof that the platform's own types satisfy the adapter interfaces.
type AssertAssignable<A, B extends A> = B;
export type _RelationalSatisfies = AssertAssignable<RelationalStore, D1Database>;
export type _RateLimitSatisfies = AssertAssignable<RateLimiter, RateLimit>;
export type _BlobStoreSatisfies = AssertAssignable<BlobStore, R2Bucket>;

/** R2 acknowledges a PUT only after it has accepted the stored object. */
function durableR2Bucket(bucket: BlobStore): BlobStore {
  return {
    head: (key) => bucket.head(key),
    ensureDurable: async (key) => (await bucket.head(key)) !== null,
    get: (key, options) => bucket.get(key, options),
    async put(key, value, options) {
      const body=value!==null && options?.size!==undefined && typeof FixedLengthStream==='function'
        ? value.pipeThrough(new FixedLengthStream(options.size)) : value;
      const stored = await bucket.put(key, body, options);
      return { size: stored.size, durable: true };
    },
    delete: (key) => bucket.delete(key),
    list: async (options) => {
      const listed = await bucket.list(options);
      return { objects: listed.objects.map(object => ({ key: object.key, uploaded: object.uploaded })), truncated: listed.truncated };
    },
  };
}
export type _VectorStoreSatisfies = AssertAssignable<VectorIndex, VectorizeIndex>;
export type _CompletionSatisfies = AssertAssignable<CompletionBinding, Ai>;
export type _DecisionSatisfies = AssertAssignable<DecisionBinding, Ai>;
export type _EmbeddingSatisfies = AssertAssignable<EmbeddingBinding, Ai>;
export type _StagingBucketSatisfies = AssertAssignable<StagingBucket, R2Bucket>;

/** D1 reports its own failures with a `D1_ERROR` prefix; nothing else does. */
/**
 * D1's own failures. A reached limit is refused in the words D1 documents
 * (https://developers.cloudflare.com/d1/observability/debug-d1/), and is named apart from any other storage error.
 */
export const classifyD1Error: ErrorClassifier = (message) => {
  if (/exceeded D1's free tier daily row (read|write) limit/.test(message)) return 'store_quota';
  if (/Exceeded maximum DB size|exceeded D1's maximum account storage limit/.test(message)) return 'store_size';
  return message.startsWith('D1_ERROR') ? 'db' : null;
};

/** Cloudflare admission failures are matched here; their text never enters telemetry. */
export const classifyCloudflareError: ErrorClassifier = (message) => {
  if (message === 'this Deployment carries no recovery export target') return 'configuration';
  if (/could not be (cloned|serialized)|does not support serialization|RPC.*(canceled|cancelled|disconnected)/i.test(message)) return 'rpc';
  return classifyD1Error(message);
};

export { classifyR2BlobFailure } from './r2-digest.js';

/**
 * One pass of a draining job on this target. A Worker invocation may make 1,000 calls to the platform's own services
 * on the free plan and 10,000 on a paid one; half the free cap leaves the rest of a tick room on either, and it is
 * the free plan's CPU allowance, not this count, that bounds a pass there. Fifteen seconds of wall time sits well
 * inside the CPU the Worker declares (`[limits] cpu_ms` in wrangler.toml).
 */
const CLOUDFLARE_JOB_BUDGET: JobBudget = { calls: 500, wallMs: 15_000 };

function cloudflarePlatform(bindings: CloudflareBindings, embeddingRuntime = false): PlatformDescriptor {
  const absent = (name: string): boolean =>
    (bindings as unknown as Record<string, unknown>)[name] === undefined;

  return {
    name: 'cloudflare',
    capabilities: () => [
      { capability: 'relational-store', label: 'Project storage', present: !absent('MYCO_DB'), operatorNames: ['MYCO_DB'] },
      { capability: 'blob-store', label: 'Blob storage', present: !absent('BUCKET'), operatorNames: ['BUCKET'] },
      {
        capability: 'rate-limiting',
        label: 'Request rate limiting',
        // Both limiters, one capability: a deployment holding one of them
        // cannot meter what the other covers, so it is not partly capable.
        present: !absent('SOURCE_LIMIT') && !absent('TOKEN_LIMIT'),
        operatorNames: ['SOURCE_LIMIT', 'TOKEN_LIMIT'],
      },
      {
        capability: 'harness-runtime',
        label: bindings.HARNESS_LAUNCH_MODE === 'record' ? 'Harness runtime — recording, starts nothing' : embeddingRuntime ? 'Embedding runtime' : 'Harness runtime',
        present: bindings.HARNESS_LAUNCH_MODE === 'record' || embeddingRuntime,
        operatorNames: [],
      },
    ],
    classifyError: classifyCloudflareError,
    classifyBlobFailure: classifyR2BlobFailure,
    jobBudget: CLOUDFLARE_JOB_BUDGET,
  };
}

/**
 * Maps the Worker's bindings onto the product vocabulary the core speaks.
 *
 * Secrets are picked out by name rather than spread: only the four the owner
 * surface needs reach the core, so a binding added to this deployment for any
 * other purpose never lands on the object every handler receives.
 */
/** What the runtime hands a request for work that outlives its answer. */
export interface DeferredWork {
  lifetime?: HostedRunLifetime;
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * The producer port over this Deployment's own bindings. It hands the core a way to start and read one attempt and
 * nothing else: the account credential stays in the Durable Object's adapter, out of `ServerEnv` entirely.
 */
function recoveryPort(bindings: CloudflareBindings): ServerEnv['recovery'] {
  const producer = bindings.RECOVERY;
  if (producer === undefined || bindings.RECOVERY_BUCKET === undefined) return undefined;
  const object = () => producer.get(producer.idFromName(PRODUCER_NAME));
  const configuration = boundRecoveryConfiguration(bindings);
  return {
    admission: !configuration.ok ? { ready: false, reason: configuration.reason }
      : !bindings.RECOVERY_EXPORT_TOKEN ? { ready: false, code: 'backup_export_credential_missing', reason: 'automatic backups need an export credential; ask the server operator to configure it' }
      : { ready: true },
    admit: async (admission) => object().admit(recoveryAdmissionWire(admission, bindings)),
    settleHold: (token) => object().settleHold(token),
    status: () => object().status(),
    stopAttempt: () => object().stopAttempt(),
    noteSchemaDrift: (attempt) => object().noteSchemaDrift(attempt),
    forgetUnsettledExport: (commandId) => object().forgetUnsettledExport(commandId),
    pendingStagingPrunes: (policy) => object().pendingStagingPrunes({ ...policy, protect: [...policy.protect] }),
    pruneStagings: (request) => object().pruneStagings({ ...request, protect: [...request.protect] }),
  };
}

/** The recording launch: the run row is stamped as launched by a recorder and nothing starts. Used under a recording runtime, never a Deployment's runtime. */
function recordingLaunch(db: RelationalStore): ServerEnv['harnessLaunch'] {
  return async (spec) => { await markRecordedLaunch(db, spec.runId); };
}

/** Request dispatch hands long-lived embedding work to the Deployment clock where one is bound. */
function embeddingLaunch(bindings: CloudflareBindings, deferred: DeferredWork): NonNullable<ServerEnv['harnessLaunch']> {
  const clock = bindings.CLOCK;
  return deferred.lifetime !== 'clock' && clock !== undefined
    ? (spec) => clockStub(clock).launchEmbedding(spec)
    : cloudflareEmbeddingLaunch(bindings.MYCO_ORIGIN!, (work) => deferred.waitUntil(work), { lifetime: deferred.lifetime });
}

/** The fleet as the config states it, or null for an absent or malformed value: a bound that cannot be read is no bound. */
function fleetOf(value: string | undefined): number | null {
  if (value === undefined) return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

export function serverEnvFromBindings(bindings: CloudflareBindings, deferred?: DeferredWork): ServerEnv {
  // A clock that ticks only when asked runs no scheduled work of its own, which
  // is serviceable for a recording deployment and silent breakage for any other.
  if (bindings.CLOCK_MODE === CLOCK_MANUAL && bindings.HARNESS_LAUNCH_MODE !== 'record') {
    throw new Error('CLOCK_MODE=manual is accepted only beside HARNESS_LAUNCH_MODE=record: a Deployment that serves keeps its own clock');
  }
  const embeddingRuntime = deferred !== undefined && bindings.MYCO_ORIGIN !== undefined && bindings.MYCO_ORIGIN !== '';
  // A Secrets Store binding rather than a plain secret: its only retrieval is
  // `await …get()`, which is why the core takes a handle and not a string.
  const wrappingKey = wrappingKeyFromText(
    async () => bindings.SECRET_WRAP_KEY === undefined ? undefined : bindings.SECRET_WRAP_KEY.get(),
    'SECRET_WRAP_KEY', undefined, bindings,
  );
  const outbound: ServerEnv['outbound'] = (input, init) => fetch(input, init);
  const db = deploymentStore(bindings);
  const platform = cloudflarePlatform(bindings, embeddingRuntime);
  return {
    ...(bindings.VECTORIZE === undefined ? {} : { vectors: cloudflareVectorStore(bindings.VECTORIZE) }),
    completionProvider: () => configuredCompletionProvider(db, wrappingKey, outbound, { target: 'cloudflare', ...(bindings.AI === undefined ? {} : { bindingProvider: (model, mask) => cloudflareCompletionProvider(bindings.AI!, model, mask) }) }),
    ...(bindings.AI === undefined ? {} : { includedDecisionModel: cloudflareDecisionModel(bindings.AI) }),
    embeddingProvider: () => configuredEmbeddingProvider(db, wrappingKey, outbound, embeddingPlatform(bindings)),
    embeddingProviderFor: (choice) => embeddingProviderFor(db, wrappingKey, outbound, embeddingPlatform(bindings), choice),
    embeddingPlatform: embeddingPlatform(bindings),
    ...(recoveryPort(bindings) === undefined ? {} : { recovery: recoveryPort(bindings) }),
    ...(db === undefined ? {} : { storeMaintenance: d1StoreMaintenance(db) }),
    ...(bindings.HARNESS_LAUNCH_MODE === 'record' ? { harnessLaunch: recordingLaunch(db) }
      : embeddingRuntime ? { harnessLaunch: embeddingLaunch(bindings, deferred!), harnessTasks: [EMBEDDING_TASK] } : {}),
    ...(bindings.MYCO_ORIGIN === undefined || bindings.MYCO_ORIGIN === '' ? {} : { origin: bindings.MYCO_ORIGIN }),
    ...(fleetOf(bindings.MYCO_FLEET) === null ? {} : { fleet: fleetOf(bindings.MYCO_FLEET)! }),
    // The runtime hands every request a deferral, and the work rides it past the
    // answer. A caller that supplies none has asked for the answer alone: nothing
    // starts, so no work of one request can outlive it unobserved.
    ...(bindings.CLOCK === undefined ? {} : {
      wake: async (): Promise<void> => {
        await clockStub(bindings.CLOCK!).ensure();
      },
    }),
    afterResponse: deferred === undefined ? () => {} : (work) => deferred.waitUntil(work()),
    outbound,
    platform,
    releaseRetention: 'd1-time-travel',
    db,
    blobs: countFailedWrites(guardDeploymentBlobWrites(durableR2Bucket(bindings.BUCKET)), { db, platform }),
    sourceLimit: bindings.SOURCE_LIMIT,
    tokenLimit: bindings.TOKEN_LIMIT,
    wrappingKey,
    secrets: {
      GITHUB_CLIENT_ID: bindings.GITHUB_CLIENT_ID,
      GITHUB_CLIENT_SECRET: bindings.GITHUB_CLIENT_SECRET,
      GITHUB_APP_PRIVATE_KEY: bindings.GITHUB_APP_PRIVATE_KEY,
      SESSION_SECRET: bindings.SESSION_SECRET,
    },
  };
}

export { cloudflareSourceOf };
