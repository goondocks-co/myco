/**
 * An update takes the server from the jobs running on it, or a machine from the job it runs. A server's stops them in the
 * write that takes the update's hold, so no job starts or renews in between; a machine gives its own back once it has
 * ended it. Neither waits for the next lapse sweep to be counted as interrupted.
 *
 * A job that came from the queue returns to it. One a stage pulled has no place in the queue: its run ends as stopped,
 * and what its claim reserved is given back, so the stage takes the same work again at once. Either way the attempt no
 * longer holds the run and its credential is over, so whatever it still reports changes nothing.
 */
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { HARNESS_MEMBER_ID } from '../../constants.js';
import type { RelationalStore } from '../../core/adapters.js';
import { commit, write } from '../index.js';
import { heldRunSql } from '../run-statuses.js';
import { LEARNING_RETRY_KEY, STOPPED_FOR_UPDATE_KEYS } from '../run-context.js';
import { STOPPED_FOR_UPDATE, type StoppingUpdate } from './interruptions.js';
import { ATTEMPT_CONTEXT_PATHS } from './login-retry.js';
import { RUN_CONTEXT_OBJECT_SQL } from './queue.js';
import { interruptedFactsSql } from './run-hours.js';

/** The schema that records everything a stop gives back. An update leaving an earlier one waits for its jobs instead. */
export const JOB_STOP_SCHEMA = 841;

const context = "CASE WHEN json_valid(r.run_context) THEN r.run_context ELSE '{}' END";
const reserved = (field: string) => `json_extract(${context},'$.${LEARNING_RETRY_KEY}.${field}')`;
/** The update as a stopped run's own record names it. */
const STOPPED_BY = { server: 'a server update', machine: 'an update of the machine it ran on' } as const satisfies Record<StoppingUpdate, string>;
const session = `json_extract(${context},'$.session_id')`;

/**
 * The statements of a stop, in order. `held` names the runs to stop, as `r`, and `now` the stop's instant: SQL that every
 * send of one stop reads alike. `when` is what must hold for the whole stop, and is asked of the released runs too.
 * `update` is what was updated, which the stopped runs record.
 *
 * Any of them may be the last a store kept, and the whole stop is then sent again. So each changes nothing a second time,
 * and what would hurt a run its machine still holds comes after the one statement that releases them all. Those that
 * follow it act on the runs this stop released, by the instant it left on them.
 */
export function stopRunsSql({ now, held: runs, when = '1', update = 'server' }: { now: string; held: string; when?: string; update?: StoppingUpdate }): readonly string[] {
  const key = STOPPED_FOR_UPDATE_KEYS[update], code = STOPPED_FOR_UPDATE[update];
  const held = `${runs} AND ${when}`;
  const reservation = (table: string, task: string) => `${held} AND r.task='${task}' AND ${reserved('attemptId')}=r.dispatched_by
      AND ${table}.project_id=r.project_id AND ${table}.session_id=${session}`;
  const requeued = (queued: string, ended: string) => `CASE WHEN r.queued_at IS NOT NULL THEN ${queued} ELSE ${ended} END`;
  const returned = `r.status='${runStatus.key.queued}' AND r.queue_entered_at=${now} AND json_extract(${context},'$.${key}')=${now}`;
  // An ended run is found by its credential, which the last statement ends. The `+` keeps the search off the many skipped runs.
  const ended = `r.dispatched_by IN (SELECT id FROM member_credentials WHERE member_id='${HARNESS_MEMBER_ID}' AND revoked_at IS NULL)
      AND +r.status='${runStatus.key.skipped}' AND r.completed_at=${now} AND r.error_code='${code}'`;
  const released = `((${returned}) OR (${ended})) AND ${when}`;
  return [
    `UPDATE learning_sessions SET card_failures=${reserved('cardFailures')},card_retry_at=${reserved('cardRetryAt')} FROM agent_runs r
      WHERE ${reservation('learning_sessions', 'turn-cards')} AND learning_sessions.card_failures=${reserved('cardFailures')}+1`,
    `UPDATE turn_cards SET due_at=json_extract(t.value,'$.dueAt') FROM agent_runs r, json_each(${context},'$.${LEARNING_RETRY_KEY}.turns') t
      WHERE ${reservation('turn_cards', 'turn-cards')} AND turn_cards.state='pending'
        AND turn_cards.turn_key=json_extract(t.value,'$.turnKey') AND turn_cards.changes=json_extract(t.value,'$.changes')`,
    `UPDATE learning_sessions SET failures=${reserved('failures')},eligible_at=${reserved('eligibleAt')} FROM agent_runs r
      WHERE ${reservation('learning_sessions', 'extract-curate')} AND learning_sessions.revision=${reserved('revision')}
        AND learning_sessions.failures=${reserved('failures')}+1 AND learning_sessions.eligible_at IS NOT NULL`,
    `UPDATE agent_runs AS r SET status=${requeued(`'${runStatus.key.queued}'`, `'${runStatus.key.skipped}'`)},
        completed_at=${requeued('r.completed_at', now)},error_code=${requeued('r.error_code', `'${code}'`)},
        error=${requeued('r.error', `'The work was stopped for ${STOPPED_BY[update]}. Myco will start it again.'`)},
        run_context=${requeued(`json_set(json_remove(${RUN_CONTEXT_OBJECT_SQL},${ATTEMPT_CONTEXT_PATHS}),'$.${key}',${now})`, 'r.run_context')},
        dispatched_by=${requeued('NULL', 'r.dispatched_by')},started_at=${requeued('NULL', 'r.started_at')},
        held_by=${requeued("'worker'", 'NULL')},queue_entered_at=${requeued(now, 'r.queue_entered_at')},
        leased_by=${requeued('NULL', 'r.leased_by')},leased_runner_id=${requeued('NULL', 'r.leased_runner_id')},
        leased_runner_credential_id=${requeued('NULL', 'r.leased_runner_credential_id')},lease_expires_at=NULL
      WHERE ${held} RETURNING id`,
    `UPDATE spore_curation_work SET due_at=${now},failures=spore_curation_work.failures-1,
        first_started_at=CASE WHEN spore_curation_work.failures=1 THEN NULL ELSE spore_curation_work.first_started_at END FROM agent_runs r
      WHERE ${released} AND +r.task='curate-spores' AND spore_curation_work.project_id=r.project_id AND spore_curation_work.run_id=r.id
        AND spore_curation_work.decision IS NULL AND spore_curation_work.failures>0 AND spore_curation_work.due_at<>${now}`,
    `DELETE FROM spore_curation_answers WHERE answer IS NULL AND (project_id,run_id) IN (SELECT r.project_id,r.id FROM agent_runs r WHERE ${returned} AND ${when})`,
    interruptedFactsSql(`SELECT r.* FROM agent_runs r WHERE ${ended} AND ${when}`),
    `UPDATE member_credentials SET revoked_at=${now},revoked_by='${HARNESS_MEMBER_ID}' WHERE member_id='${HARNESS_MEMBER_ID}' AND revoked_at IS NULL
      AND id IN (SELECT a.attempt_id FROM agent_runs r CROSS JOIN agent_run_attempts a ON a.project_id=r.project_id AND a.run_id=r.id WHERE ${released})`,
  ];
}

/** How long a volume's service may have been stopped for its update. */
const SERVICE_STOPPED_MS = 10 * 60_000;
const stops = stopRunsSql({ now: '?1', held: `${heldRunSql(`(?1-${SERVICE_STOPPED_MS})`)} AND r.lease_expires_at<=?1` })
  .map((sql, at) => write<[now: number], { id: string }>({ name: `runs.stoppedByUpdate${at}`, sql }));
/**
 * Gives back the runs whose lease ended while an update kept a volume's service stopped: no machine could renew them. One
 * whose lease still lives is left to its machine, which renews it once the service answers. Only the statement that
 * releases them answers rows: the runs given back.
 */
export const releaseRunsLapsedInUpdate = (now: number) => stops.map(stop => stop.bind(now));

const handedBack = stopRunsSql({ now: '?1', held: heldRunSql('?1', 'r.leased_runner_id=?2 AND r.dispatched_by=?3'),
  when: "EXISTS(SELECT 1 FROM runners WHERE id=?2 AND state<>'removed') AND EXISTS(SELECT 1 FROM member_credentials WHERE id=?3)", update: 'machine' })
  .map((sql, at) => write<[now: number, runner: string, attempt: string], { id: string }>({ name: `runs.handedBack${at}`, sql }));
/** Gives back the attempt a runner was stopped in, for the update of its machine: how many it held. One that has ended, or that another attempt followed, is not held: a late or repeated request takes nothing from the next job. */
export async function releaseRunsOfRunner(db: RelationalStore, { runnerId, attemptId }: { runnerId: string; attemptId: string }, now: number): Promise<number> {
  const results = await commit(db, ...handedBack.map(stop => stop.bind(now, runnerId, attemptId)));
  return results.reduce((released, { results: runs }) => released + runs.length, 0);
}
