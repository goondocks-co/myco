import { FINISHED_SQL } from '../run-statuses.js';
import { finishedRun, type FinishedRunStatus } from '@goondocks/myco-shared/vocabulary';
import type { RelationalStore } from '../../core/adapters.js';
import { trigger, type Trigger } from '../ddl.js';
import { read, readSet, write } from '../index.js';
import type { CatchupFamily } from '../projections/family.js';

const MACHINE_HEAD_PROJECTION = 'machine_head';
const RUNNER_HEAD_PROJECTION = 'runner_head';
const CAPTURE_PHASE = 'machineHeadCaptures';
const RUNNER_PHASE = 'runnerHeads';

const everyPhase = (projection: string, phases: readonly string[]) =>
  `(SELECT COUNT(*) FROM projection_catchup WHERE projection='${projection}' AND done=1)=${phases.length}`;

/** Whether the machine heads have caught up with capture. */
export const MACHINE_HEADS_READY_SQL = `EXISTS(SELECT 1 FROM projection_catchup WHERE projection='${MACHINE_HEAD_PROJECTION}' AND phase='${CAPTURE_PHASE}' AND done=1)`;
export const RUNNER_HEADS_READY_SQL = everyPhase(RUNNER_HEAD_PROJECTION, [RUNNER_PHASE]);

const mergeCapture = (insert: string): string => `${insert}
  ON CONFLICT(machine_id) DO UPDATE SET latest_capture_at=excluded.latest_capture_at
  WHERE excluded.latest_capture_at>COALESCE(machine_head.latest_capture_at,0)`;

const runJson = (status: string, row: string, at: string): string =>
  `json_object('runId',${row}.id,'projectId',${row}.project_id,'task',${row}.task,'at',${at},'status',${status})`;
const order = (value: string): string => `(json_extract(${value},'$.at'),json_extract(${value},'$.runId'))`;
const later = (column: string): string => `runner_head.${column} IS NULL OR ${order(`excluded.${column}`)}>${order(`runner_head.${column}`)}`;

const attemptJson = (attempt: string): string => `json_object('runId',${attempt}.run_id,'projectId',${attempt}.project_id,
  'task',(SELECT task FROM agent_runs WHERE project_id=${attempt}.project_id AND id=${attempt}.run_id),'at',${attempt}.claimed_at,'status','attempted')`;

const mergeRunner = (column: string, runner: string, value: string, where: string): string => `INSERT INTO runner_head(runner_id,${column})
  SELECT ${runner},${value} WHERE ${where}
  ON CONFLICT(runner_id) DO UPDATE SET ${column}=excluded.${column} WHERE ${later(column)}`;

/** Whether the runner's own attempt is the one that drove the run to its end. */
export const heldTerminal = (run: string, runner: string): string =>
  `EXISTS(SELECT 1 FROM agent_run_attempts t WHERE t.project_id=${run}.project_id AND t.run_id=${run}.id AND t.attempt_id=${run}.dispatched_by AND t.runner_id=${runner})`;

export function machineHeadTriggers(): Trigger[] {
  const capture = mergeCapture('INSERT INTO machine_head(machine_id,revision,latest_capture_at) SELECT NEW.machine_id,0,NEW.last_received_at WHERE 1');
  return [
    trigger('machine_head_capture_insert', 'machine_capture_heads', 'INSERT', capture),
    trigger('machine_head_capture_update', 'machine_capture_heads', 'UPDATE OF last_received_at', capture,
      'OLD.last_received_at IS NOT NEW.last_received_at'),
  ];
}

const seededColumns = ['last_attempted', 'last_completed', 'last_failed'] as const;
const namesRun = (column: string, row: string, run: string): string => `(json_extract(${column},'$.runId')=${row}.${run} AND json_extract(${column},'$.projectId')=${row}.project_id)`;
const unlinked = (column: string, row: string, run: string): string => `${column}=CASE WHEN ${namesRun(column, row, run)} THEN NULL ELSE ${column} END`;

export function runnerHeadTriggers(): Trigger[] {
  const terminal = (status: FinishedRunStatus) => mergeRunner(`last_${status}`, 'NEW.leased_runner_id',
    runJson(`'${status}'`, 'NEW', 'NEW.completed_at'), `NEW.status='${status}'`);
  return [
    trigger('runner_head_attempt', 'agent_run_attempts', 'INSERT', mergeRunner('last_attempted', 'NEW.runner_id', attemptJson('NEW'), '1'),
      'NEW.runner_id IS NOT NULL'),
    trigger('runner_head_terminal', 'agent_runs', 'UPDATE OF status', finishedRun.values.map(terminal),
      `NEW.leased_runner_id IS NOT NULL AND NEW.status IN (${FINISHED_SQL}) AND OLD.status IS NOT NEW.status AND ${heldTerminal('NEW', 'NEW.leased_runner_id')}`),
    trigger('runner_head_run_delete', 'agent_runs', 'DELETE', `UPDATE runner_head SET ${seededColumns.map(column => unlinked(column, 'OLD', 'id')).join(',')}
      WHERE runner_id=OLD.leased_runner_id AND (${seededColumns.map(column => namesRun(column, 'OLD', 'id')).join(' OR ')})`, 'OLD.leased_runner_id IS NOT NULL'),
    trigger('runner_head_attempt_delete', 'agent_run_attempts', 'DELETE', `UPDATE runner_head SET last_attempted=NULL
      WHERE runner_id=OLD.runner_id AND ${namesRun('last_attempted', 'OLD', 'run_id')}`, 'OLD.runner_id IS NOT NULL'),
  ];
}

/** The newest terminal run of `status` the runner actually drove, read from history for the catch-up and while it builds. */
export const runnerTerminalHistory = (status: FinishedRunStatus, runner: string): string => `(SELECT ${runJson(`'${status}'`, 'h', 'h.completed_at')}
    FROM agent_runs h INDEXED BY idx_runner_run_terminal WHERE h.leased_runner_id=${runner} AND h.status='${status}' AND ${heldTerminal('h', runner)}
    ORDER BY h.completed_at DESC,h.id DESC LIMIT 1)`;
/** The newest attempt the runner claimed: the newest of each Project's own newest, one seek a Project. */
export const runnerAttemptHistory = (runner: string): string => `(SELECT ${attemptJson('h')} FROM projects p CROSS JOIN agent_run_attempts h
    ON h.rowid=(SELECT n.rowid FROM agent_run_attempts n INDEXED BY idx_runner_attempt_project WHERE n.runner_id=${runner} AND n.project_id=p.project_id
      ORDER BY n.claimed_at DESC,n.attempt_id DESC,n.run_id DESC LIMIT 1)
    ORDER BY h.claimed_at DESC,h.attempt_id DESC,h.project_id DESC,h.run_id DESC LIMIT 1)`;

const reconcileCaptures = write<[keys: string]>({ name: 'runnerHeads.reconcileCaptures', sql:
  mergeCapture(`INSERT INTO machine_head(machine_id,latest_capture_at) SELECT h.machine_id,h.last_received_at
    FROM (SELECT json_extract(value,'$[0]') AS machine_id,json_extract(value,'$[1]') AS agent_json FROM json_each(?1)) k
    CROSS JOIN machine_capture_heads h ON h.machine_id=k.machine_id AND h.agent_json=k.agent_json WHERE 1`) });

const pick = (column: string): string => `CASE WHEN ${later(column)} THEN excluded.${column} ELSE runner_head.${column} END`;
const reconcileRunners = write<[keys: string]>({ name: 'runnerHeads.reconcileRunners', sql: `INSERT INTO runner_head(runner_id,${seededColumns.join(',')},seeded)
  SELECT r.id,${runnerAttemptHistory('r.id')},${runnerTerminalHistory('completed', 'r.id')},${runnerTerminalHistory('failed', 'r.id')},1
    FROM (SELECT json_extract(value,'$[0]') AS id FROM json_each(?1)) k CROSS JOIN runners r ON r.id=k.id WHERE 1
  ON CONFLICT(runner_id) DO UPDATE SET ${seededColumns.map(column => `${column}=${pick(column)}`).join(',')},seeded=1` });

const clearMachineCaptureHeads = write<[]>({ name: 'runnerHeads.clearMachineCaptures', sql: 'UPDATE machine_head SET latest_capture_at=NULL WHERE latest_capture_at IS NOT NULL' });
const clearRunnerHeads = write<[]>({ name: 'runnerHeads.clearRunners', sql: 'DELETE FROM runner_head' });

export const MACHINE_HEAD_CATCHUP = {
  projection: MACHINE_HEAD_PROJECTION,
  reset: () => [clearMachineCaptureHeads.bind()],
  phases: {
    [CAPTURE_PHASE]: { source: { table: 'machine_capture_heads', columns: ['machine_id', 'agent_json'], unique: true }, reconcile: [reconcileCaptures] },
  },
} as const satisfies CatchupFamily;

export const RUNNER_HEAD_CATCHUP = {
  projection: RUNNER_HEAD_PROJECTION,
  reset: () => [clearRunnerHeads.bind()],
  phases: { [RUNNER_PHASE]: { source: { table: 'runners', columns: ['id'], unique: true }, reconcile: [reconcileRunners] } },
} as const satisfies CatchupFamily;

const phaseSeed = (projection: string, phase: string, table: string): string =>
  `INSERT INTO projection_catchup(projection,phase,done) SELECT '${projection}','${phase}',NOT EXISTS(SELECT 1 FROM ${table}) ON CONFLICT DO NOTHING`;

/** Head definitions and active triggers and phases shared with the frozen step. */
export function headSchemaStatements(): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS machine_head(machine_id TEXT PRIMARY KEY,revision INTEGER NOT NULL DEFAULT 0,offers TEXT,offers_revision INTEGER NOT NULL DEFAULT 0,offers_credential_id TEXT,
      latest_contact_at INTEGER,latest_contact_credential_id TEXT,latest_run_at INTEGER,latest_capture_at INTEGER,harness_revision INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS runner_head(runner_id TEXT PRIMARY KEY,last_attempted TEXT,last_completed TEXT,last_failed TEXT,seeded INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`,
    ...machineHeadTriggers().map(entry => entry.sql),
    ...runnerHeadTriggers().map(entry => entry.sql),
    phaseSeed(MACHINE_HEAD_PROJECTION, CAPTURE_PHASE, 'machine_capture_heads'),
    phaseSeed(RUNNER_HEAD_PROJECTION, RUNNER_PHASE, 'runners'),
  ];
}

interface MachineHeadRow {
  machine_id: string;
  latest_capture_at: number | null;
}
const pageHeads = read<[machines: string], MachineHeadRow>({ name: 'runnerHeads.machines', sql: `SELECT machine_id,latest_capture_at FROM machine_head WHERE machine_id IN (SELECT value FROM json_each(?1))` });
const machineReady = read<[], { ready: number }>({ name: 'runnerHeads.machineReady', sql: `SELECT ${MACHINE_HEADS_READY_SQL} AS ready` });

/** The page's machine heads and whether they are complete, in one snapshot. */
export async function machineHeadPage(db: RelationalStore, machineIds: readonly string[]) {
  const [heads, [ready]] = await readSet(db, pageHeads.bind(JSON.stringify(machineIds)), machineReady.bind());
  return { heads, building: ready?.ready !== 1 };
}
