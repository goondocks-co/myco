import { TERMINAL_SQL } from '../run-statuses.js';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects } from '../../read/scope.js';
import { admittedStatement, bindAdmitted } from '../auth/admitted-page.js';
import { readSet } from '../index.js';
import { runParentLive } from '../runs/run-parent.js';
import { cancelledRunSql } from '../runs/run-output.js';
import { heldTerminal, RUNNER_HEADS_READY_SQL, runnerAttemptHistory, runnerTerminalHistory } from './heads.js';

export interface RunnerFleetRow {
  id: string;
  name: string;
  state: string;
  revision: number;
  created_at: number;
  created_by_member: string | null;
  removed_at: number | null;
  labels: string;
  last_contact_at: number | null;
  replacement_pending: number;
  /** The machine id bound to the approved registration; null for one approved without it. */
  /**
   * The machine this registration was approved for: the one its approval record names, which every version of the
   * server writes, and the id bound to the registration where no such record is held.
   */
  registered_machine_id: string | null;
  machine_id: string | null;
  os: string | null;
  version: string | null;
  offers: string | null;
  capabilities: string | null;
  last_reason: string | null;
  last_seen_at: number | null;
  updated_at: number | null;
  arch: string | null;
  availability: string | null;
  readiness_reason: string | null;
  observed_at: number | null;
  /** 1 while a live lease holds the runner; the run's own facts below are null where its Project is not admitted. */
  busy: number;
  /** The agent the live lease's run was claimed for; null where the runner is free. */
  busy_harness: string | null;
  run_id: string | null;
  project_id: string | null;
  project_name: string | null;
  task: string | null;
  started_at: number | null;
  lease_expires_at: number | null;
  channel: string | null;
  latest_version: string | null;
  last_check_at: number | null;
  last_result: string | null;
  update_request_id: string | null;
  requested_at: number | null;
  last_attempted: string | null;
  last_completed: string | null;
  last_failed: string | null;
  models: string;
  credentialed: number;
}

/** The Projects of a reader who may not see every one, found once for the whole statement. Reading them anew for each check would cost every one of them each time. */
const SEEN = ', seen AS MATERIALIZED (SELECT project_id FROM v)';
/** Whether a Project is admitted: one keyed check for each run told, of the Project itself where every one is admitted. */
const admits = (project: string): string =>
  `CASE {vEvery} WHEN 1 THEN EXISTS (SELECT 1 FROM v WHERE v.project_id = ${project}) ELSE EXISTS (SELECT 1 FROM seen WHERE seen.project_id = ${project}) END`;
const PROJECT_OF_HEAD = "json_extract(k.head, '$.projectId')";
/** The status a runner's latest run is told with where a member cancelled it. */
const CANCELLED_STATUS = 'cancelled';
const headCancelled = (column: string): string => `EXISTS (SELECT 1 FROM agent_runs c WHERE c.project_id = json_extract(h.${column}, '$.projectId')
      AND c.id = json_extract(h.${column}, '$.runId') AND ${cancelledRunSql('c')})`;
/**
 * A head value naming its Project, or null where that Project is not admitted. A head is the newest across the server,
 * so one in an admitted Project is also the newest of those; `seek` finds the newest admitted run of a runner whose
 * head lies outside them, one seek a Project. Before the heads are complete, an unseeded runner's value comes from
 * those seeks for every reader. An attempt the runner started (`ended`) carries the status and end time of its run
 * once the runner's own attempt ended it, or that a member cancelled it. A run a member cancelled is never the newest
 * that failed (`failure`): the newest other one is found instead. The inner limit keeps SQLite from finding the head again for each use.
 */
const headValue = (seek: boolean, column: string, history: string, { ended = false, failure = false } = {}): string => `(SELECT json_set(${ended
  ? `CASE WHEN x.id IS NULL THEN k.head ELSE json_set(k.head, '$.status', CASE WHEN ${cancelledRunSql('x')} THEN '${CANCELLED_STATUS}' ELSE x.status END, '$.endedAt', x.completed_at) END` : 'k.head'},
      '$.projectName', (SELECT name FROM projects WHERE project_id = ${PROJECT_OF_HEAD}))
    FROM (SELECT CASE WHEN h.seeded = 1 OR ${RUNNER_HEADS_READY_SQL}
      THEN CASE WHEN h.${column} IS NULL OR (${admits(`json_extract(h.${column}, '$.projectId')`)}${failure ? ` AND NOT ${headCancelled(column)}` : ''}) THEN h.${column} ${seek ? `ELSE ${history} ` : ''}END
      ELSE ${history} END AS head LIMIT 1) k ${ended ? `LEFT JOIN agent_runs x
      ON x.project_id = ${PROJECT_OF_HEAD} AND x.id = json_extract(k.head, '$.runId') AND x.status IN (${TERMINAL_SQL})
      AND x.completed_at IS NOT NULL AND ${heldTerminal('x', 'r.id')}` : ''}
    WHERE k.head IS NOT NULL) AS ${column}`;

const runnerColumns = (lastRuns: boolean) => `r.id, r.name, r.state, r.revision, r.created_at, r.created_by_member, r.removed_at, r.labels,
    r.last_contact_at, r.replacement_pending, COALESCE((SELECT d.machine_id FROM device_decision_audit d
      WHERE d.request_id = r.registration_id AND d.subject = 'runner' AND d.decision = 'approved'), r.machine_id) AS registered_machine_id,
    w.machine_id, w.os, COALESCE(u.current_version, w.version) AS version,
    w.offers, w.capabilities, w.last_reason, w.last_seen_at, w.updated_at,
    o.arch, o.availability, o.reason AS readiness_reason, o.observed_at,
    a.id IS NOT NULL AS busy, a.harness AS busy_harness, b.id AS run_id, b.project_id, (SELECT name FROM projects WHERE project_id = b.project_id) AS project_name,
    b.task, b.started_at, b.lease_expires_at,
    u.channel, u.latest_version, u.last_check_at, u.last_result,
    q.id AS update_request_id, q.requested_at,
    ${headValue(lastRuns, 'last_attempted', runnerAttemptHistory('r.id', 'seen'), { ended: true })},
    ${lastRuns ? headValue(true, 'last_completed', runnerTerminalHistory('completed', 'r.id', 'seen')) : 'NULL AS last_completed'},
    ${lastRuns ? headValue(true, 'last_failed', runnerTerminalHistory('failed', 'r.id', 'seen'), { failure: true }) : 'NULL AS last_failed'},
    (SELECT json_group_array(json_object('harness', mc.harness, 'source', mc.source, 'available', mc.available,
      'fetchedAt', mc.fetched_at, 'receivedAt', mc.received_at)) FROM runner_model_catalogs mc WHERE mc.runner_id = r.id) AS models,
    EXISTS (SELECT 1 FROM runner_credentials c WHERE c.runner_id = r.id AND c.epoch = r.credential_epoch
      AND c.revoked_at IS NULL AND c.expires_at > {now}) AS credentialed`;
/** `a` is the live lease that makes the runner busy; `b` is the run it holds, joined only where its Project is admitted. */
const runnerJoins = `LEFT JOIN runner_contacts w ON w.runner_id = r.id
    LEFT JOIN runner_observations o ON o.runner_id = r.id
    LEFT JOIN runner_update_reports u ON u.runner_id = r.id
    LEFT JOIN runner_update_requests q ON q.runner_id = r.id
    LEFT JOIN runner_head h ON h.runner_id = r.id
    LEFT JOIN agent_runs a INDEXED BY idx_agent_runs_runner_lease ON a.leased_runner_id = r.id AND a.status = '${runStatus.key.running}' AND a.lease_expires_at > {now}
      AND ${runParentLive('a')}
    LEFT JOIN agent_runs b ON b.project_id = a.project_id AND b.id = a.id AND ${admits('a.project_id')}`;

const active = (name: string, lastRuns: boolean) => admittedStatement<RunnerFleetRow>(name, `${SEEN} SELECT ${runnerColumns(lastRuns)}
    FROM runners r INDEXED BY idx_runners_active_name ${runnerJoins} WHERE r.state <> 'removed' ORDER BY r.name, r.id`, { archived: true });
const activeRead = active('runners.activeFleet', false);
const activeWithLastRuns = active('runners.activeFleetLastRuns', true);

const removedRead = admittedStatement<RunnerFleetRow>('runners.removedFleet', `${SEEN} SELECT ${runnerColumns(true)}
    FROM runners r ${runnerJoins} WHERE r.state = 'removed' ORDER BY r.removed_at DESC, r.id LIMIT {limit}`, { archived: true });
const removedAfter = admittedStatement<RunnerFleetRow>('runners.removedFleetAfter', `${SEEN} SELECT ${runnerColumns(true)}
    FROM runners r ${runnerJoins} WHERE r.state = 'removed' AND (r.removed_at < {at} OR (r.removed_at = {at} AND r.id > {after})) ORDER BY r.removed_at DESC, r.id LIMIT {limit}`, { archived: true });

/**
 * Active runners and their latest reports in one snapshot. Every runner, its contact and whether it is busy belong to the
 * server; the run it holds and its last runs are told only for the admitted Projects, archived ones included. `lastRuns`
 * is asked by a page that shows them: a runner whose newest run lies outside those Projects then names the newest inside.
 * Any other reader is told no completed or failed run, and the newest attempt alone where it is admitted: a claim can be
 * later than the last recorded contact, so when a runner was last seen depends on it.
 */
export const fleetRows = (db: RelationalStore, admitted: AdmittedProjects, now: number, lastRuns: boolean) => readSet(db, bindAdmitted(lastRuns ? activeWithLastRuns : activeRead, admitted, { now }));
export const removedRunnerRows = async (db: RelationalStore, admitted: AdmittedProjects, now: number, limit: number, after: { removedAt: number; id: string } | null) =>
  (await readSet(db, bindAdmitted(after === null ? removedRead : removedAfter, admitted, { now, limit, at: after?.removedAt ?? null, after: after?.id ?? null })))[0];
