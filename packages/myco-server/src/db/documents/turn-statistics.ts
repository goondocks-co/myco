import type { RelationalStore } from '../../core/adapters.js';
import type { ToolState } from '../../content/tool-rollup.js';
import type { MycoActivity } from '@goondocks/myco-shared/myco-activity';
import type { TurnMycoActivity } from '../../content/turn-myco-activity.js';
import { TURN_MYCO_ACTIVITY_LIMIT } from '../../constants.js';
import { jsonPages } from '../json-pages.js';
import { ROLLUP_ACTIONS, ROLLUP_TOOLS, SESSION_OWNER } from '../document-tables.js';
import { read, readSet, rows, write, type Bound } from '../index.js';

/** A session's document generation: the key every turn statistic hangs from. */
export type DocumentKey = readonly [project: string, session: string, generation: number];

interface Entry { owner: string; kind: string; name: string; n: number; failed: number; at: number; text: string | null }
export interface StatisticsChange { id: string; state: ToolState; reset: boolean }

type Keyed = [project: string, session: string, generation: number, rows: string];

const ensureTotals = write<Keyed>({ name: 'turnStatistics.ensureTotals', sql:
  `INSERT OR IGNORE INTO session_turn_totals(project_id,session_id,generation,owner)
      SELECT ?1,?2,?3,value FROM json_each(?4)` });
const resetEntries = write<Keyed>({ name: 'turnStatistics.resetEntries', sql:
  `DELETE FROM session_turn_entries WHERE project_id=?1 AND session_id=?2 AND generation=?3
      AND owner IN (SELECT value FROM json_each(?4)) AND kind<>'myco_activity'` });
const removeErrors = write<Keyed>({ name: 'turnStatistics.removeErrors', sql:
  `DELETE FROM session_turn_entries WHERE project_id=?1 AND session_id=?2 AND generation=?3
    AND (owner,kind,name) IN (SELECT json_extract(value,'$.owner'),'error',json_extract(value,'$.id') FROM json_each(?4))` });
const upsertEntries = write<Keyed>({ name: 'turnStatistics.upsertEntries', sql:
  `INSERT INTO session_turn_entries(project_id,session_id,generation,owner,kind,name,n,failed,at,text)
      SELECT ?1,?2,?3,json_extract(value,'$.owner'),json_extract(value,'$.kind'),json_extract(value,'$.name'),
        json_extract(value,'$.n'),json_extract(value,'$.failed'),json_extract(value,'$.at'),json_extract(value,'$.text') FROM json_each(?4) WHERE true
      ON CONFLICT(project_id,session_id,generation,owner,kind,name) DO UPDATE SET
        n=CASE WHEN excluded.kind IN ('call','error') THEN excluded.n ELSE n+excluded.n END,
        failed=MAX(0,failed+excluded.failed),at=excluded.at,text=excluded.text` });
const dropEmptyEntries = write<Keyed>({ name: 'turnStatistics.dropEmptyEntries', sql:
  `DELETE FROM session_turn_entries WHERE project_id=?1 AND session_id=?2 AND generation=?3 AND (owner,kind,name) IN
      (SELECT json_extract(value,'$.owner'),json_extract(value,'$.kind'),json_extract(value,'$.name') FROM json_each(?4)) AND n<=0` });

const MATCH = `e.project_id=p.project_id AND e.session_id=p.session_id AND e.generation=p.generation AND e.owner=p.prompt_id`;
const top = (kind: string, fields: string, limit = ROLLUP_TOOLS) => `SELECT ${fields} FROM session_turn_entries e INDEXED BY idx_session_turn_entries_count
    WHERE ${MATCH} AND e.kind IN ('tool','myco') AND e.kind='${kind}' ORDER BY e.n DESC,e.name LIMIT ${limit}`;
const settleRollups = write<Keyed>({ name: 'turnStatistics.settleRollups', sql: `UPDATE session_prompts AS p SET
    files_named=(SELECT named FROM session_turn_totals t WHERE t.project_id=p.project_id AND t.session_id=p.session_id AND t.generation=p.generation AND t.owner=p.prompt_id),
    tool_rollup=json_object(
      'tools',json((SELECT json_group_array(json_object('name',name,'count',n)) FROM
        (SELECT name,n FROM (${top('tool', 'name,n')}) UNION ALL
         SELECT 'other',json_extract(p.tool_state,'$.total')-COALESCE((SELECT SUM(n) FROM (${top('tool', 'n')})),0)
         WHERE json_extract(p.tool_state,'$.total')>COALESCE((SELECT SUM(n) FROM (${top('tool', 'n')})),0)))),
      'myco',json((SELECT json_group_array(json_object('name',name,'count',n,'failed',failed)) FROM (${top('myco', 'name,n,failed', ROLLUP_ACTIONS)}))),
      'actions',json((SELECT json_group_array(json_object('name',name,'count',n,'failed',failed)) FROM (SELECT name,n,failed FROM session_turn_entries e
        WHERE ${MATCH} AND e.kind='action' ORDER BY e.n DESC,e.name LIMIT ${ROLLUP_ACTIONS}))),
      'told',json(COALESCE(json_extract(p.tool_state,'$.told'),'{}')),
      'firstError',(SELECT text FROM session_turn_entries e INDEXED BY idx_session_turn_entries_error
        WHERE ${MATCH} AND e.kind='error' ORDER BY e.at,e.name LIMIT 1),
      'filesEdited',(SELECT files FROM session_turn_totals t WHERE t.project_id=p.project_id AND t.session_id=p.session_id AND t.generation=p.generation AND t.owner=p.prompt_id),
      'lastRecordAt',json_extract(p.tool_state,'$.last'))
    WHERE p.project_id=?1 AND p.session_id=?2 AND p.generation=?3 AND p.prompt_id IN (SELECT value FROM json_each(?4))` });

/** Writes exact keyed contributions and bounded, indexed summaries in the document's transaction. */
export function turnStatisticsStatements(key: DocumentKey, changes: readonly StatisticsChange[], finished: readonly string[]): Bound[] {
  const [project, session, generation] = key;
  const keyed = (statement: typeof ensureTotals, page: readonly unknown[]) => statement.bind(project, session, generation, JSON.stringify(page));
  const statements: Bound[] = [];
  for (const page of jsonPages(changes.map(change => change.id))) statements.push(keyed(ensureTotals, page));
  for (const page of jsonPages(changes.filter(change => change.reset).map(change => change.id))) statements.push(keyed(resetEntries, page));
  const entries: Entry[] = [];
  const removed: { owner: string; id: string }[] = [];
  for (const { id: owner, state } of changes) {
    if (owner === SESSION_OWNER) {
      if (state.scripts !== 0) entries.push({ owner, kind: 'script', name: '', n: state.scripts, failed: 0, at: 0, text: null });
      for (const [name, n] of Object.entries(state.used)) entries.push({ owner, kind: 'used', name, n, failed: 0, at: 0, text: null });
    }
    for (const [kind, values] of [['tool', state.tools], ['file', state.files], ['named', state.named]] as const) {
      for (const [name, n] of values) entries.push({ owner, kind, name, n, failed: 0, at: 0, text: null });
    }
    for (const [kind, values] of [['myco', state.myco], ['action', state.actions]] as const) {
      for (const [name, n, failed] of values) entries.push({ owner, kind, name, n, failed, at: 0, text: null });
    }
    for (const [name, at, text] of state.errors) entries.push({ owner, kind: 'error', name, n: 1, failed: 0, at, text });
    for (const [name, call] of Object.entries(state.calls)) entries.push({ owner, kind: 'call', name, n: 1, failed: 0, at: 0, text: JSON.stringify({ ...call, files: undefined, edited: call.files.map(path => call.named.indexOf(path)) }) });
    for (const id of new Set(state.removedErrors)) removed.push({ owner, id });
  }
  for (const page of jsonPages(removed)) statements.push(keyed(removeErrors, page));
  for (const page of jsonPages(entries)) statements.push(keyed(upsertEntries, page), keyed(dropEmptyEntries, page));
  for (const page of jsonPages(finished)) statements.push(keyed(settleRollups, page));
  return statements;
}

interface CallEntry { name: string; text: string }
const heldCalls = read<Keyed, CallEntry>({ name: 'turnStatistics.heldCalls', sql:
  `SELECT e.name,e.text FROM json_each(?4) j CROSS JOIN session_turn_entries e
      ON e.project_id=?1 AND e.session_id=?2 AND e.generation=?3 AND e.owner=json_extract(j.value,'$.owner') AND e.kind='call' AND e.name=json_extract(j.value,'$.id')` });

/** Reads only metadata for calls in the held page window or changed record set. */
export async function heldToolCalls(db: RelationalStore, key: DocumentKey, records: readonly { owner: string; id: string }[]): Promise<ToolState['calls']> {
  const calls: ToolState['calls'] = {};
  const [project, session, generation] = key;
  for (const page of jsonPages(records)) {
    const [rows] = await readSet(db, heldCalls.bind(project, session, generation, JSON.stringify(page)));
    for (const row of rows) Object.defineProperty(calls, row.name, { value: (() => { const call = JSON.parse(row.text) as Omit<ToolState['calls'][string], 'files'> & { edited: number[] }; return { ...call, files: call.edited.map(at => call.named[at]!) }; })(), enumerable: true, writable: true, configurable: true });
  }
  return calls;
}

export interface MycoActivityEntry { owner: string; id: string; activity: MycoActivity }

// The unnamed entry counts every observed call. The named entries keep their first assigned ordinal.
const appendMycoActivity = write<Keyed>({ name: 'turnStatistics.appendMycoActivity', sql: `
  WITH incoming AS (
    SELECT key AS position, json_extract(value,'$.owner') AS owner, json_extract(value,'$.id') AS id,
      json_extract(value,'$.activity') AS activity FROM json_each(?4)
  ), numbered AS MATERIALIZED (
    SELECT i.*, COALESCE(t.n,0) + ROW_NUMBER() OVER (PARTITION BY i.owner ORDER BY i.position) AS ordinal
    FROM incoming i LEFT JOIN session_turn_entries t
      ON t.project_id=?1 AND t.session_id=?2 AND t.generation=?3 AND t.owner=i.owner AND t.kind='myco_activity' AND t.name=''
  )
  INSERT INTO session_turn_entries(project_id,session_id,generation,owner,kind,name,n,failed,at,text)
  SELECT ?1,?2,?3,owner,'myco_activity',id,ordinal,0,0,activity FROM numbered WHERE ordinal<=${TURN_MYCO_ACTIVITY_LIMIT}
  UNION ALL
  SELECT ?1,?2,?3,owner,'myco_activity','',MAX(ordinal),0,0,NULL FROM numbered GROUP BY owner
  ON CONFLICT(project_id,session_id,generation,owner,kind,name) DO UPDATE SET n=excluded.n WHERE excluded.name=''` });

export function turnMycoActivityStatements(key: DocumentKey, entries: readonly MycoActivityEntry[]): Bound[] {
  return jsonPages(entries).map(page => appendMycoActivity.bind(...key, JSON.stringify(page)));
}

const mycoActivity = read<[...DocumentKey, owner: string], { name: string; n: number; text: string | null }>({ name: 'turnStatistics.mycoActivity', sql: `
  SELECT name,n,text FROM session_turn_entries
  WHERE project_id=?1 AND session_id=?2 AND generation=?3 AND owner=?4 AND kind='myco_activity' ORDER BY n` });

export async function readTurnMycoActivity(db: RelationalStore, key: DocumentKey, owner: string): Promise<TurnMycoActivity> {
  const entries = await rows(db, mycoActivity.bind(...key, owner));
  const calls: TurnMycoActivity['calls'] = [];
  let total = 0;
  for (const entry of entries) {
    if (entry.name === '') total = entry.n;
    else calls.push({ ...JSON.parse(entry.text!) as MycoActivity, ordinal: entry.n });
  }
  return { calls, overflow: total - calls.length };
}
