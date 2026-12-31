import { olderThanServing, possiblyStuck } from '@goondocks/myco-shared/server-update-words';
import type { SignalFacts } from '@goondocks/myco-shared/signals';
import { jobArea } from '@goondocks/myco-shared/vocabulary';
import { SERVER_SCHEMA_VERSION } from '../../../constants.js';
import { jobAreaOf } from '../../jobs.js';
import { SERVER_RELEASE } from '../../server-release.js';
import { operatorTarget } from '../../server-updates.js';
import { retriesFailed } from '../../../db/server-updates/requests.js';
import { STORED_FILES, STORED_FILES_NOTICED } from '../../stored-files.js';
import { REPAIR_CHANCE_MS, type Declared } from '../contract.js';
import { updateAgain } from '../repairs.js';

/** A job's failures in a row, and the time they span, before it is told of: one bad minute clears itself. */
export const JOB_FAILURES_NOTICED = 3;
export const JOB_FAILING_MS = 30 * 60_000;

/** The line a failing job bears on, by what it affects. */
const JOB_LINE = {
  conversations: 'sessions', titles: 'learning', learning: 'learning', releases: 'learning', work: 'runners',
  search: 'database', figures: 'database', cleanup: 'database', deletion: 'database', access: 'database', backups: 'database', checks: 'database',
} as const satisfies Record<SignalFacts['job_failing']['area'], unknown>;

/** The server itself: its version, its own jobs and the files it stores. */
export const SERVER_SIGNALS: Declared<'setup_incomplete' | 'schema_mismatch' | 'server_update' | 'job_failing' | 'stored_files_failing'> = {
  setup_incomplete: {
    about: [],
    async check({ env }) {
      // A part that names nothing an operator sets is not theirs to set up; what waits for it is told by its own signal.
      const missing = env.platform.capabilities().filter(({ present, operatorNames }) => !present && operatorNames.length > 0).map(({ capability }) => capability);
      return missing.length === 0 ? [] : [{ missing }];
    },
    affects: 'database', tone: 'warn',
    step: 'finish_setup',
  },
  schema_mismatch: {
    about: [],
    async check({ env, metadata }) {
      const found = (await metadata()).version;
      return found === SERVER_SCHEMA_VERSION ? [] : [{ expected: SERVER_SCHEMA_VERSION, found, target: operatorTarget(env) }];
    },
    affects: 'database', tone: 'bad', stops: true,
    step: 'match_versions',
  },
  /**
   * The newest update asked for, when it failed, waits for recovery or was accepted so long ago that it may be stuck. A
   * failure is past once the server runs a newer release than it named; running the very release proves nothing, since
   * an update of the same release can fail too. While the update that failed is tried again, it is under repair.
   */
  server_update: {
    about: ['release'], keeps: ['outcome', 'requestId'],
    async check({ env, now, serverUpdates }) {
      const { lastRequest: last, operator } = await serverUpdates();
      if (last === null) return [];
      const outcome = last.result === 'recovery_needed' ? last.result : possiblyStuck(last, now) ? 'stuck'
        : last.result === 'failed' && olderThanServing(last.release, SERVER_RELEASE) !== true ? last.result
        : last.result === null && last.state !== 'cancelled' && await retriesFailed(env.db, last.id) ? 'retrying' : null;
      return outcome === null ? [] : [{ requestId: last.id, release: last.release, outcome, target: operatorTarget(env), byMachine: operator !== null && env.canUpdateServer?.() !== false }];
    },
    affects: null, tone: ({ outcome }) => outcome === 'stuck' || outcome === 'retrying' ? 'warn' : 'bad',
    repair: { goesOn: ({ outcome }) => outcome === 'retrying' },
    step: 'finish_update',
    // One part way needs the machine's own recovery, and one that may be stuck still holds the only place.
    approve: { offered: ({ outcome, byMachine }) => outcome === 'failed' && byMachine, repair: updateAgain },
    leave: { worse: ({ outcome, requestId }, was) => outcome !== was.outcome || requestId !== was.requestId },
  },
  job_failing: {
    about: ['area'],
    async check({ jobFailures }) {
      const failing = (await jobFailures()).filter((row) => row.failures >= JOB_FAILURES_NOTICED && row.latestAt - row.since >= JOB_FAILING_MS);
      return jobArea.values.flatMap((area) => {
        const jobs = failing.filter(({ job }) => jobAreaOf(job) === area).sort((a, b) => a.since - b.since);
        return jobs.length === 0 ? [] : [{ area, jobs }];
      });
    },
    affects: 'database', affectsBy: ({ area }) => JOB_LINE[area], tone: 'warn',
    // The clock runs every job again at its next wake, for as long as it fails.
    repair: { since: ({ jobs }) => jobs[0]!.since, lastsMs: REPAIR_CHANCE_MS },
    step: 'report_fault',
  },
  stored_files_failing: {
    about: [],
    check: async ({ env, jobFailures }) => (await jobFailures()).filter((row) => row.job === STORED_FILES && row.failures >= STORED_FILES_NOTICED)
      .map(({ reason, since, latestAt }) => ({ target: env.platform.name, reason, since, latestAt })),
    affects: 'sessions', tone: 'bad', stops: true,
    step: 'restore_file_storage',
  },
};
