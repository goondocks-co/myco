import { jsonKeys } from '../ddl.js';
import { write } from '../index.js';
import type { CatchupFamily } from '../projections/family.js';

export const SESSION_FAILURE_TOTALS_PHASE = 'sessionFailureTotals';
const projection = 'reported_tool_failures';
const documentKey = ['project_id', 'session_id', 'generation'] as const;
const sessionColumns = ['project_id', 'session_id'] as const;
const sessionPageSize = 16;

const keys = (row: string, names: readonly string[]) => `(${names.map(name => `${row}.${name}`).join(',')})`;

/**
 * A session's failure count is the sum of its turns'. Stored sessions whose count drifted from that (it once included
 * calls outside any turn) are brought back to the sum. Turn counts are not rewritten: a stored turn keeps what it recorded.
 */
const reconcileSessionTotals = write<[keys: string]>({ name: 'reportedToolFailures.sessionTotals', sql: `WITH totals AS MATERIALIZED (
    SELECT d.project_id,d.session_id,d.generation,COALESCE((SELECT SUM(p.failed_tools)
      FROM session_prompts p INDEXED BY idx_session_prompts_failed
      WHERE ${keys('p', documentKey)}=${keys('d', documentKey)} AND p.turn_key=p.prompt_id AND p.failed_tools>0),0) AS failed
    FROM (${jsonKeys(sessionColumns)}) k CROSS JOIN session_documents d ON ${keys('d', sessionColumns)}=${keys('k', sessionColumns)}
    WHERE d.state='live'
  )
  UPDATE session_documents AS d SET failed_tools=t.failed
  FROM totals t WHERE ${keys('d', documentKey)}=${keys('t', documentKey)} AND d.failed_tools<>t.failed` });

const seed = write<[phase: string]>({ name: 'reportedToolFailures.seed', sql: `INSERT INTO projection_catchup(projection,phase,done)
  SELECT '${projection}',?1,NOT EXISTS(SELECT 1 FROM session_documents)
  ON CONFLICT DO NOTHING` });
export const seedSessionFailureTotals = () => seed.bind(SESSION_FAILURE_TOTALS_PHASE);

export const REPORTED_FAILURES_CATCHUP = {
  projection,
  phases: {
    [SESSION_FAILURE_TOTALS_PHASE]: {
      source: { table: 'session_documents', columns: sessionColumns, unique: true, pageSize: sessionPageSize },
      reconcile: [reconcileSessionTotals],
    },
  },
} as const satisfies CatchupFamily;
