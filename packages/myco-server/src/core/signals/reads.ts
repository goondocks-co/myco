/** The reads the checks share within one answer: each is made once, when the first check asks for it. */
import type { StorageAnswer } from '@goondocks/myco-shared/storage-contract';
import { readServerUpdates } from '../../db/server-updates/requests.js';
import { statusMetadata, type StatusMetadata } from '../../db/documents/failure-head.js';
import { jobFailures, type JobFailureRow } from '../../db/maintenance/job-failures.js';
import type { ServerEnv } from '../adapters.js';
import { readAgentSignals, type AgentSignals } from '../agent-signals.js';
import { provisionedHarnessSignals, type HarnessSignals } from '../harness-health.js';
import { within } from '../recovery-inventory.js';
import type { RecoveryProducerStatus } from '../recovery-producer.js';
import { scheduledIntervalHours } from '../recovery-schedule.js';
import { readStorage } from '../storage-report.js';
import { repositoriesNotPrepared, type RepositoryNotPrepared } from '../repository-failures.js';

/** How long the recovery producer is given to say what its last attempt did. */
const PRODUCER_STATUS_MS = 5_000;

export interface SignalReads {
  env: ServerEnv;
  now: number;
  harnesses(): Promise<HarnessSignals>;
  metadata(): Promise<StatusMetadata>;
  serverUpdates(): ReturnType<typeof readServerUpdates>;
  repositoriesNotPrepared(): Promise<RepositoryNotPrepared[]>;
  storage(): Promise<StorageAnswer>;
  jobFailures(): Promise<JobFailureRow[]>;
  agents(): Promise<AgentSignals>;
  /** The interval automatic backups run at and what the producer's last attempt did; null where none are set to run. */
  backups(): Promise<{ intervalHours: number; status: RecoveryProducerStatus } | null>;
}

function once<T>(read: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => pending ??= read();
}

export function signalReads(env: ServerEnv, now: number): SignalReads {
  return {
    env, now,
    harnesses: once(() => provisionedHarnessSignals(env.db, now)),
    metadata: once(() => statusMetadata(env.db)),
    serverUpdates: once(() => readServerUpdates(env.db, now)),
    repositoriesNotPrepared: once(() => repositoriesNotPrepared(env)),
    storage: once(() => readStorage(env, now)),
    jobFailures: once(() => jobFailures(env.db)),
    agents: once(() => readAgentSignals(env, now)),
    backups: once(async () => {
      const { recovery } = env;
      if (recovery === undefined) return null;
      const intervalHours = await scheduledIntervalHours(env);
      return intervalHours === null ? null : { intervalHours, status: await within(() => recovery.status(), PRODUCER_STATUS_MS, Date.now) };
    }),
  };
}
