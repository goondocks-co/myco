import { FINISHED_SQL, IN_FLIGHT_RUN_STATUSES } from '../run-statuses.js';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import { EXTRACTION_TASK, SEEDING_TASK, TITLING_TASK, type RetainedTask } from '../../core/task-catalogue.js';
import { TITLE_WRITE_TOOL } from '../../core/tool-catalogue.js';
import { RUN_WRITE_EVENT } from './evidence.js';
import { hasLineageOutput, outputWriteTools, producedSql, WORK_TASKS } from './run-output.js';
import { PROJECT_ID_GRAMMAR } from '../project-id.js';
import { runOriginSql } from '../run-context.js';
import { write } from '../index.js';
import { changed, jsonKeys, trigger, type Trigger } from '../ddl.js';
import type { CatchupFamily } from '../projections/family.js';

/**
 * Work history: one fact per terminal run of an outcome task, each day's rollup of those facts, and the distinct output
 * sessions each supported UTC window holds.
 *
 * A fact equals f(its run and that run's output) after every statement, and a rollup row equals the sum of its facts.
 * In-flight runs have no fact: live state answers for them.
 */
export const WORK_HISTORY_PROJECTION = 'work_history';
const LEGACY_WORK_PHASE = 'workRuns';
export const WORK_HISTORY_RETAINED_PHASE = 'workRetainedRuns';
export const WORK_HISTORY_READY_SQL = `EXISTS (SELECT 1 FROM projection_catchup WHERE projection='${WORK_HISTORY_PROJECTION}' AND phase='${WORK_HISTORY_RETAINED_PHASE}' AND done=1)`;
const LEGACY_TASKS = [EXTRACTION_TASK, TITLING_TASK, MAP_TASK, SEEDING_TASK] as const;
/** The tasks whose output is the spores a run wrote. */
const SPORE_TASKS = [EXTRACTION_TASK, SEEDING_TASK] as const;
const DAY_MS = 86_400_000;
/** A window is `span` UTC days ending on `end_day`; every run contributes to each one its day falls in. */
export const WORK_WINDOW_SPANS = [1, 7] as const;
const quoted = (values: readonly string[]) => `(${values.map(value => `'${value}'`).join(',')})`;
const SPORE_TASK_SET = quoted(SPORE_TASKS);

const at = (row: string) => `COALESCE(${row}.completed_at,${row}.queued_at,${row}.started_at)`;
const day = (row: string) => `CAST(${at(row)}/${DAY_MS} AS INTEGER)`;
const eligible = (row: string, tasks: string) => `${row}.task IN ${tasks} AND NOT ${row}.${IN_FLIGHT_RUN_STATUSES} AND ${at(row)} IS NOT NULL`;
const titled = (row: string) => `(SELECT CASE WHEN json_valid(e.payload) THEN json_extract(e.payload,'$.session_id') END FROM agent_run_events e
  WHERE e.project_id=${row}.project_id AND e.run_id=${row}.id AND e.event_type='${RUN_WRITE_EVENT}' AND e.tool_name='${TITLE_WRITE_TOOL}' ORDER BY e.id DESC LIMIT 1)`;
const sporeCount = (row: string, value: string) => `(SELECT ${value} FROM spores sp WHERE sp.project_id=${row}.project_id AND sp.author=${row}.id)`;

const FACT_FIELDS = ['task', 'status', 'origin', 'day', 'at', 'tokens', 'cost', 'duration_ms', 'no_cost', 'produced', 'spores', 'sessions', 'title_session', 'listed'] as const;
const fact = (r: string, tasks: readonly RetainedTask[]) => {
  const produced = producedSql(r, tasks);
  const title = `CASE WHEN ${r}.task='${TITLING_TASK}' THEN ${titled(r)} END`;
  return [
    `COALESCE(${r}.task,'')`, `${r}.status`, runOriginSql(r), day(r), at(r), `${r}.tokens_used`, `${r}.cost_usd`,
    `${r}.completed_at-${r}.started_at`,
    `CASE WHEN ${r}.status IN (${FINISHED_SQL}) AND ${r}.started_at IS NOT NULL AND ${r}.cost_usd IS NULL THEN 1 ELSE 0 END`,
    `CASE WHEN ${produced} THEN 1 ELSE 0 END`,
    `CASE WHEN ${r}.task IN ${SPORE_TASK_SET} THEN ${sporeCount(r, 'COUNT(*)')} ELSE 0 END`,
    `CASE WHEN ${r}.task IN ${SPORE_TASK_SET} THEN ${sporeCount(r, 'COUNT(DISTINCT sp.session_id)')} ELSE CASE WHEN ${title} IS NOT NULL THEN 1 ELSE 0 END END`,
    `CASE WHEN NOT EXISTS (SELECT 1 FROM session_tombstones z WHERE z.project_id=${r}.project_id AND z.session_id=${title}) THEN ${title} END`,
    `CASE WHEN ${r}.status='${runStatus.key.failed}' OR (${r}.status='${runStatus.key.completed}' AND ${produced}) THEN 1 ELSE 0 END`,
  ];
};
/** The sessions a run's output came from, for each supplied run, without repeats. */
const wantedOutputs = (keys: string, tasks: string) => `SELECT r.project_id,r.task,sp.session_id,r.id AS run_id,${day('r')} AS day
    FROM (${keys}) k JOIN agent_runs r ON r.project_id=k.project_id AND r.id=k.run_id
    JOIN spores sp ON sp.project_id=r.project_id AND sp.author=r.id
    WHERE ${eligible('r', tasks)} AND r.task IN ${SPORE_TASK_SET} AND sp.session_id IS NOT NULL
  UNION
  SELECT r.project_id,r.task,json_extract(e.payload,'$.session_id') AS session_id,r.id AS run_id,${day('r')} AS day
    FROM (${keys}) k JOIN agent_runs r ON r.project_id=k.project_id AND r.id=k.run_id
    JOIN agent_run_events e ON e.project_id=r.project_id AND e.run_id=r.id AND e.event_type='${RUN_WRITE_EVENT}' AND e.tool_name='${TITLE_WRITE_TOOL}'
    WHERE ${eligible('r', tasks)} AND r.task='${TITLING_TASK}' AND json_valid(e.payload) AND json_extract(e.payload,'$.session_id') IS NOT NULL`;

/** Re-derive the supplied runs' facts and output memberships from current sources, including during catch-up replay. */
function reconcileWork(keys: string, tasks: readonly RetainedTask[] = WORK_TASKS): string[] {
  const taskSet = quoted(tasks);
  const outputs = wantedOutputs(keys, taskSet);
  return [
    `DELETE FROM work_run_contribution WHERE (project_id,run_id) IN (SELECT project_id,run_id FROM (${keys}))
      AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.project_id=work_run_contribution.project_id AND r.id=work_run_contribution.run_id AND ${eligible('r', taskSet)})`,
    `INSERT INTO work_run_contribution(project_id,run_id,${FACT_FIELDS.join(',')})
      SELECT r.project_id,r.id,${fact('r', tasks).join(',')}
      FROM (${keys}) k JOIN agent_runs r ON r.project_id=k.project_id AND r.id=k.run_id WHERE ${eligible('r', taskSet)}
      ON CONFLICT(project_id,run_id) DO UPDATE SET ${FACT_FIELDS.map(column => `${column}=excluded.${column}`).join(',')}
      WHERE (${FACT_FIELDS.map(column => `work_run_contribution.${column}`).join(',')}) IS NOT (${FACT_FIELDS.map(column => `excluded.${column}`).join(',')})`,
    `DELETE FROM run_output_membership WHERE (project_id,run_id) IN (SELECT project_id,run_id FROM (${keys}))
      AND NOT EXISTS (SELECT 1 FROM (${outputs}) w WHERE w.project_id=run_output_membership.project_id AND w.run_id=run_output_membership.run_id AND w.session_id=run_output_membership.session_id)`,
    `INSERT INTO run_output_membership(project_id,task,session_id,run_id,day)
      SELECT DISTINCT project_id,task,session_id,run_id,day FROM (${outputs}) WHERE 1
      ON CONFLICT(project_id,session_id,run_id) DO UPDATE SET task=excluded.task,day=excluded.day
      WHERE (run_output_membership.task,run_output_membership.day) IS NOT (excluded.task,excluded.day)`,
  ];
}

const PAGE_KEYS = jsonKeys(['project_id', 'run_id']);
const WORK_RECONCILE = reconcileWork(PAGE_KEYS).map((sql, i) => write<[string]>({ name: `runs.workPage${i}`, sql }));
export const WORK_HISTORY_CATCHUP = {
  projection: WORK_HISTORY_PROJECTION,
  phases: {
    [WORK_HISTORY_RETAINED_PHASE]: {
      source: { table: 'agent_runs', columns: ['project_id', 'id'], unique: true },
      reconcile: WORK_RECONCILE,
    },
  },
} as const satisfies CatchupFamily;

const insertRetainedPhase = 'INSERT INTO projection_catchup(projection,phase,done)';
const retainedKey = `'${WORK_HISTORY_PROJECTION}','${WORK_HISTORY_RETAINED_PHASE}'`;
const deleteLegacyPhase = `DELETE FROM projection_catchup WHERE projection='${WORK_HISTORY_PROJECTION}' AND phase='${LEGACY_WORK_PHASE}'
  AND EXISTS(SELECT 1 FROM projection_catchup WHERE (projection,phase)=(${retainedKey}))`;
export const WORK_HISTORY_EMPTY_SEED_SQL = [
  `${insertRetainedPhase} SELECT ${retainedKey},1 WHERE NOT EXISTS(SELECT 1 FROM agent_runs) ON CONFLICT DO NOTHING`,
  deleteLegacyPhase,
];
export const WORK_HISTORY_READY_TRIGGER = trigger('work_history_ready_mark', 'projection_catchup', 'UPDATE OF done',
  ["UPDATE change_marks SET revision=revision+1 WHERE kind='runs'"],
  `NEW.projection='${WORK_HISTORY_PROJECTION}' AND NEW.phase='${WORK_HISTORY_RETAINED_PHASE}' AND OLD.done IS NOT NEW.done`);
/** The runtime that replays a populated store owns the transition of its cursor. */
const seed = write<[]>({ name: 'runs.seedWorkRetained', sql: `${insertRetainedPhase} VALUES(${retainedKey},0) ON CONFLICT DO NOTHING` });
const retire = write<[]>({ name: 'runs.retireLegacyWorkPhase', sql: deleteLegacyPhase });
export const seedWorkRetained = () => [seed.bind(), retire.bind()];

const key = (row: string, run = 'id') => `SELECT ${row}.project_id AS project_id,${row}.${run} AS run_id`;
const hasFact = (row: string, run: string) => `EXISTS(SELECT 1 FROM work_run_contribution c WHERE c.project_id=${row}.project_id AND c.run_id=${row}.${run})`;
const neumaier = (sum: string, x: string) => `CASE WHEN abs(${sum})>=abs(${x}) THEN (${sum}-(${sum}+${x}))+${x} ELSE (${x}-(${sum}+${x}))+${sum} END`;
const lower = (column: string) => `${column}=CASE WHEN ${column} IS NULL OR excluded.${column}<${column} THEN COALESCE(excluded.${column},${column}) ELSE ${column} END`;
const upper = (column: string) => `${column}=CASE WHEN ${column} IS NULL OR excluded.${column}>${column} THEN COALESCE(excluded.${column},${column}) ELSE ${column} END`;
const BOUNDS = [['tokens', 'tokens'], ['cost', 'cost'], ['duration', 'duration_ms']] as const;
/** The start line quotes what completed runs spent, so only a completed bucket carries bounds. */
const bounded = (r: string, f: string) => `CASE WHEN ${r}.status='${runStatus.key.completed}' THEN ${r}.${f} END`;

/** A rollup's counters take the fact; its spend bounds only ever widen on an add. */
const addFact = (r: string) => `INSERT INTO work_daily(project_id,task,day,status,origin,runs,tokens,cost,cost_carry,no_cost,produced,spores,${BOUNDS.flatMap(([b]) => [`${b}_low`, `${b}_high`]).join(',')})
  VALUES(${r}.project_id,${r}.task,${r}.day,${r}.status,${r}.origin,1,COALESCE(${r}.tokens,0),COALESCE(${r}.cost,0),0,${r}.no_cost,${r}.produced,${r}.spores,${BOUNDS.flatMap(([, f]) => [bounded(r, f), bounded(r, f)]).join(',')})
  ON CONFLICT(project_id,task,day,status,origin) DO UPDATE SET runs=runs+1,tokens=tokens+excluded.tokens,cost=cost+excluded.cost,
    cost_carry=cost_carry+${neumaier('cost', 'excluded.cost')},no_cost=no_cost+excluded.no_cost,produced=produced+excluded.produced,spores=spores+excluded.spores,
    ${BOUNDS.flatMap(([b]) => [lower(`${b}_low`), upper(`${b}_high`)]).join(',')}`;
const bucket = (r: string) => `project_id=${r}.project_id AND task=${r}.task AND day=${r}.day AND status=${r}.status AND origin=${r}.origin`;
/** The completed facts of a bucket that report a metric, in that metric's order. */
const owners = (r: string, b: string, f: string) => `work_run_contribution c INDEXED BY idx_work_bound_${b} WHERE c.project_id=${r}.project_id AND c.task=${r}.task AND c.day=${r}.day AND c.origin=${r}.origin AND c.status='${runStatus.key.completed}' AND c.${f} IS NOT NULL`;
/** A bound moves only when its last owner leaves, and then by one seek at each end of that metric's order. */
const removeFact = (r: string) => [
  `UPDATE work_daily SET runs=runs-1,tokens=tokens-COALESCE(${r}.tokens,0),cost=cost-COALESCE(${r}.cost,0),
    cost_carry=cost_carry+${neumaier('cost', `(-COALESCE(${r}.cost,0))`)},no_cost=no_cost-${r}.no_cost,produced=produced-${r}.produced,spores=spores-${r}.spores WHERE ${bucket(r)}`,
  `DELETE FROM work_daily WHERE ${bucket(r)} AND runs<=0`,
  ...BOUNDS.map(([b, f]) => `UPDATE work_daily SET ${b}_low=(SELECT MIN(c.${f}) FROM ${owners(r, b, f)}),${b}_high=(SELECT MAX(c.${f}) FROM ${owners(r, b, f)})
    WHERE ${bucket(r)} AND ${r}.status='${runStatus.key.completed}' AND ${r}.${f} IS NOT NULL AND (${b}_low IS ${r}.${f} OR ${b}_high IS ${r}.${f})
      AND NOT EXISTS(SELECT 1 FROM ${owners(r, b, f)} AND c.${f}=${r}.${f})`),
];

/** The windows one output day falls in: a span of `s` days ending on any of the `s` days from it. */
const WINDOWS = JSON.stringify(WORK_WINDOW_SPANS.flatMap(span => Array.from({ length: span }, (_, offset) => [span, offset])));
const windowsOf = (r: string) => `SELECT ${r}.project_id AS project_id,${r}.task AS task,json_extract(w.value,'$[0]') AS span_days,${r}.day+json_extract(w.value,'$[1]') AS end_day,${r}.session_id AS session_id FROM json_each('${WINDOWS}') w`;
const addMembership = (r: string) => `INSERT INTO work_window_sessions(project_id,task,span_days,end_day,session_id,refs) SELECT project_id,task,span_days,end_day,session_id,1 FROM (${windowsOf(r)}) WHERE 1
  ON CONFLICT(project_id,task,span_days,end_day,session_id) DO UPDATE SET refs=refs+1`;
const removeMembership = (r: string) => [
  `UPDATE work_window_sessions SET refs=refs-1 WHERE (project_id,task,span_days,end_day,session_id) IN (${windowsOf(r)})`,
  `DELETE FROM work_window_sessions WHERE (project_id,task,span_days,end_day,session_id) IN (${windowsOf(r)}) AND refs<=0`,
];
const countWindow = (r: string, by: number) => `INSERT INTO work_window_totals(project_id,task,span_days,end_day,sessions) VALUES(${r}.project_id,${r}.task,${r}.span_days,${r}.end_day,${by})
  ON CONFLICT(project_id,task,span_days,end_day) DO UPDATE SET sessions=sessions+excluded.sessions`;
const windowKey = (r: string) => `project_id=${r}.project_id AND task=${r}.task AND span_days=${r}.span_days AND end_day=${r}.end_day`;

const RUN_COLUMNS = ['project_id', 'id', 'task', 'status', 'origin', 'queued_at', 'started_at', 'completed_at', 'tokens_used', 'cost_usd', 'dry_run'];

/** The session-deletion step installs the work triggers for its schema version. */
export const legacyWorkSourceTriggers = () => workSourceTriggers(LEGACY_TASKS);

/** Source writes and catch-up apply the same projection rules to the work facts. */
export function workSourceTriggers(tasks: readonly RetainedTask[] = WORK_TASKS): Trigger[] {
  const taskSet = quoted(tasks);
  const taskIn = (row: string) => `${row}.task IN ${taskSet}`;
  const reconcile = (keys: string) => reconcileWork(keys, tasks);
  const outputTools = quoted(outputWriteTools(tasks));
  const isWrite = (row: string) => `${row}.event_type='${RUN_WRITE_EVENT}' AND ${row}.tool_name IN ${outputTools} AND ${hasFact(row, 'run_id')}`;
  return [
    trigger('work_run_insert', 'agent_runs', 'INSERT', reconcile(key('NEW')), `${taskIn('NEW')} AND NOT NEW.${IN_FLIGHT_RUN_STATUSES}`),
    trigger('work_run_update', 'agent_runs', `UPDATE OF ${RUN_COLUMNS.join(',')},dispatch_spec`, reconcile(`${key('OLD')} UNION ${key('NEW')}`),
      `(${changed(RUN_COLUMNS)} OR ${runOriginSql('OLD')} IS NOT ${runOriginSql('NEW')}) AND (${taskIn('OLD')} OR ${taskIn('NEW')}) AND (NOT OLD.${IN_FLIGHT_RUN_STATUSES} OR NOT NEW.${IN_FLIGHT_RUN_STATUSES})`),
    trigger('work_run_delete', 'agent_runs', 'DELETE', reconcile(key('OLD')), taskIn('OLD')),
    trigger('work_spore_insert', 'spores', 'INSERT', reconcile(key('NEW', 'author')), `NEW.author IS NOT NULL AND ${hasFact('NEW', 'author')}`),
    trigger('work_spore_update', 'spores', 'UPDATE OF project_id,author,session_id', reconcile(`${key('OLD', 'author')} UNION ${key('NEW', 'author')}`),
      `(${changed(['project_id', 'author', 'session_id'])}) AND (${hasFact('OLD', 'author')} OR ${hasFact('NEW', 'author')})`),
    trigger('work_spore_delete', 'spores', 'DELETE', reconcile(key('OLD', 'author')), `OLD.author IS NOT NULL AND ${hasFact('OLD', 'author')}`),
    ...['INSERT', 'DELETE'].map(action => {
      const row = action === 'INSERT' ? 'NEW' : 'OLD';
      return trigger(`work_event_${action.toLowerCase()}`, 'agent_run_events', action, reconcile(key(row, 'run_id')), isWrite(row));
    }),
    ...(tasks !== LEGACY_TASKS ? [
      trigger('work_event_update', 'agent_run_events', 'UPDATE OF project_id,run_id,event_type,tool_name,payload',
        reconcile(`${key('OLD', 'run_id')} UNION ${key('NEW', 'run_id')}`), `(${isWrite('OLD')}) OR (${isWrite('NEW')})`),
    ] : []),
    ...(hasLineageOutput(tasks) ? [
      trigger('work_resolution_insert', 'resolution_events', 'INSERT', reconcile(key('NEW', 'author')), hasFact('NEW', 'author')),
      trigger('work_resolution_delete', 'resolution_events', 'DELETE', reconcile(key('OLD', 'author')), hasFact('OLD', 'author')),
      trigger('work_resolution_update', 'resolution_events', 'UPDATE OF project_id,author',
        reconcile(`${key('OLD', 'author')} UNION ${key('NEW', 'author')}`), `${hasFact('OLD', 'author')} OR ${hasFact('NEW', 'author')}`),
    ] : []),
  ];
}

function workTriggers(): Trigger[] {
  return [
    ...legacyWorkSourceTriggers(),
    trigger('work_fact_add', 'work_run_contribution', 'INSERT', [addFact('NEW')]),
    trigger('work_fact_remove', 'work_run_contribution', 'DELETE', removeFact('OLD')),
    trigger('work_fact_move', 'work_run_contribution', 'UPDATE', [...removeFact('OLD'), addFact('NEW')]),
    trigger('work_output_add', 'run_output_membership', 'INSERT', [addMembership('NEW')]),
    trigger('work_output_remove', 'run_output_membership', 'DELETE', removeMembership('OLD')),
    trigger('work_output_move', 'run_output_membership', 'UPDATE', [...removeMembership('OLD'), addMembership('NEW')]),
    trigger('work_window_add', 'work_window_sessions', 'INSERT', [countWindow('NEW', 1)]),
    trigger('work_window_remove', 'work_window_sessions', 'DELETE', [countWindow('OLD', -1), `DELETE FROM work_window_totals WHERE ${windowKey('OLD')} AND sessions<=0`]),
  ];
}

export function workSchemaStatements(): string[] {
  const project = `project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR})`;
  return [
    `CREATE TABLE IF NOT EXISTS work_run_contribution(${project},run_id TEXT NOT NULL,task TEXT NOT NULL,status TEXT NOT NULL,origin TEXT NOT NULL,
      day INTEGER NOT NULL,at INTEGER NOT NULL,tokens INTEGER,cost REAL,duration_ms INTEGER,no_cost INTEGER NOT NULL,produced INTEGER NOT NULL,
      spores INTEGER NOT NULL,sessions INTEGER NOT NULL,title_session TEXT,listed INTEGER NOT NULL,PRIMARY KEY(project_id,run_id)) WITHOUT ROWID`,
    'CREATE INDEX IF NOT EXISTS idx_work_run_latest ON work_run_contribution(project_id,task,at,run_id)',
    `CREATE INDEX IF NOT EXISTS idx_work_run_failed ON work_run_contribution(project_id,task,at,run_id) WHERE status='${runStatus.key.failed}' AND produced=0`,
    'CREATE INDEX IF NOT EXISTS idx_work_timeline_project ON work_run_contribution(project_id,at,run_id) WHERE listed=1',
    'CREATE INDEX IF NOT EXISTS idx_work_timeline ON work_run_contribution(at,project_id,run_id) WHERE listed=1',
    ...BOUNDS.map(([b, f]) => `CREATE INDEX IF NOT EXISTS idx_work_bound_${b} ON work_run_contribution(project_id,task,day,origin,${f}) WHERE status='${runStatus.key.completed}' AND ${f} IS NOT NULL`),
    `CREATE TABLE IF NOT EXISTS work_daily(${project},task TEXT NOT NULL,day INTEGER NOT NULL,status TEXT NOT NULL,origin TEXT NOT NULL,
      runs INTEGER NOT NULL,tokens INTEGER NOT NULL,cost REAL NOT NULL,cost_carry REAL NOT NULL,no_cost INTEGER NOT NULL,produced INTEGER NOT NULL,spores INTEGER NOT NULL,
      tokens_low INTEGER,tokens_high INTEGER,cost_low REAL,cost_high REAL,duration_low INTEGER,duration_high INTEGER,
      PRIMARY KEY(project_id,task,day,status,origin)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS run_output_membership(${project},task TEXT NOT NULL,session_id TEXT NOT NULL,run_id TEXT NOT NULL,day INTEGER NOT NULL,
      PRIMARY KEY(project_id,session_id,run_id)) WITHOUT ROWID`,
    'CREATE INDEX IF NOT EXISTS idx_run_output_run ON run_output_membership(project_id,run_id)',
    `CREATE TABLE IF NOT EXISTS work_window_sessions(${project},task TEXT NOT NULL,span_days INTEGER NOT NULL,end_day INTEGER NOT NULL,session_id TEXT NOT NULL,refs INTEGER NOT NULL,
      PRIMARY KEY(project_id,task,span_days,end_day,session_id)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS work_window_totals(${project},task TEXT NOT NULL,span_days INTEGER NOT NULL,end_day INTEGER NOT NULL,sessions INTEGER NOT NULL,
      PRIMARY KEY(project_id,task,span_days,end_day)) WITHOUT ROWID`,
    'CREATE INDEX IF NOT EXISTS idx_agent_runs_list ON agent_runs(project_id,COALESCE(queued_at,started_at),id)',
    'CREATE INDEX IF NOT EXISTS idx_agent_runs_list_task ON agent_runs(project_id,task,COALESCE(queued_at,started_at),id)',
    'CREATE INDEX IF NOT EXISTS idx_agent_runs_list_window ON agent_runs(project_id,task,COALESCE(completed_at,queued_at,started_at),id)',
    ...workTriggers().map(({ sql }) => sql),
    `INSERT INTO projection_catchup(projection,phase,done) SELECT '${WORK_HISTORY_PROJECTION}','${LEGACY_WORK_PHASE}',NOT EXISTS(SELECT 1 FROM agent_runs WHERE task IN ${quoted(LEGACY_TASKS)} AND NOT ${IN_FLIGHT_RUN_STATUSES}) ON CONFLICT DO NOTHING`,
  ];
}
