/**
 * A server update takes the server from the jobs running on it. It stops them in the write that takes the update's hold,
 * so no job starts or renews in between, and none waits for the next lapse sweep to be counted as interrupted.
 *
 * A job that came from the queue returns to it. One a stage pulled has no place in the queue: its run ends as stopped,
 * and what its claim reserved is given back, so the stage takes the same work again at once. Either way the attempt no
 * longer holds the run and its credential is over, so whatever it still reports changes nothing.
 */
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { HARNESS_MEMBER_ID } from '../../constants.js';
import { write } from '../index.js';
import { heldRunSql } from '../run-statuses.js';
import { LEARNING_RETRY_KEY, STOPPED_FOR_UPDATE_KEY } from '../run-context.js';
import { STOPPED_FOR_UPDATE } from './interruptions.js';
import { ATTEMPT_CONTEXT_PATHS } from './login-retry.js';
import { RUN_CONTEXT_OBJECT_SQL } from './queue.js';
import { interruptedFactsSql } from './run-hours.js';

/** The schema that records everything a stop gives back. An update leaving an earlier one waits for its jobs instead. */
export const JOB_STOP_SCHEMA = 841;

const context = "CASE WHEN json_valid(r.run_context) THEN r.run_context ELSE '{}' END";
const reserved = (field: string) => `json_extract(${context},'$.${LEARNING_RETRY_KEY}.${field}')`;
const session = `json_extract(${context},'$.session_id')`;

/** The statements of a stop, in order: every one reads the runs still held, and the last releases them. `now` and `after` are SQL. */
export function stopRunsSql({ now, after, when }: { now: string; after: string; when: string }): readonly string[] {
  const held = `${heldRunSql(after)} AND ${when}`;
  const reservation = (table: string, task: string) => `${held} AND r.task='${task}' AND ${reserved('attemptId')}=r.dispatched_by
      AND ${table}.project_id=r.project_id AND ${table}.session_id=${session}`;
  const requeued = (queued: string, ended: string) => `CASE WHEN r.queued_at IS NOT NULL THEN ${queued} ELSE ${ended} END`;
  return [
    `UPDATE learning_sessions SET card_failures=${reserved('cardFailures')},card_retry_at=${reserved('cardRetryAt')} FROM agent_runs r
      WHERE ${reservation('learning_sessions', 'turn-cards')} AND learning_sessions.card_failures=${reserved('cardFailures')}+1`,
    `UPDATE turn_cards SET due_at=json_extract(t.value,'$.dueAt') FROM agent_runs r, json_each(${context},'$.${LEARNING_RETRY_KEY}.turns') t
      WHERE ${reservation('turn_cards', 'turn-cards')} AND turn_cards.state='pending'
        AND turn_cards.turn_key=json_extract(t.value,'$.turnKey') AND turn_cards.changes=json_extract(t.value,'$.changes')`,
    `UPDATE learning_sessions SET failures=${reserved('failures')},eligible_at=${reserved('eligibleAt')} FROM agent_runs r
      WHERE ${reservation('learning_sessions', 'extract-curate')} AND learning_sessions.revision=${reserved('revision')}
        AND learning_sessions.failures=${reserved('failures')}+1 AND learning_sessions.eligible_at IS NOT NULL`,
    `UPDATE spore_curation_work SET due_at=MIN(spore_curation_work.due_at,${now}),failures=spore_curation_work.failures-1,
        first_started_at=CASE WHEN spore_curation_work.failures=1 THEN NULL ELSE spore_curation_work.first_started_at END FROM agent_runs r
      WHERE ${held} AND r.task='curate-spores' AND spore_curation_work.project_id=r.project_id AND spore_curation_work.run_id=r.id
        AND spore_curation_work.decision IS NULL AND spore_curation_work.failures>0`,
    interruptedFactsSql(`SELECT r.project_id,r.id,r.task,r.dispatched_by,r.leased_runner_id,r.harness,r.queued_at,r.started_at,
      ${now} AS completed_at,'${STOPPED_FOR_UPDATE}' AS error_code FROM agent_runs r WHERE ${held} AND r.queued_at IS NULL`),
    `UPDATE member_credentials SET revoked_at=${now},revoked_by='${HARNESS_MEMBER_ID}' WHERE member_id='${HARNESS_MEMBER_ID}' AND revoked_at IS NULL
      AND id IN (SELECT r.dispatched_by FROM agent_runs r WHERE ${held})`,
    `UPDATE agent_runs AS r SET status=${requeued(`'${runStatus.key.queued}'`, `'${runStatus.key.skipped}'`)},
        completed_at=${requeued('r.completed_at', now)},error_code=${requeued('r.error_code', `'${STOPPED_FOR_UPDATE}'`)},
        error=${requeued('r.error', "'The work was stopped for a server update. Myco will start it again.'")},
        run_context=${requeued(`json_set(json_remove(${RUN_CONTEXT_OBJECT_SQL},${ATTEMPT_CONTEXT_PATHS}),'$.${STOPPED_FOR_UPDATE_KEY}',${now})`, 'r.run_context')},
        dispatched_by=${requeued('NULL', 'r.dispatched_by')},started_at=${requeued('NULL', 'r.started_at')},
        held_by=${requeued("'worker'", 'NULL')},queue_entered_at=${requeued(now, 'r.queue_entered_at')},
        leased_by=${requeued('NULL', 'r.leased_by')},leased_runner_id=${requeued('NULL', 'r.leased_runner_id')},
        leased_runner_credential_id=${requeued('NULL', 'r.leased_runner_credential_id')},lease_expires_at=NULL
      WHERE ${held} RETURNING id`,
  ];
}

/** How long a volume's service may have been stopped for its update. */
const SERVICE_STOPPED_MS = 10 * 60_000;
const stops = stopRunsSql({ now: '?1', after: `(?1-${SERVICE_STOPPED_MS})`, when: 'r.lease_expires_at<=?1' })
  .map((sql, at) => write<[now: number], { id: string }>({ name: `runs.stoppedByUpdate${at}`, sql }));
/**
 * Gives back the runs whose lease ended while an update kept a volume's service stopped: no machine could renew them. One
 * whose lease still lives is left to its machine, which renews it once the service answers. The last statement answers
 * the runs given back.
 */
export const releaseRunsLapsedInUpdate = (now: number) => stops.map(stop => stop.bind(now));
