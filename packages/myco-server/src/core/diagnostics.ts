/**
 * What this Deployment can say about itself, as one document.
 *
 * Every fact comes from a producer that already serves a surface: the schema
 * read, the platform's capability list, the worker liveness counts, the fleet
 * read, the claim queue, the project list, the transcript backlog, the spores
 * the embedding run reports left out of calibration and the job registry.
 * Nothing here queries for itself, so a diagnostics document and the Status
 * page cannot disagree about the same fact.
 *
 * The document is a fixed field set, and it carries no free text: a store this
 * handler could not question is reported by a named state, never by the error it
 * raised, and a refusal is a term from a closed vocabulary rather than a
 * sentence. A message is a place a path, a key or a captured body can appear.
 */
import type { ServerEnv } from './adapters.js';
import type { WorkerLiveness } from '../db/runs/status.js';
import { isKnownWorkerCapability } from '@goondocks/myco-shared/repository';
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import { SERVER_SCHEMA_VERSION } from '../constants.js';
import { schemaVersion } from '../read/meta.js';
import {
  sessions_listProjects as listProjects,
  type sessions_ProjectRow as ProjectRow,
} from '../read/catalog/sessions.js';
import { listQueuedAcrossProjects } from '../db/runs/queue.js';
import { workerLiveness } from '../db/runs/status.js';
import { RETAINED_TASKS } from './task-catalogue.js';
import { heldRun } from '@goondocks/myco-shared/runner-fleet';
import { HELD_BY_WORDS } from '@goondocks/myco-shared/run-holds';
import { declared } from './declared.js';
import { CONTACT_RECENT_MS, isContactOutcome, readWorkerFleet, type ContactOutcome, type WorkerFleetRow } from './worker-contacts.js';
import { pendingTranscripts } from '../ingest/parse.js';
import { DEFERRED_JOBS, SERVER_JOBS, WAKE_CONTINUATIONS } from './jobs.js';
import { CLASSIFIERS } from '../telemetry.js';
import { missingSporeVectors, type MissingSporeVectors } from '../db/embeddings/calibration.js';
import type { EmbeddingProviderAnswer } from './embedding/configured-provider.js';

const DEPLOYMENT_BUNDLE_VERSION = 1;

/** How many queued runs one document lists, oldest first. */
const MAX_QUEUED_REPORTED = 50;

/** What a Deployment document never carries, by class. */
const DEPLOYMENT_OMISSIONS: readonly string[] = [
  'credentials — every stored provider key, and every member, run or grant token',
  'request bodies — the payload of any captured event and any stored blob',
  'authored text — prompts, responses, transcript contents and generated artifacts',
  'free-text detail — a failure is reported by a named state, never by its message',
] as const;

/** One capability this server is configured for. */
interface CapabilityFacts {
  capability: string;
  present: boolean;
  operatorNames: string[];
}

/** A harness a worker reported, and whether it reported it logged in. Its own probe, never a tested provider. */
interface ReportedHarnessFacts {
  id: string;
  authenticated: boolean;
}

/** One worker, by what the Deployment holds about it. */
interface WorkerFacts {
  credentialId: string;
  machineId: string | null;
  /** Null when the stored report could not be read; empty is a worker reporting none. */
  offers: ReportedHarnessFacts[] | null;
  /** Offers outside the shared harness catalogue, counted without their supplied identifiers. */
  unknownOffers: number | null;
  capabilities: string[] | null;
  /** Capability names this Deployment does not know, counted rather than carried. */
  unknownCapabilities: number | null;
  /** Null for a row that records no reason, and for one whose stored reason is outside the vocabulary. */
  lastReason: ContactOutcome | null;
  /** Whether the stored reason is outside the vocabulary: null when none is recorded, else 0 or 1. */
  unknownReason: number | null;
  /** 0 for no recorded contact; null for an unusable stored timestamp. */
  lastSeenAt: number | null;
  busy: { runId: string; projectId: string; task: string | null; unknownTask: number | null; leaseExpiresAt: number | null } | null;
  eligible: boolean;
  recent: boolean | null;
}

/** A task the catalogue retains, or null for one it does not name. */
const knownTask = (task: string | null): string | null => (task !== null && RETAINED_TASKS.some((known) => known === task) ? task : null);

/** A holder the shared vocabulary declares, or null. An inherited key is not a declaration. */
const knownHolder = (heldBy: string | null): string | null => (heldBy !== null && declared(HELD_BY_WORDS, heldBy) !== undefined ? heldBy : null);

/** One queued run, by the facts that explain its wait. */
interface QueuedRunFacts {
  runId: string;
  projectId: string;
  /** Null for a task the catalogue does not retain; the run id still names the row. */
  task: string | null;
  /** Whether the stored task is outside the catalogue: null when the row names none. */
  unknownTask: number | null;
  queuedAt: number | null;
  /** Null for a holder the shared vocabulary does not name. */
  heldBy: string | null;
  /** Whether the stored holder is outside the vocabulary: null when the row names none. */
  unknownHeldBy: number | null;
  /** Whether the row still names the credential of a launch, which is what keeps it out of the claim queue. */
  launched: boolean;
}

/** A project, by what it has received. */
interface ProjectFacts {
  projectId: string;
  sessionCount: number;
  lastActivityAt: number | null;
  archivedAt: number | null;
  unavailableFields: Array<'lastActivityAt' | 'archivedAt'>;
}

/** One declared unit of recurring work, and whether this Deployment runs it. */
interface DeclaredWorkFacts {
  name: string;
  kind: 'job' | 'deferred' | 'continuation';
  /** The deepest power state a job still runs at; null for a continuation, which no power state gates. */
  runsThrough: string | null;
  /** Who owns a job that is declared without an implementation. */
  owner: string | null;
}

/**
 * Whether the store could be questioned at all.
 *
 * `unavailable` is one named state for a store that is missing, misconfigured or
 * unreachable: telling the three apart would mean carrying the platform's
 * message.
 */
type StoreState = 'readable' | 'unavailable';

type MissingAcross = Array<{ projectId: string } & MissingSporeVectors> | { state: 'unavailable' } | null;

interface DeploymentDiagnostics {
  bundle: 'myco.deployment.diagnostics';
  bundleVersion: number;
  generatedAt: number;
  store: StoreState;
  schema: { expected: number; found: number | null; matches: boolean };
  capabilities: CapabilityFacts[];
  absentCapabilities: string[];
  /** Null when the store could not be questioned: zero workers would read as none attached. */
  workers: (WorkerLiveness & { recentWithinMs: number; fleet: WorkerFacts[] }) | null;
  /** Null when the store could not be questioned. */
  queuedRuns: QueuedRunFacts[] | null;
  /** Null when the store could not be questioned. */
  projects: ProjectFacts[] | null;
  /** Null when the store could not be questioned. */
  ingestBacklog: { state: 'building' } | { limited?: true; pendingTranscripts: number; pendingImportedTranscripts: number; pendingBytes: number; pendingImportedBytes: number } | null;
  /**
   * Each Project with spores left out of relevance calibration under the configured embedding model while the vector
   * store does not return their vectors, as the embedding run reports them. `unavailable` when the configured
   * embedding model, or a stored key it needs, could not be read. Null when the store could not be questioned, no embedding model is configured,
   * or a Project's count is not ready.
   */
  missingSporeVectors: MissingAcross;
  /** Declared from the registry, so it is answered whether or not the store can be read. */
  declaredWork: DeclaredWorkFacts[];
  /** The closed vocabulary a refusal's code is drawn from, which is what joins this document to a member's refusal log. */
  refusalVocabulary: readonly string[];
  omissions: readonly string[];
}

/** Every declared unit of recurring work, from the one registry that owns their names. */
export function declaredWork(): DeclaredWorkFacts[] {
  return [
    ...SERVER_JOBS.map((job) => ({ name: job.name, kind: 'job' as const, runsThrough: job.runsThrough, owner: null })),
    ...DEFERRED_JOBS.map((job) => ({ name: job.name, kind: 'deferred' as const, runsThrough: job.runsThrough, owner: job.owner })),
    ...WAKE_CONTINUATIONS.map((c) => ({ name: c.name, kind: 'continuation' as const, runsThrough: null, owner: null })),
  ];
}

/** A stored timestamp the document can render, or null when absent or unusable. */
const diagnosticInstant = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && !Number.isNaN(new Date(value).getTime()) ? value : null;

const projectFacts = (row: ProjectRow): ProjectFacts => ({
  projectId: row.projectId,
  sessionCount: row.sessionCount,
  lastActivityAt: diagnosticInstant(row.lastActivityAt),
  archivedAt: diagnosticInstant(row.archivedAt),
  unavailableFields: (['lastActivityAt', 'archivedAt'] as const)
    .filter((field) => row[field] !== null && diagnosticInstant(row[field]) === null),
});

const workerFacts = (row: WorkerFleetRow): WorkerFacts => {
  const held = heldRun(row.busy);
  const lastSeenAt = diagnosticInstant(row.lastSeenAt);
  return {
    credentialId: row.credentialId,
    machineId: row.machineId,
    offers: row.offers === null ? null : row.offers.filter((offer) => Object.hasOwn(HARNESS_CREDENTIALS, offer.id)).map((offer) => ({ id: offer.id, authenticated: offer.authenticated })),
    unknownOffers: row.offers === null ? null : row.offers.filter((offer) => !Object.hasOwn(HARNESS_CREDENTIALS, offer.id)).length,
    capabilities: row.capabilities === null ? null : row.capabilities.filter(isKnownWorkerCapability),
    // A worker reports its own strings; only the ones this Deployment knows are carried, and the rest are counted so an absence is not read as none reported.
    unknownCapabilities: row.capabilities === null ? null : row.capabilities.filter((value) => !isKnownWorkerCapability(value)).length,
    lastReason: row.lastReason !== null && isContactOutcome(row.lastReason) ? row.lastReason : null,
    // A stored reason outside the vocabulary is counted, never carried.
    unknownReason: row.lastReason === null ? null : isContactOutcome(row.lastReason) ? 0 : 1,
    lastSeenAt,
    busy: held === null ? null : {
      runId: held.runId, projectId: held.projectId, leaseExpiresAt: diagnosticInstant(held.leaseExpiresAt),
      task: knownTask(held.task),
      unknownTask: held.task === null ? null : knownTask(held.task) === null ? 1 : 0,
    },
    eligible: row.eligible,
    recent: lastSeenAt === null ? null : row.recent,
  };
};

function queuedFacts(row: { id: string; projectId: string; task: string | null; queuedAt: number; heldBy: string | null; dispatchedBy: string | null }): QueuedRunFacts {
  return {
    runId: row.id, projectId: row.projectId, queuedAt: diagnosticInstant(row.queuedAt), launched: row.dispatchedBy !== null,
    task: knownTask(row.task),
    unknownTask: row.task === null ? null : knownTask(row.task) === null ? 1 : 0,
    heldBy: knownHolder(row.heldBy),
    unknownHeldBy: row.heldBy === null ? null : knownHolder(row.heldBy) === null ? 1 : 0,
  };
}

/**
 * The Deployment's own diagnostics.
 *
 * The capability list and the job registry are this server's configuration and
 * are answered before anything is read, so a Deployment whose store is unusable
 * still says what it is configured to do. Everything the store answers is read
 * inside one attempt. A failure preserves a schema version already read and
 * leaves downstream facts null beside `store: 'unavailable'`.
 */
export async function deploymentDiagnostics(env: ServerEnv, now: number): Promise<DeploymentDiagnostics> {
  const capabilities: CapabilityFacts[] = (env.platform?.capabilities() ?? [])
    .map((c) => ({ capability: c.capability, present: c.present, operatorNames: [...c.operatorNames] }));
  const base = {
    bundle: 'myco.deployment.diagnostics' as const,
    bundleVersion: DEPLOYMENT_BUNDLE_VERSION,
    generatedAt: now,
    capabilities,
    absentCapabilities: capabilities.filter((c) => !c.present).map((c) => c.capability),
    declaredWork: declaredWork(),
    refusalVocabulary: CLASSIFIERS,
    omissions: DEPLOYMENT_OMISSIONS,
  };
  let found: number | null = null;
  try {
    found = await schemaVersion(env.db);
    const counts = await workerLiveness(env.db, now);
    const fleet = await readWorkerFleet(env.db, { kind: 'unrestricted' }, now);
    const queued = await listQueuedAcrossProjects(env.db, MAX_QUEUED_REPORTED);
    const projects = await listProjects(env.db, { kind: 'unrestricted' }, { includeArchived: true });
    return {
      ...base,
      store: 'readable',
      schema: { expected: SERVER_SCHEMA_VERSION, found, matches: found === SERVER_SCHEMA_VERSION },
      workers: { ...counts, recentWithinMs: CONTACT_RECENT_MS, fleet: fleet.map(workerFacts) },
      queuedRuns: queued.map(queuedFacts),
      projects: projects.map(projectFacts),
      ingestBacklog: await (async () => {
        const backlog = await pendingTranscripts(env.db);
        if (backlog.state === 'building') return {state:'building' as const};
        return { pendingTranscripts: backlog.transcripts, pendingImportedTranscripts: backlog.imported.transcripts, pendingBytes: backlog.bytes, pendingImportedBytes: backlog.imported.bytes, ...(backlog.limited ? {limited:true as const} : {}) };
      })(),
      missingSporeVectors: await missingAcross(env, projects, now),
    };
  } catch {
    return {
      ...base,
      store: 'unavailable',
      schema: { expected: SERVER_SCHEMA_VERSION, found, matches: found === SERVER_SCHEMA_VERSION },
      workers: null,
      queuedRuns: null,
      projects: null,
      ingestBacklog: null,
      missingSporeVectors: null,
    };
  }
}

async function missingAcross(env: ServerEnv, projects: ProjectRow[], now: number): Promise<MissingAcross> {
  if (env.vectors === undefined || env.embeddingProviderFor === undefined) return null;
  let configured: EmbeddingProviderAnswer;
  try { configured = await env.embeddingProviderFor(); } catch { return { state: 'unavailable' }; }
  if (configured.provider === null) return configured.absence === 'key_unreadable' ? { state: 'unavailable' } : null;
  const found: Array<{ projectId: string } & MissingSporeVectors> = [];
  for (const { projectId } of projects) {
    const missing = await missingSporeVectors(env.db, projectId, configured.provider.modelKey, now);
    if (missing === null) return null;
    if (missing.rewriting + missing.waiting + missing.abandoned > 0) found.push({ projectId, ...missing });
  }
  return found;
}
