/** The reads the checks share within one answer: each is made once, when the first check asks for it. */
import type { StorageAnswer } from '@goondocks/myco-shared/storage-contract';
import { readServerUpdates } from '../../db/server-updates/requests.js';
import { statusMetadata, type StatusMetadata } from '../../db/documents/failure-head.js';
import { jobFailures, type JobFailureRow } from '../../db/maintenance/job-failures.js';
import type { MachineScope } from '../../read/scope.js';
import { holdReader, type HoldReader } from '../../read/work-holds.js';
import type { ServerEnv } from '../adapters.js';
import { readAgentSignals, type AgentSignals } from '../agents/signals.js';
import { provisionedHarnessSignals, type HarnessSignals } from '../harness-health.js';
import { once } from '../once.js';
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
  /** The machines and the budget, as work that waits is held by them. */
  work: HoldReader;
  /** The hours between automatic backups; null where none are set to run. */
  backupHours(): Promise<number | null>;
  /** What the last automatic backup came to; null where this server makes none. */
  backup(): Promise<RecoveryProducerStatus | null>;
}

/** `machines` is whose the checks about a machine read: everyone's, or one person's own. */
export function signalReads(env: ServerEnv, now: number, machines: MachineScope = { all: true }): SignalReads {
  return {
    env, now,
    harnesses: once(() => provisionedHarnessSignals(env.db, machines, now)),
    metadata: once(() => statusMetadata(env.db)),
    serverUpdates: once(() => readServerUpdates(env.db, now)),
    repositoriesNotPrepared: once(() => repositoriesNotPrepared(env)),
    storage: once(() => readStorage(env, now)),
    jobFailures: once(() => jobFailures(env.db)),
    work: holdReader(env, { now, includeSignIn: true }),
    agents: once(() => readAgentSignals(env, now)),
    backupHours: once(async () => env.recovery === undefined ? null : scheduledIntervalHours(env)),
    backup: once(async () => {
      const { recovery } = env;
      return recovery === undefined ? null : within(() => recovery.status(), PRODUCER_STATUS_MS, Date.now);
    }),
  };
}
