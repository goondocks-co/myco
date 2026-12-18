import { retiringPlansSql } from './retirement.js';
import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects, ProjectKey } from '../../read/scope.js';
import { admittedStatement, bindNamed } from '../auth/admitted-page.js';
import { admittedProjectsBinds } from '../auth/visibility.js';
import { readSet, write } from '../index.js';
import { PROJECT_ID_GRAMMAR } from '../project-id.js';
import type { CountAnswer } from '../spores/counts.js';
import { changed, jsonKeys, trigger } from '../ddl.js';
import type { CatchupFamily } from '../projections/family.js';

/**
 * Plan totals by status, maintained on write and never recounted. Each plan contributes one `plan_count_facts` row,
 * re-derived from the plan whenever a trigger or a catch-up page names its key; triggers on the fact move
 * `plan_counts` by `-old +new`.
 */
const PLAN_COUNT_PROJECTION = 'plan_counts';
const PLAN_COUNT_PHASE = 'plans';

/** Re-derive the facts of the plan keys `keys` (columns `project_id,plan_key`): a key whose plan is gone loses its fact. */
function reconcilePlanFacts(keys: string): string[] {
  return [
    `DELETE FROM plan_count_facts WHERE (project_id,plan_key) IN (SELECT project_id,plan_key FROM (${keys}))
      AND NOT EXISTS (SELECT 1 FROM plans p WHERE p.project_id=plan_count_facts.project_id AND p.plan_key=plan_count_facts.plan_key)`,
    `INSERT INTO plan_count_facts(project_id,plan_key,status)
      SELECT p.project_id,p.plan_key,p.status FROM (${keys}) key JOIN plans p ON p.project_id=key.project_id AND p.plan_key=key.plan_key WHERE 1
      ON CONFLICT(project_id,plan_key) DO UPDATE SET status=excluded.status WHERE plan_count_facts.status IS NOT excluded.status`,
  ];
}

const PAGE_KEYS = jsonKeys(['project_id', 'plan_key']);

/** One catch-up page: the keys' facts re-derived inside the caller's commit. */
export const PLAN_COUNT_CATCHUP = {
  projection: PLAN_COUNT_PROJECTION,
  phases: { [PLAN_COUNT_PHASE]: { source: { table: 'plans', columns: ['project_id', 'plan_key'] },
    reconcile: reconcilePlanFacts(PAGE_KEYS).map((sql, i) => write<[string]>({ name: `planCounts.page${i}`, sql })) } },
} as const satisfies CatchupFamily;

/** The derived tables, their triggers and the catch-up seed, as one schema step freezes them. */
export function planCountSchemaStatements(): string[] {
  const rowKey = (row: string) => `SELECT ${row}.project_id AS project_id,${row}.plan_key AS plan_key`;
  const watched = ['project_id', 'plan_key', 'status'];
  const bump = (row: string, delta: 1 | -1) => `INSERT INTO plan_counts(project_id,status,n) VALUES(${row}.project_id,${row}.status,${delta})
      ON CONFLICT(project_id,status) DO UPDATE SET n=n${delta === 1 ? '+1' : '-1'}`;
  return [
    `CREATE TABLE IF NOT EXISTS plan_count_facts(project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),plan_key TEXT NOT NULL,status TEXT NOT NULL,
      PRIMARY KEY(project_id,plan_key)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS plan_counts(project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),status TEXT NOT NULL,n INTEGER NOT NULL,
      PRIMARY KEY(project_id,status)) WITHOUT ROWID`,
    trigger('plan_count_insert', 'plans', 'INSERT', reconcilePlanFacts(rowKey('NEW'))).sql,
    trigger('plan_count_update', 'plans', `UPDATE OF ${watched.join(',')}`, [...reconcilePlanFacts(rowKey('OLD')), ...reconcilePlanFacts(rowKey('NEW'))], changed(watched)).sql,
    trigger('plan_count_delete', 'plans', 'DELETE', reconcilePlanFacts(rowKey('OLD'))).sql,
    trigger('plan_count_fact_insert', 'plan_count_facts', 'INSERT', [bump('NEW', 1)]).sql,
    trigger('plan_count_fact_update', 'plan_count_facts', 'UPDATE OF status', [bump('OLD', -1), bump('NEW', 1)], 'OLD.status IS NOT NEW.status').sql,
    trigger('plan_count_fact_delete', 'plan_count_facts', 'DELETE', [bump('OLD', -1)]).sql,
    `INSERT INTO projection_catchup(projection,phase,done) SELECT '${PLAN_COUNT_PROJECTION}','${PLAN_COUNT_PHASE}',NOT EXISTS(SELECT 1 FROM plans)`,
  ];
}

/** Whether the caller named its Projects: a named set waits while any of them retires plans; an implicit one leaves those Projects out. */
const NAMED = 'json_array_length({named})>0';
const retiring = retiringPlansSql('j.project_id=v.project_id');
const ready = admittedStatement<{ done: number }>('planCounts.ready', `SELECT done AND NOT (${NAMED} AND EXISTS(SELECT 1 FROM v WHERE ${retiring})) AS done
  FROM projection_catchup WHERE projection='${PLAN_COUNT_PROJECTION}' AND phase='${PLAN_COUNT_PHASE}'`);
const byStatus = admittedStatement<{ status: string; n: number }>('planCounts.byStatus', `SELECT c.status,SUM(c.n) AS n
  FROM v CROSS JOIN plan_counts c ON c.project_id=v.project_id WHERE ${NAMED} OR NOT ${retiring}
  GROUP BY c.status HAVING SUM(c.n)<>0 ORDER BY c.status`);

/**
 * How many plans of each status the admitted Projects hold, from the counters. The total over named Projects is
 * `building` while any of them retires plans; over every Project the caller may see, a retiring Project is left out.
 */
export async function planStatusTotals(db: RelationalStore, admitted: AdmittedProjects | ProjectKey): Promise<CountAnswer<Record<string, number>>> {
  const binds = admittedProjectsBinds(admitted);
  const [held, rows] = await readSet(db, bindNamed(ready, binds), bindNamed(byStatus, binds));
  if (held[0]?.done !== 1) return { state: 'building' };
  return { state: 'ready', value: Object.fromEntries(rows.map(r => [r.status, Number(r.n)])) };
}
