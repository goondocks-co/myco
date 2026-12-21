import { serverUpdates } from './server-updates.js';
import type { CleanupOmissionCursor } from '../db/storage/cleanup.js';
import { rereadJob } from '../db/documents/reread.js';
import { upsertAgent, type AgentIdentity } from '../db/runs/state.js';
import { emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import { deploymentDiagnostics } from './diagnostics.js';
import { writerFor } from './settings-writer.js';
import { setStorageCleanupPaused, storageCleanupRetainedInline, storageCleanupStatus } from './storage-cleanup.js';
import { readStorage } from './storage-report.js';
import { maintenanceStatus, runMaintenance, type MaintenanceCheck, type MaintenanceRecords } from './store-maintenance.js';
import { TITLING_TASK } from './task-catalogue.js';
import { runTick } from './tick.js';
import { titlingBackfillProgress } from './titling.js';

/** A signed-in administrator acting on the whole server. Only the adapter that verifies one may make it. */
export interface ServerAdministrator {
  env: ServerEnv;
  memberId: string;
  now: number;
}

/** The same, holding what a check they start writes with once its claim has landed. */
export interface MaintenanceAdministrator extends ServerAdministrator { maintenance: MaintenanceRecords }

/** What an administrator asks of the server itself. Each hands off to the one owner the clock's jobs and other pages use. */
export const serverAdministration = {
  ...serverUpdates,
  /** The same tick a target's own timer delivers, asked for by a person. */
  async wake({ env, memberId, now }: ServerAdministrator) {
    const report = await runTick(env, now);
    emit({ kind: 'wake_requested', actor: memberId, state: report.state });
    try { await env.wake?.(); } catch { /* the clock's floor still wakes the Deployment */ }
    return report;
  },

  /** Sweep progress, and a page of the candidates the net-gain rule retained. */
  async storageCleanup({ env }: ServerAdministrator, after: CleanupOmissionCursor | undefined) {
    return { state: await storageCleanupStatus(env.db), after: after ?? null, retained: await storageCleanupRetainedInline(env.db, after) };
  },

  async setStorageCleanup({ env, memberId, now }: ServerAdministrator, paused: boolean) {
    const state = await setStorageCleanupPaused(env.db, paused, now);
    emit({ kind: 'storage_cleanup_control', actor: memberId, paused });
    return state;
  },

  storage: ({ env, now }: ServerAdministrator) => readStorage(env, now),
  maintenance: ({ env, now }: ServerAdministrator) => maintenanceStatus(env, now),
  runMaintenance: ({ env, now, maintenance }: MaintenanceAdministrator, check: MaintenanceCheck) => runMaintenance(env, check, 'owner', now, { records: maintenance }),
  titlingBackfill: ({ env, now }: ServerAdministrator) => titlingBackfillProgress(env, now),

  /** Sets the backfill's switch in the owner's task overrides, and answers its progress as it then stands. */
  async setTitlingBackfill({ env, memberId, now }: ServerAdministrator, { enabled, revision }: { enabled: boolean; revision: number }) {
    const result = await writerFor(env).setTaskSwitch(TITLING_TASK, enabled, memberId, now, revision);
    return result.applied ? { applied: true as const, progress: await titlingBackfillProgress(env, now) } : result;
  },

  rereadJob: ({ env }: ServerAdministrator, id: string) => rereadJob(env.db, id),
  diagnostics: async ({ env, now }: ServerAdministrator) => ({ document: await deploymentDiagnostics(env, now), now }),

  async registerAgent({ env, now }: ServerAdministrator, agent: AgentIdentity) {
    await upsertAgent(env.db, agent, now);
    return agent.id;
  },
};
