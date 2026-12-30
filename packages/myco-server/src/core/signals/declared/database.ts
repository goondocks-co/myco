import type { SignalFacts } from '@goondocks/myco-shared/signals';
import { OUTCOME_LOOKBACK_MS } from '../../../constants.js';
import { stuckRunBodies } from '../../../db/runs/body-failures.js';
import { searchBacklog } from '../../../db/search/blob-index.js';
import { readUpkeep } from '../../../read/work.js';
import { storageNotice } from '../../storage-report.js';
import { lastEnded, maintenanceStatus, type MaintenanceCheckStatus } from '../../store-maintenance.js';
import { REPAIR_CHANCE_MS, type Declared } from '../contract.js';

/** How long text may wait for the search index, or its updates keep failing, before the index counts as behind. */
export const SEARCH_BEHIND_MS = 30 * 60_000;

/** How often in a row a check that runs by itself may stop before its end until a person is asked. */
const CHECK_TRIES = 3;

/**
 * The last finished run of a store check, when it found a problem or did not finish. One that stopped after it found
 * something found a problem. A new run of it settles nothing until it ends.
 */
function unsettled(status: MaintenanceCheckStatus): SignalFacts['store_check'][] {
  const { check, support, cadence, running } = status, last = lastEnded(status);
  if (last == null || (last.state !== 'findings' && last.state !== 'failed')) return [];
  const { trigger, startedAt, finishedAt, errorClass, findingCodes, progress } = last;
  const findingCode = findingCodes?.[0] ?? null;
  return [{ check, state: findingCode === null ? last.state : 'findings', trigger, startedAt, finishedAt, errorClass, findingCode, ...(progress === undefined ? {} : { progress }),
    unfinished: last.unfinished ?? 1, rerunning: running, scheduled: support.supported && cadence.state === 'on' }];
}

/** The database: its backups, its checks, its room and what waits to be written to it. */
export const DATABASE_SIGNALS: Declared<'backup_overdue' | 'backup_failed' | 'store_check' | 'storage_filling' | 'search_index_behind' | 'run_body_stuck'> = {
  /** None has completed within twice the interval. A failed attempt says so with its own signal. */
  backup_overdue: {
    async check({ now, backups }) {
      const held = await backups();
      if (held === null || held.status.stage === 'failed') return [];
      const lastBackupAt = held.status.stage === 'complete' ? held.status.startedAt : null;
      return lastBackupAt === null || now - lastBackupAt > 2 * held.intervalHours * 60 * 60_000 ? [{ lastBackupAt, intervalHours: held.intervalHours }] : [];
    },
    affects: 'database', tone: 'warn',
    step: 'open_backups',
  },
  /** The last automatic backup's terminal stage, never a refusal it is still retrying. */
  backup_failed: {
    async check({ backups }) {
      const held = await backups();
      if (held === null || held.status.stage !== 'failed') return [];
      const { attempt, form, startedAt, error } = held.status;
      return [{ attempt, form, startedAt: startedAt ?? null, failure: error ?? null }];
    },
    affects: 'database', tone: 'bad',
    step: 'open_backups',
  },
  store_check: {
    check: async ({ env, now }) => (await maintenanceStatus(env, now)).flatMap(unsettled),
    // A run the server stopped with is known by its claim running out.
    async opensAt({ env, now }) {
      const ends = (await maintenanceStatus(env, now)).flatMap(({ running, latest }) => running && latest?.claimExpiresAt != null ? [latest.claimExpiresAt + 1] : []);
      return ends.length === 0 ? null : Math.min(...ends);
    },
    affects: 'database', tone: ({ state }) => state === 'findings' ? 'bad' : 'warn',
    // A check that did not finish runs again at its next interval; what one found stands until a person has looked.
    repair: {
      tried: ({ state, scheduled, rerunning, unfinished, startedAt }) => state === 'failed' && (scheduled || rerunning) ? { tries: unfinished, since: startedAt } : null,
      limit: { tries: CHECK_TRIES },
    },
    step: 'run_store_check',
  },
  storage_filling: {
    async check({ now, storage }) {
      const notice = storageNotice(await storage(), now);
      return notice === null ? [] : [notice];
    },
    affects: 'database', tone: ({ reachesAt }) => reachesAt === null ? 'bad' : 'warn',
    step: 'make_room',
  },
  search_index_behind: {
    async check({ env, now }) {
      const backlog = await searchBacklog(env.db);
      const upkeep = await readUpkeep(env.db, { kind: 'unrestricted' }, now - OUTCOME_LOOKBACK_MS, now);
      const waiting = backlog.pending > 0 && backlog.oldestStoredAt !== null && now - backlog.oldestStoredAt > SEARCH_BEHIND_MS;
      const failing = upkeep.unrecovered !== null && now - upkeep.unrecovered.since > SEARCH_BEHIND_MS;
      return waiting || failing ? [{ pendingBlobs: backlog.pending, pendingSince: backlog.oldestStoredAt,
        failedUpdates: upkeep.unrecovered?.runs ?? 0, failingSince: upkeep.unrecovered?.since ?? null, lastSuccessAt: upkeep.lastSuccessAt }] : [];
    },
    affects: 'database', tone: 'warn',
    repair: {
      tried: ({ failedUpdates, pendingSince, failingSince }) => ({ tries: failedUpdates, since: Math.min(pendingSince ?? Infinity, failingSince ?? Infinity) }),
      limit: { ms: REPAIR_CHANCE_MS },
    },
    // Only failed updates ask the search model; text that waits without one never reached it.
    step: ({ failedUpdates }) => failedUpdates > 0 ? 'look_at_search' : 'report_fault',
  },
  run_body_stuck: {
    async check({ env, now }) {
      const page = await stuckRunBodies(env.db, now);
      return page.bodies.length === 0 ? [] : [page];
    },
    affects: 'database', tone: 'warn',
    // The text is safe on its row. Each move is tried again, ever more seldom, until it works or the run retires.
    repair: { tried: ({ bodies }) => ({ tries: bodies[0]!.failures, since: bodies[0]!.since }), limit: 'never' },
  },
};
