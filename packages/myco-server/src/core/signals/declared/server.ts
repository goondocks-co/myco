import { olderThanServing, possiblyStuck, UPDATE_OVERDUE_MS } from '@goondocks/myco-shared/server-update-words';
import type { SignalFacts } from '@goondocks/myco-shared/signals';
import { jobArea } from '@goondocks/myco-shared/vocabulary';
import { SERVER_SCHEMA_VERSION } from '../../../constants.js';
import { jobAreaOf } from '../../jobs.js';
import { SERVER_RELEASE } from '../../server-release.js';
import { operatorTarget } from '../../server-updates.js';
import { STORED_FILES, STORED_FILES_NOTICED } from '../../stored-files.js';
import { REPAIR_CHANCE_MS, type Declared } from '../contract.js';

/** A job's failures in a row, and the time they span, before it is told of: one bad minute clears itself. */
export const JOB_FAILURES_NOTICED = 3;
export const JOB_FAILING_MS = 30 * 60_000;

/** The line a failing job bears on, by what it affects. */
const JOB_LINE = {
  conversations: 'sessions', titles: 'learning', learning: 'learning', releases: 'learning', work: 'runners',
  search: 'database', figures: 'database', cleanup: 'database', deletion: 'database', access: 'database', backups: 'database', checks: 'database',
} as const satisfies Record<SignalFacts['job_failing']['area'], unknown>;

/** The server itself: its version, its own jobs and the files it stores. */
export const SERVER_SIGNALS: Declared<'schema_mismatch' | 'server_update' | 'job_failing' | 'stored_files_failing'> = {
  schema_mismatch: {
    async check({ env, metadata }) {
      const found = (await metadata()).version;
      return found === SERVER_SCHEMA_VERSION ? [] : [{ expected: SERVER_SCHEMA_VERSION, found, target: operatorTarget(env) }];
    },
    affects: null, tone: 'bad',
    step: 'match_versions',
  },
  /**
   * The newest update asked for, when it failed, waits for recovery or was accepted so long ago that it may be stuck. A
   * failure is past once the server runs a newer release than it named; running the very release proves nothing, since
   * an update of the same release can fail too.
   */
  server_update: {
    async check({ env, now, serverUpdates }) {
      const last = (await serverUpdates()).lastRequest;
      if (last === null) return [];
      const outcome = last.result === 'recovery_needed' ? last.result : possiblyStuck(last, now) ? 'stuck'
        : last.result === 'failed' && olderThanServing(last.release, SERVER_RELEASE) !== true ? last.result : null;
      return outcome === null ? [] : [{ release: last.release, outcome, target: operatorTarget(env) }];
    },
    async opensAt({ now, serverUpdates }) {
      const last = (await serverUpdates()).lastRequest;
      const overdue = last?.state === 'accepted' && last.result === null && last.acceptedAt !== null ? last.acceptedAt + UPDATE_OVERDUE_MS + 1 : null;
      return overdue !== null && overdue > now ? overdue : null;
    },
    affects: null, tone: ({ outcome }) => outcome === 'stuck' ? 'warn' : 'bad',
    step: 'finish_update',
  },
  job_failing: {
    async check({ jobFailures }) {
      const failing = (await jobFailures()).filter((row) => row.failures >= JOB_FAILURES_NOTICED && row.latestAt - row.since >= JOB_FAILING_MS);
      return jobArea.values.flatMap((area) => {
        const rows = failing.filter(({ job }) => jobAreaOf(job) === area).sort((a, b) => b.latestAt - a.latestAt || b.failures - a.failures);
        const [latest] = rows;
        return latest === undefined ? [] : [{ area, jobs: rows.map(({ job }) => job), reason: latest.reason,
          failures: Math.max(...rows.map(({ failures }) => failures)), since: Math.min(...rows.map(({ since }) => since)), latestAt: latest.latestAt }];
      });
    },
    affects: 'database', affectsBy: ({ area }) => JOB_LINE[area], tone: 'warn',
    // The clock runs every job again at its next wake, for as long as it fails.
    repair: { tried: ({ failures, since }) => ({ tries: failures, since }), limit: { ms: REPAIR_CHANCE_MS } },
    step: 'report_fault',
  },
  stored_files_failing: {
    check: async ({ env, jobFailures }) => (await jobFailures()).filter((row) => row.job === STORED_FILES && row.failures >= STORED_FILES_NOTICED)
      .map(({ reason, since, latestAt }) => ({ target: env.platform.name, reason, since, latestAt })),
    affects: 'sessions', tone: 'bad',
    step: 'restore_file_storage',
  },
};
