import type { SignalFacts } from '@goondocks/myco-shared/signals';
import { OUTCOME_LOOKBACK_MS } from '../../../constants.js';
import { stuckRunBodies } from '../../../db/runs/body-failures.js';
import { searchBacklog } from '../../../db/search/blob-index.js';
import { readUpkeep } from '../../../read/work.js';
import { storageNotice } from '../../storage-report.js';
import { maintenanceStatus, type MaintenanceCheckStatus } from '../../store-maintenance.js';
import { REPAIR_CHANCE_MS, type Declared } from '../contract.js';
import { runCheck } from '../repairs.js';

/** How long text may wait for the search index, or its updates keep failing, before the index counts as behind. */
export const SEARCH_BEHIND_MS = 30 * 60_000;

/** How often in a row a check that runs by itself may stop before its end until a person is asked. */
const CHECK_TRIES = 3;

/** What stands of a store check, when that is a problem or a run that did not finish. One that stopped after it found something found a problem. */
function unsettled({ check, support, cadence, running, standing: last }: MaintenanceCheckStatus): SignalFacts['store_check'][] {
  if (last === null || (last.state !== 'findings' && last.state !== 'failed')) return [];
  const { trigger, startedAt, finishedAt, errorClass, findingCodes, progress } = last;
  const findingCode = findingCodes?.[0] ?? null;
  return [{ check, state: findingCode === null ? last.state : 'findings', trigger, startedAt, finishedAt, errorClass, findingCode, ...(progress === undefined ? {} : { progress }),
    unfinished: last.unfinished ?? 1, rerunning: running, scheduled: support.supported && cadence.state === 'on' }];
}

/** The database: its backups, its checks, its room and what waits to be written to it. */
export const DATABASE_SIGNALS: Declared<'backup_overdue' | 'backup_failed' | 'store_check' | 'storage_filling' | 'search_index_behind' | 'run_body_stuck'> = {
  /** None has completed within twice the interval. A failed attempt says so with its own signal. */
  backup_overdue: {
    about: [],
    async check({ now, backupHours, backup }) {
      const intervalHours = await backupHours();
      if (intervalHours === null) return [];
      const last = await backup();
      if (last === null || last.stage === 'failed') return [];
      const lastBackupAt = last.stage === 'complete' ? last.startedAt : null;
      return lastBackupAt === null || now - lastBackupAt > 2 * intervalHours * 60 * 60_000 ? [{ lastBackupAt, intervalHours }] : [];
    },
    affects: 'database', tone: 'warn',
    step: 'open_backups',
  },
  /** The last automatic backup's terminal stage, never a refusal it is still retrying. It counts too where whether backups are on can't be read. */
  backup_failed: {
    about: [],
    async check({ backupHours, backup }) {
      if (await backupHours().catch(() => undefined) === null) return [];
      const last = await backup();
      if (last === null || last.stage !== 'failed') return [];
      const { attempt, form, startedAt, error } = last;
      return [{ attempt, form, startedAt: startedAt ?? null, failure: error ?? null }];
    },
    affects: 'database', tone: 'bad',
    step: 'open_backups',
  },
  store_check: {
    about: ['check'], keeps: ['startedAt', 'findingCode'],
    check: async ({ env, now }) => (await maintenanceStatus(env, now)).flatMap(unsettled),
    affects: 'database', tone: ({ state }) => state === 'findings' ? 'bad' : 'warn',
    // A check that did not finish runs again at its next interval; what one found stands until a person has looked.
    repair: { tries: ({ state, scheduled, rerunning, unfinished }) => state === 'failed' && (scheduled || rerunning) ? unfinished : null, upTo: CHECK_TRIES },
    step: 'run_store_check',
    approve: { offered: ({ rerunning }) => !rerunning, repair: runCheck },
  },
  storage_filling: {
    about: [],
    async check({ now, storage }) {
      const notice = storageNotice(await storage(), now);
      return notice === null ? [] : [notice];
    },
    affects: 'database', tone: ({ reachesAt }) => reachesAt === null ? 'bad' : 'warn', stops: ({ reachesAt }) => reachesAt === null,
    step: 'make_room',
  },
  /** Text that waits to be indexed, and updates of search by meaning that fail: each has its own cause, so each is its own signal. */
  search_index_behind: {
    about: ['cause'],
    async check({ env, now }) {
      const backlog = await searchBacklog(env.db);
      const upkeep = await readUpkeep(env.db, { kind: 'unrestricted' }, now - OUTCOME_LOOKBACK_MS, now);
      const waiting = backlog.pending > 0 && backlog.oldestStoredAt !== null && now - backlog.oldestStoredAt > SEARCH_BEHIND_MS;
      const failing = upkeep.unrecovered !== null && now - upkeep.unrecovered.since > SEARCH_BEHIND_MS;
      return [
        ...(waiting ? [{ cause: 'text_waiting' as const, count: backlog.pending, since: backlog.oldestStoredAt! }] : []),
        ...(failing ? [{ cause: 'updates_failing' as const, count: upkeep.unrecovered!.runs, since: upkeep.unrecovered!.since }] : []),
      ];
    },
    affects: 'database', tone: 'warn',
    repair: { since: ({ since }) => since, lastsMs: REPAIR_CHANCE_MS },
    // Only updates ask the search model; text that waits never reached it.
    step: ({ cause }) => cause === 'updates_failing' ? 'look_at_search' : 'report_fault',
  },
  run_body_stuck: {
    about: [],
    async check({ env, now }) {
      const page = await stuckRunBodies(env.db, now);
      return page.bodies.length === 0 ? [] : [page];
    },
    affects: 'database', tone: 'warn',
    // The text is safe on its row. Each move is tried again, ever more seldom, until it works or the run retires.
    repair: { goesOn: () => true },
  },
};
