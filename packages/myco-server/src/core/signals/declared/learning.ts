import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import { OUTCOME_LOOKBACK_MS } from '../../../constants.js';
import { interruptedEndings } from '../../../db/runs/interruptions.js';
import { failureReasons } from '../../../db/runs/outcomes.js';
import { WORK_TASKS } from '../../../db/runs/run-output.js';
import { startableByHand } from '../../../read/task-descriptions.js';
import { auditFailures, failingOutcomes } from '../../../read/work.js';
import { failuresRetrying } from '../../outcome-retry.js';
import { RUN_CLOSE_RULES } from '../../run-postconditions.js';
import type { Declared } from '../contract.js';

/** The tasks whose runs owe an audit. */
const AUDITED_TASKS: readonly string[] = Object.entries(RUN_CLOSE_RULES).filter(([, rule]) => rule.audited === true).map(([task]) => task);

/** What Myco's own runs came to. */
export const LEARNING_SIGNALS: Declared<'outcome_failed' | 'runs_without_audit'> = {
  /**
   * A task's runs failed, no later run of it completed in that Project, and the Project still has that work turned on.
   * A code map whose repository could not be prepared is told of by the repository.
   */
  outcome_failed: {
    async check({ env, now, repositoriesNotPrepared }) {
      const unprepared = new Set((await repositoriesNotPrepared()).map(row => row.projectId));
      const failures = (await failingOutcomes(env.db, WORK_TASKS, now - OUTCOME_LOOKBACK_MS))
        .filter(f => !unprepared.has(f.projectId) || f.task !== MAP_TASK);
      const keys = failures.map(f => ({ projectId: f.projectId, runId: f.latestRunId }));
      const interrupted = await interruptedEndings(env.db, keys);
      const reasons = await failureReasons(env.db, keys, true);
      const retried = await failuresRetrying(env, failures.map(f => ({ projectId: f.projectId, task: f.task, runId: f.latestRunId })), now);
      return failures.map(f => {
        const ending = interrupted.find(end => end.runId === f.latestRunId && end.projectId === f.projectId);
        return {
          ...(ending === undefined ? {} : { interruptionMachine: ending.machine, interruptionCode: ending.code }),
          projectId: f.projectId, outcome: f.kind, task: f.task, failures: f.failures, since: f.since, latestAt: f.latestAt, runId: f.latestRunId,
          reason: reasons.get(`${f.projectId}\0${f.latestRunId}`) ?? 'Myco didn’t record why.',
          retrying: retried.has(`${f.projectId}/${f.latestRunId}`), startable: startableByHand(f.task),
        };
      });
    },
    affects: 'learning', tone: 'bad',
    repair: { tried: ({ retrying, failures, since }) => retrying ? { tries: failures, since } : null, limit: 'owner' },
    step: ({ startable }) => startable ? 'try_again' : 'look_at_run',
  },
  /** Runs that ended without the agent's account of its steps, with how many ended in all, so the rate is read where it is said. */
  runs_without_audit: {
    check: async ({ env, now }) => (await auditFailures(env.db, AUDITED_TASKS, now - OUTCOME_LOOKBACK_MS))
      .map(({ projectId, runs, closed, since, latestAt, latestRunId }) => ({ projectId, runs, closed, since, latestAt, runId: latestRunId })),
    affects: 'learning', tone: 'info',
  },
};
