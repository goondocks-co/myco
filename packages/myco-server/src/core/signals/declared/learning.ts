import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import { OUTCOME_LOOKBACK_MS } from '../../../constants.js';
import { interruptedEndings } from '../../../db/runs/interruptions.js';
import { failureReasons } from '../../../db/runs/outcomes.js';
import { failingWork } from '../../../read/failing-work.js';
import { startableByHand } from '../../../read/task-descriptions.js';
import { auditFailures } from '../../../read/work.js';
import { capabilityOf } from '../../worker-selection.js';
import { RUN_CLOSE_RULES } from '../../run-postconditions.js';
import { failsMore, type Declared } from '../contract.js';
import { startTask } from '../repairs.js';

/** The tasks whose runs owe an audit. */
const AUDITED_TASKS: readonly string[] = Object.entries(RUN_CLOSE_RULES).filter(([, rule]) => rule.audited === true).map(([task]) => task);

/** What Myco's own runs came to. */
export const LEARNING_SIGNALS: Declared<'outcome_failed' | 'runs_without_audit'> = {
  /**
   * A task's runs failed, nothing has settled that since, and the Project still has that work turned on.
   * A code map whose repository could not be prepared is told of by the repository.
   */
  outcome_failed: {
    about: ['projectId', 'task'], keeps: ['failures', 'since', 'subjects'],
    async check({ env, now, repositoriesNotPrepared }) {
      const unprepared = new Set((await repositoriesNotPrepared()).map(row => row.projectId));
      const failures = (await failingWork(env, now)).filter(f => !unprepared.has(f.projectId) || f.task !== MAP_TASK);
      const keys = failures.map(f => ({ projectId: f.projectId, runId: f.latestRunId }));
      const interrupted = await interruptedEndings(env.db, keys);
      const reasons = await failureReasons(env.db, keys, true);
      return failures.map(f => {
        const ending = interrupted.find(end => end.runId === f.latestRunId && end.projectId === f.projectId);
        return {
          ...(ending === undefined ? {} : { interruptionMachine: ending.machine, interruptionCode: ending.code }),
          projectId: f.projectId, outcome: f.kind, task: f.task, failures: f.failures, subjects: f.subjects, since: f.since, latestAt: f.latestAt, runId: f.latestRunId,
          reason: reasons.get(`${f.projectId}\0${f.latestRunId}`) ?? 'Myco didn’t record why.',
          retrying: f.retrying, startable: startableByHand(f.task),
        };
      });
    },
    affects: 'learning', tone: 'bad',
    repair: { goesOn: ({ retrying }) => retrying },
    step: ({ startable }) => startable ? 'try_again' : 'look_at_run',
    approve: { offered: ({ startable }) => startable, repair: startTask },
    // As many as were left, failing since another instant, are not the same ones.
    leave: { worse: ({ subjects, since, failures }, was, leftAt) => subjects > was.subjects! || since > leftAt || (subjects === was.subjects && since !== was.since) || failsMore(failures, was.failures!) },
    turnsOff: ({ task }) => capabilityOf(task),
  },
  /** Runs that ended without the agent's account of its steps, with how many ended in all, so the rate is read where it is said. */
  runs_without_audit: {
    about: ['projectId'],
    check: async ({ env, now }) => (await auditFailures(env.db, AUDITED_TASKS, now - OUTCOME_LOOKBACK_MS))
      .map(({ projectId, runs, closed, since, latestAt, latestRunId }) => ({ projectId, runs, closed, since, latestAt, runId: latestRunId })),
    affects: 'learning', tone: 'info',
  },
};
