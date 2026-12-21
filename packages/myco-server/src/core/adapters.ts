/**
 * The platform adapter contract: everything the server core needs from the
 * environment it runs in, named in product terms rather than platform ones.
 *
 * Every supported deployment target is ONE server product behind these interfaces.
 * Shared code (`core/`, `ingest/`, `read/`, `api/`, `auth/`, `pipeline.ts`,
 * `routes.ts`) depends only on this file; `platform/**` and `entry/**` are the only
 * places a hosting product, a filesystem path, or a container primitive may be
 * named. `tests/myco-server/gates.test.ts` enforces that split.
 *
 * Deliberately NOT here: a deployment's binding names. On a target whose `env`
 * object IS its bindings object, each entry point maps its own inputs into a
 * `ServerEnv` rather than the core learning one platform's binding vocabulary.
 */

import type { DeploymentTarget } from '@goondocks/myco-shared/settings-contract';
import type { EmbeddingProvider } from './embedding/provider.js';
import type { EmbeddingPlatform, EmbeddingProviderAnswer } from './embedding/configured-provider.js';
import type { StoredEmbedding } from './embedding/policy.js';
import type { VectorStore } from './embedding/vectors.js';

// ---------------------------------------------------------------------------
// Relational storage
// ---------------------------------------------------------------------------

import type { RecoveryProducerPort } from './recovery-producer.js';
import type { StoreMaintenancePort } from './store-maintenance.js';

export interface RunResult {
  results: unknown[];
  meta: { changes: number };
}

/** One parameterised statement. `bind` returns a new statement rather than mutating, so a prepared statement is reusable. */
export interface PreparedStatement {
  bind(...values: unknown[]): PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<RunResult>;
}

/** Opaque request state preserved by relational decorators. */
export const RELATIONAL_CONTEXT = Symbol('relationalContext');
/** The relational store. `batch` MUST apply its statements atomically: the ingest path relies on a batch being all-or-nothing for the receipt-and-row commit point. */
export interface RelationalStore {
  prepare(sql: string): PreparedStatement;
  batch(statements: PreparedStatement[]): Promise<RunResult[]>;
}

/** Store decorators carry opaque request state without exposing the underlying store's extra methods. */
export function inheritStoreContext<T extends RelationalStore>(source: RelationalStore, target: T): T {
  const context = source != null && RELATIONAL_CONTEXT in source ? source[RELATIONAL_CONTEXT] : undefined;
  if(context!==undefined)Object.assign(target,{[RELATIONAL_CONTEXT]:context});
  return target;
}

// ---------------------------------------------------------------------------
// Blob storage
// ---------------------------------------------------------------------------

export interface StoredObject {
  size: number;
  /** Publication is stable across a process or host crash. Required before clearing another copy. */
  durable?: true;
}

/** A stored object plus its bytes. */
export interface StoredObjectBody extends StoredObject {
  body: ReadableStream;
}

/** What a read of a stored object asks for: the bytes from `offset` on, at most `length` of them when it is named. */
export interface BlobGetOptions {
  range?: { offset: number; length?: number };
}

export interface BlobPutOptions {
  /** Declared stream length for stores that require a fixed-length body. */
  size?: number;
  /** Hex digest the store verifies against the streamed bytes, rejecting a mismatch. */
  sha256?: string;
  httpMetadata?: { contentType?: string };
}

/** Content-addressed objects under project-prefixed keys. */
/** A page of a store's key space: at most `limit` objects whose keys sort after `startAfter`. */
export interface BlobListOptions { limit: number; startAfter?: string }
/** One listed object and when its bytes landed. */
export interface ListedObject { key: string; uploaded: Date }
export interface BlobListing { objects: ListedObject[]; truncated: boolean }

export interface BlobStore {
  head(key: string): Promise<StoredObject | null>;
  /** Proves an existing publication is crash-stable; absence answers false and storage errors throw. */
  ensureDurable?(key: string): Promise<boolean>;
  /** The object's bytes, from `range.offset` and at most `range.length` when named; `size` is the whole object's either way. */
  get(key: string, options?: BlobGetOptions): Promise<StoredObjectBody | null>;
  put(key: string, value: ReadableStream | null, options?: BlobPutOptions): Promise<StoredObject>;
  delete(key: string): Promise<void>;
  /** One page of stored objects in key order after `startAfter`; `truncated` says more objects follow the page. */
  list(options: BlobListOptions): Promise<BlobListing>;
}

/** Relational metadata and immutable content storage without request or runtime authority. */
export interface ContentStore { db:RelationalStore;blobs:BlobStore }

/** The platform's required retention policy for journaled physical objects. */
export interface ObjectReleaseStore extends ContentStore { readonly releaseRetention: 'journal-due' | 'd1-time-travel' }

// ---------------------------------------------------------------------------
// Source identity and rate limiting
// ---------------------------------------------------------------------------

/**
 * The call the Deployment makes outward.
 *
 * Named as the call signature of `fetch` rather than `typeof fetch`: a
 * platform's declaration of the global carries members beyond the call — Bun's
 * adds `preconnect` — and nothing here reaches for them, so a double that only
 * answers requests satisfies this.
 */
export type OutboundFetch = (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>;

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * The caller's source identity, or null when the platform cannot establish one.
 * A null identity is a server-side failure, not an anonymous caller: the core
 * answers 503 rather than admitting unmetered traffic.
 */
export type SourceIdentity = (request: Request) => string | null;

// ---------------------------------------------------------------------------
// Telemetry and error classification
// ---------------------------------------------------------------------------

/** Broad cause of a failure. It decides retryable vs terminal; `db` is any storage-layer error the adapter recognises as its own. */
/**
 * `store_quota` and `store_size` are the store's platform limits: a daily usage limit reached, or the database at its
 * maximum size. Both answer 503 and are retried; neither refuses a member's capture.
 */
export type ErrorClass = 'parse' | 'store_quota' | 'store_size' | 'constraint' | 'schema' | 'db' | 'revoked' | 'configuration' | 'rpc' | 'unknown';

/**
 * A platform's recogniser for its own storage errors, consulted only after the
 * platform-independent causes are ruled out. Each target's driver reports failures
 * in its own vocabulary, which shared code never learns.
 */
export type ErrorClassifier = (message: string) => ErrorClass | null;

export type BlobStoreFailure = 'digest' | 'other';

/**
 * A platform's recogniser for its hosted blob store's digest rejection. The
 * store reports a mismatch only in its own vocabulary, which shared code never
 * learns; a message no recogniser claims classifies as a generic failure.
 */
export type BlobFailureClassifier = (message: string) => BlobStoreFailure | null;

// ---------------------------------------------------------------------------
// The environment the core runs against
// ---------------------------------------------------------------------------

/** Infrastructure credentials for GitHub sign-in, App signing and dashboard sessions. */
export interface OwnerBindings {
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  SESSION_SECRET?: string;
}

export type CaptureMask = (text: string) => string;
declare const serverMask: unique symbol;
/** The filter over every sealed slot and the server's configuration, made only by the sealed store. */
export type ServerMask = CaptureMask & { readonly [serverMask]: true };

/**
 * The key Deployment-held secrets are sealed under.
 *
 * A HANDLE, not a value, and asynchronous on purpose: on a hosted target the key
 * arrives through a platform binding whose only retrieval is `await …get()`, so a
 * plain string field could not carry it. Per this file's own rule, anything
 * holding a resource handle rides `ServerEnv`.
 *
 * The key never rests in the store it protects. A deployment given no key must
 * fail loudly on first use — `material()` throwing by name — rather than fall back
 * to storing anything in the clear, which silently undoes the separation this
 * interface exists to create.
 */
export interface SecretWrappingKey {
  /** Bind configured secrets to a text filter without exposing those values to the caller. */
  captureMask(exact: readonly string[]): Promise<CaptureMask>;
  /** Raw key material for AES-256-GCM. Throws by name when the deployment has none configured. */
  material(): Promise<ArrayBuffer>;
  /**
   * Which key the material is, recorded on every sealed row.
   *
   * Recorded and not yet resolved: nothing maps a version back to key material, so
   * a deployment holds one key and rotating it makes every existing row
   * undecryptable until each credential is re-entered. The column is what a later
   * re-wrap needs to identify rows by; it does not by itself make rotation
   * non-disruptive, and #964 owns making that true.
   */
  version(): Promise<number>;
}

/**
 * A thing the Deployment can do, named the way the product names it.
 *
 * The core reports what the platform declares rather than knowing any
 * platform's binding names itself, which is why `api/status.ts` names no
 * binding.
 *
 * The two targets configure the same capability under different operator names,
 * and a surface reporting those names speaks two vocabularies for one thing and
 * cannot state anything stable across targets. It also runs against this
 * repository's standing rule that surfaces name outcomes, not mechanisms.
 *
 * A capability may be present without an operator name at all: rate limiting is
 * in-process on the self-hosted target and configured per-binding on the hosted
 * one. Reporting it as a missing binding on the target that does not use
 * bindings for it would be false.
 */
type CapabilityId = 'relational-store' | 'blob-store' | 'rate-limiting' | 'harness-runtime';

export interface CapabilityStatus {
  capability: CapabilityId;
  /** Product wording, identical on every target. */
  label: string;
  present: boolean;
  /** What an operator configures on THIS target; empty when nothing is configured for it. */
  operatorNames: readonly string[];
}

export interface PlatformDescriptor {
  /** The deployment target this platform is. */
  name: DeploymentTarget;
  /**
   * What this deployment can do, and which of its own names an operator would
   * fix. One entry per capability, present or not, so a surface can state the
   * same sentence on both targets.
   */
  capabilities(): CapabilityStatus[];
  /** Recognises this platform's storage errors; consulted only after the platform-independent causes are ruled out. */
  classifyError: ErrorClassifier;
  /** Recognises a hosted blob store's digest rejection; absent where the server runs the store itself. */
  classifyBlobFailure?: BlobFailureClassifier;
  /** What one pass of a draining job may spend on this platform: store and blob calls, and wall-clock time. */
  jobBudget: JobBudget;
}

/**
 * What one pass of a draining job may spend: `calls` store and blob calls, and `wallMs` of wall-clock time,
 * whichever runs out first. The calls fit inside the tightest per-invocation cap the platform imposes with room for
 * the other jobs one tick runs; the wall time keeps a pass short enough that the next is chained rather than one
 * pass holding the invocation.
 */
export interface JobBudget {
  calls: number;
  wallMs: number;
}

/**
 * Everything the server core needs, assembled by a platform entry point.
 *
 * Which carrier a dependency takes: anything holding a RESOURCE HANDLE rides here,
 * where a handler reaches it through `env`. A per-deployment pure function and the
 * clock ride `ServerDeps` on `createServer`: they are fixed for the process rather
 * than owned by the environment.
 *
 * LIFETIME. An entry point may assemble this per request or once per process, and
 * the core must behave identically either way: no handler may carry state across
 * requests through `env`, and no adapter may assume it is reused. A target whose
 * storage hands out per-request handles is then free to build one each time
 * without the core noticing.
 *
 * Deploy secrets are nested rather than flattened. Flattening puts every secret in
 * lexical scope for all ~27 handlers that take a `ServerEnv`, including read
 * handlers that have no business seeing one, and welds the core's secret shape to
 * one target's binding shape.
 */
export interface ServerEnv extends ObjectReleaseStore {
  /** Whether this process belongs to the native operator’s managed service. */
  canUpdateServer?: () => boolean;
  /** Who answers quick jobs now: a model, a held choice, or null where a runner's agent answers. */
  completionProvider?: () => Promise<import('./completion/provider.js').QuickJobsCompletion>;
  /** Asks the decision model this platform includes; absent where it includes none. A failure is a `DecisionUnavailable`. */
  includedDecisionModel?: (request: import('./decision/questions.js').PreparedDecision, signal: AbortSignal) => Promise<unknown>;
  vectors?: VectorStore;
  embeddingProvider?: () => Promise<EmbeddingProvider | null>;
  /** The provider an embedding choice resolves to on this Deployment, or why it cannot compute vectors here now; with no choice named, the stored one. */
  embeddingProviderFor?: (choice?: StoredEmbedding) => Promise<EmbeddingProviderAnswer>;
  /** What the embedding policy resolves against: absent, the platform's target with no embedding binding of its own. */
  embeddingPlatform?: EmbeddingPlatform;
  platform: PlatformDescriptor;
  sourceLimit: RateLimiter;
  tokenLimit: RateLimiter;
  secrets: OwnerBindings;
  /** The key Deployment-held secrets are sealed under; supplied per target, never stored. */
  wrappingKey: SecretWrappingKey;
  /** Launch a harness runtime for one run, its dispatch handed as environment. Present only where a target has one; `core/harness.ts` is its one caller. */
  harnessLaunch?: (spec: { runId: string; timeoutSeconds: number; envVars: Record<string, string> }) => Promise<void>;
  /** Tasks this runtime accepts; omitted means every runtime-served task. */
  harnessTasks?: readonly string[];
  /**
   * This Deployment's hosted recovery producer, where the target has one. The account credential the producer's
   * export needs is held by the target's own adapter and never reaches this env, so no route, job or report can
   * carry it; only starting an attempt and reading its progress cross this seam.
   */
  recovery?: RecoveryProducerPort;
  /** This target's store maintenance: what it can check and optimize, and how. Absent, every check is unavailable. */
  storeMaintenance?: StoreMaintenancePort;
  /**
   * Wake the Deployment soon. Requested work — a dispatch, a queued run — calls
   * this so the tick that sweeps and drains follows without waiting for the
   * clock. The tick names its own next instant; a target only delivers it.
   * Absent on an env with no clock, and a wake that fails never fails the work.
   */
  wake?: () => Promise<void>;
  /**
   * The origin this Deployment is reached at, as the operator declared it —
   * where a run the clock dispatches calls back to. Never learned from a
   * request: a Host header is the caller's to write. Absent, the clock
   * schedules nothing.
   */
  origin?: string;
  /** How many harness runtimes this Deployment may start at once — the fleet the operator deployed (`MYCO_FLEET`). Absent means no such bound is known. */
  fleet?: number;
  /** Starts `work` to finish after the answer has been sent. The work settles its own failures; nothing in the request awaits it. */
  afterResponse(work: () => Promise<void>): void;
  /** The Deployment's outbound HTTP, for a call the core makes on its own behalf. */
  outbound: OutboundFetch;
}
