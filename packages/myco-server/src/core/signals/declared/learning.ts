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

type Failing = Awaited<ReturnType<typeof failingOutcomes>>[number];

/**
 * What to tell of each task that fails in a Project, over every subject that fails there: the ones Myco no longer takes
 * again by itself where there are any, or else all of them.
 */
export function failingTasks(failures: readonly Failing[], retried: ReadonlySet<string>): Array<Failing & { retrying: boolean }> {
  const retrying = (failure: Failing) => retried.has(`${failure.projectId}/${failure.latestRunId}`);
  const tasks = new Map<string, Failing[]>();
  for (const failure of failures) tasks.set(`${failure.projectId}/${failure.task}`, [...tasks.get(`${failure.projectId}/${failure.task}`) ?? [], failure]);
  return [...tasks.values()].map((subjects) => {
    const stopped = subjects.filter((failure) => !retrying(failure));
    const told = stopped.length > 0 ? stopped : subjects;
    const latest = told.reduce((a, b) => b.latestAt > a.latestAt ? b : a);
    return { ...latest, retrying: stopped.length === 0, failures: told.reduce((sum, { failures: n }) => sum + n, 0), since: Math.min(...told.map(({ since }) => since)) };
  });
}

/** What Myco's own runs came to. */
export const LEARNING_SIGNALS: Declared<'outcome_failed' | 'runs_without_audit'> = {
  /**
   * A task's runs failed, nothing has settled that since, and the Project still has that work turned on.
   * A code map whose repository could not be prepared is told of by the repository.
   */
  outcome_failed: {
    async check({ env, now, repositoriesNotPrepared }) {
      const unprepared = new Set((await repositoriesNotPrepared()).map(row => row.projectId));
      const failing = (await failingOutcomes(env.db, WORK_TASKS)).filter(f => !unprepared.has(f.projectId) || f.task !== MAP_TASK);
      const failures = failingTasks(failing, await failuresRetrying(env, failing.map(f => ({ projectId: f.projectId, task: f.task, runId: f.latestRunId })), now));
      const keys = failures.map(f => ({ projectId: f.projectId, runId: f.latestRunId }));
      const interrupted = await interruptedEndings(env.db, keys);
      const reasons = await failureReasons(env.db, keys, true);
      return failures.map(f => {
        const ending = interrupted.find(end => end.runId === f.latestRunId && end.projectId === f.projectId);
        return {
          ...(ending === undefined ? {} : { interruptionMachine: ending.machine, interruptionCode: ending.code }),
          projectId: f.projectId, outcome: f.kind, task: f.task, failures: f.failures, since: f.since, latestAt: f.latestAt, runId: f.latestRunId,
          reason: reasons.get(`${f.projectId}\0${f.latestRunId}`) ?? 'Myco didn’t record why.',
          retrying: f.retrying, startable: startableByHand(f.task),
        };
      });
    },
    affects: 'learning', tone: 'bad',
    repair: { goesOn: ({ retrying }) => retrying },
    step: ({ startable }) => startable ? 'try_again' : 'look_at_run',
  },
  /** Runs that ended without the agent's account of its steps, with how many ended in all, so the rate is read where it is said. */
  runs_without_audit: {
    check: async ({ env, now }) => (await auditFailures(env.db, AUDITED_TASKS, now - OUTCOME_LOOKBACK_MS))
      .map(({ projectId, runs, closed, since, latestAt, latestRunId }) => ({ projectId, runs, closed, since, latestAt, runId: latestRunId })),
    affects: 'learning', tone: 'info',
  },
};
