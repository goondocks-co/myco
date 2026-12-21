import { SERVER_RELEASE } from './server-release.js';
import { unreadableSecrets } from './capture-mask.js';
import { isStoredKeyFailure } from '@goondocks/myco-shared/run-diagnostic';
import { readDocumentStatus } from '../db/documents/status.js';
import { readBudgetStatus } from '../db/runs/budget.js';
import { learningStatusLine, readLearningStatus } from './learning-sessions.js';
import type { CapabilityStatus, ServerEnv } from './adapters.js';
import { pendingTranscripts } from '../ingest/parse.js';
import { SERVER_SCHEMA_VERSION } from '../constants.js';
import { latestMeasurements, type MeasurementName, type StoreMeasurement } from './store-maintenance.js';
import { storedBytes } from '../db/identity/capture-credential.js';
import { transcriptRetentionFact } from '../ingest/retention.js';
import { databaseReadStatus, schemaVersion } from '../read/meta.js';
import { statusMetadata } from '../db/documents/failure-head.js';
import { emit, readFailureTelemetry } from '../telemetry.js';
import { documentPublicationStoppedFinding, documentPublishFailureFinding } from './attention-state.js';
import { sessions_listProjects as listProjects } from '../read/catalog/sessions.js';
import type { AdmittedProjects, MachineScope } from '../read/scope.js';
import { readFleetProjection, fleetTaskReason, fleetSelectionContext } from '../db/runs/fleet.js';
import { claimSettings } from './worker-selection.js';
import { readDispatchLimits } from './limits.js';
import { EXTRACTION_TASK } from './task-catalogue.js';
import { CARD_TASK } from '@goondocks/myco-shared/turn-card';
import { CONTACT_RECENT_MS } from './worker-contacts.js';
import { captureRecency } from '../read/capture.js';
import { provisionedHarnessHealth } from './harness-health.js';

/**
 * What this Deployment can do, in the product's vocabulary.
 *
 * The operator name for a capability differs by target, so the capability is
 * what a surface states and the operator name is detail it can show alongside.
 * A
 * Deployment with no platform descriptor reports nothing rather than claiming
 * capability it cannot demonstrate.
 */
function deploymentCapabilities(env: ServerEnv): CapabilityStatus[] {
  return env.platform?.capabilities() ?? [];
}

/** Which target this is, as it names itself; null when it names none. */
const deploymentTarget = (env: ServerEnv): string | null => env.platform?.name ?? null;

/** The schema this server expects beside the one its store holds; `found` is null when the store answered none. */
const schemaCheck = (found: number | null) => ({ expected: SERVER_SCHEMA_VERSION, found, matches: found === SERVER_SCHEMA_VERSION });

/** The member a status read answers, and the Projects it may name to them. */
interface StatusViewer { memberId: string; admin: boolean; admitted: AdmittedProjects; now: number }

/**
 * Binding and schema sanity for the owner.
 *
 * The schema version is read on every member request, so a Worker bound to a wrong or
 * half-migrated database answers 401 or 503 to every member while a dashboard that only
 * reads its own routes looks perfectly healthy. This is the one surface where that
 * divergence is visible, which is why the parent spec assigns it to this plan.
 *
 * What the server spends, learns, queues, stores and holds back is an administrator's: for a member none of it is
 * read, so neither its value nor its failure is told.
 */
export async function readDeploymentStatus(env: ServerEnv, { memberId, admin, admitted, now }: StatusViewer) {
  const capabilities = deploymentCapabilities(env);
  const target = deploymentTarget(env);
  const unavailable: string[] = [];
  const readFailures: Record<string, ReturnType<typeof readFailureTelemetry>> = {};
  const readFact = async <T>(name: string, read: () => Promise<T>): Promise<T | undefined> => {
    try { return await read(); }
    catch (error) {
      unavailable.push(name);
      readFailures[name] = readFailureTelemetry(error, env.platform?.classifyError);
      emit({ kind: 'status_read_failed', read: name, ...readFailures[name] });
      return undefined;
    }
  };
  const forAdmin = async <T>(name: string, read: () => Promise<T>): Promise<T | undefined> => admin ? readFact(name, read) : undefined;
  const machines: MachineScope = admin ? { all: true } : { all: false, memberId };
  const [metadata, transcriptBacklog, projects, workerFacts, capture, harnesses] = await Promise.all([
    readFact('schema', async () => admin ? statusMetadata(env.db) : { version: await schemaVersion(env.db), documentPublishFailure: null }),
    forAdmin('transcriptBacklog', () => pendingTranscripts(env.db)),
    readFact('projects', () => listProjects(env.db, admitted, { includeArchived: true })),
    forAdmin('workers', async () => {
      const projection = await readFleetProjection(env, admitted, now);
      return { available: true, workersBusy: projection.fleet.filter(row => row.busy !== null).length, runsQueued: projection.queue.count, recentWithinMs: CONTACT_RECENT_MS, ...projection };
    }),
    readFact('capture', () => captureRecency(env.db, now, memberId, admitted, machines)),
    readFact('installedAgents', () => provisionedHarnessHealth(env.db, memberId, machines)),
  ]);
  const unreadable = await forAdmin('unreadable_secrets', () => unreadableSecrets(env));
  const publishFailure = metadata === undefined ? undefined
    : await forAdmin('document_publish_failed', async () => documentPublishFailureFinding(metadata.documentPublishFailure, now));
  const publicationStopped = await forAdmin('document_publication_stopped', () => documentPublicationStoppedFinding(env.db));
  const budget=await forAdmin('budget',()=>readBudgetStatus(env.db,now));
  const learning=await forAdmin('learning',async()=>{
    const status=await readLearningStatus(env.db,now);
    let waitingForSignIn = false;
    if (workerFacts !== undefined && (status.dueSessions > 0 || status.turnsAwaitingCards > 0)) {
      const [settings, limits] = await Promise.all([claimSettings(env), readDispatchLimits(env)]);
      const reason = await fleetTaskReason(env, status.turnsAwaitingCards > 0 ? CARD_TASK : EXTRACTION_TASK, workerFacts.fleet,
        now, settings, limits, undefined, fleetSelectionContext(env, true));
      waitingForSignIn = reason === 'not_signed_in' || reason === 'credential_unavailable' || isStoredKeyFailure(reason);
    }
    return {...status,line:learningStatusLine(status,budget??null,waitingForSignIn)};
  });
  const documents=await forAdmin('documents',()=>readDocumentStatus(env.db));
  return {
    database: await databaseReadStatus(env.db, env.platform?.classifyError), readFailures,
    ...(admin ? { budget, learning: learning ?? null, documents: documents ?? null } : {}),
    release: SERVER_RELEASE, schema: schemaCheck(metadata?.version ?? null), target, capabilities,
    ...(admin ? {
      workers: workerFacts ?? { available: false, observedAt: now, workersBusy: null, runsQueued: null, recentWithinMs: CONTACT_RECENT_MS, fleet: null },
      transcriptBacklog: transcriptBacklog ?? null,
    } : {}),
    projects: (projects ?? []).map((p) => ({ projectId: p.projectId, lastActivityAt: p.lastActivityAt, sessionCount: p.sessionCount, archivedAt: p.archivedAt })),
    capture: capture ?? [], harnesses: harnesses ?? [], unavailable,
    ...(publishFailure == null && publicationStopped == null && unreadable == null ? {} : { findings: [publishFailure, publicationStopped, unreadable].filter((held) => held != null) }),
  };
}

/** A byte count this Deployment measured, or why it could not. */
type ByteFact = { state: 'measured'; value: number; unit: 'bytes' } | { state: 'unavailable'; reason: string };

const bytes = (value: number): ByteFact => ({ state: 'measured', value, unit: 'bytes' });

/** The storage measurements every answer names, first and in this order, recorded or not. */
const STORAGE_NAMED: readonly MeasurementName[] = ['blob_bytes', 'size'];

/** A storage measurement, dated by the check that took it; `measuredAt` is null for one never taken. */
type StorageFact = StoreMeasurement & { measuredAt: number | null };

const unmeasured = (name: MeasurementName, reason: string): StorageFact => ({ name, state: 'unavailable', reason, measuredAt: null });

/** Blob bytes and the database size, then every other measurement store maintenance recorded, each as last recorded. */
async function storageFacts(env: ServerEnv): Promise<StorageFact[]> {
  if (env.storeMaintenance === undefined) return STORAGE_NAMED.map((name) => unmeasured(name, 'this target has no store maintenance to measure it'));
  const recorded = await latestMeasurements(env);
  return [
    ...STORAGE_NAMED.map((name) => recorded.find((m) => m.name === name) ?? unmeasured(name, 'not measured yet; store maintenance measures it when a check runs')),
    ...recorded.filter((m) => !STORAGE_NAMED.includes(m.name)),
  ];
}

/**
 * `POST /members/status`: the Deployment's health as a member credential reads it, over a body that is the empty
 * object: the target, the schema check, the transcript retention window and whether the credential administers the
 * server, which a credential bound to one Project never does. An administrator's is also answered the
 * storage measurements store maintenance last recorded and the bytes the presented credential has stored, as
 * information: capture is never refused for volume. No Project is read or created, and nothing names another member,
 * machine or worker.
 */
export async function readCredentialStatus(env: ServerEnv, { tokenId, deploymentId, admin }: { tokenId: string; deploymentId: string; admin: boolean }) {
  const stored = admin ? await storedBytes(env.db, tokenId) : null;
  return {
    deploymentId,
    administrator: admin,
    target: deploymentTarget(env),
    release: SERVER_RELEASE, schema: schemaCheck(await schemaVersion(env.db)),
    ...(admin ? { stored: stored === null ? { state: 'unavailable', reason: 'no saved access key matches this token' } satisfies ByteFact : bytes(stored) } : {}),
    retention: { transcripts: await transcriptRetentionFact(env.db) },
    ...(admin ? { storage: await storageFacts(env) } : {}),
  };
}
