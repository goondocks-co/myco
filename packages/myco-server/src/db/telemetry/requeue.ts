import type { RelationalStore } from '../../core/adapters.js';
import { TELEMETRY_REQUEUE_PAGE } from '../../core/telemetry-policy.js';
import { commit, read, rows, write } from '../index.js';
import { readSlotted, slottedRead } from '../slotted-read.js';

interface RequeueRow {
  key_id: string;
  project_id: string;
  revision: number;
  cursor_session: string;
  cursor_trace: string;
  revoked_at: number | null;
}
/** Queues every live key once for its whole history, where `condition` holds. */
export const requeueEveryLiveKey = (condition: string) => [
  write<[]>({ name: 'telemetryRequeue.everyKeyMarked', sql: `UPDATE telemetry_totals SET source_revision=source_revision+1,work_due=0 WHERE id=1 AND ${condition}
    AND EXISTS (SELECT 1 FROM telemetry_keys INDEXED BY idx_telemetry_live_key WHERE revoked_at IS NULL)` }),
  write<[]>({ name: 'telemetryRequeue.everyKey', sql: `INSERT INTO telemetry_requeue(key_id,project_id,revision,cursor_session,cursor_trace)
    SELECT id,'',(SELECT source_revision FROM telemetry_totals WHERE id=1),'','' FROM telemetry_keys INDEXED BY idx_telemetry_live_key
    WHERE revoked_at IS NULL AND ${condition}
    ON CONFLICT(key_id,project_id) DO UPDATE SET revision=excluded.revision,cursor_session='',cursor_trace=''` }),
] as const;
interface ProjectPageRow {
  session_id: string;
  trace_id: string;
  here: number;
}
const next = read<[], RequeueRow>({
  name: 'telemetryRequeue.next',
  sql: `SELECT r.key_id,r.project_id,r.revision,r.cursor_session,r.cursor_trace,k.revoked_at
    FROM telemetry_requeue r LEFT JOIN telemetry_keys k ON k.id=r.key_id
    ORDER BY r.key_id,r.project_id LIMIT 1`,
});
const allPage = slottedRead<{ trace_id: string }>(
  'telemetryRequeue.allPage',
  `SELECT trace_id FROM telemetry_trace_keys INDEXED BY idx_telemetry_trace_keys_key
    WHERE key_id={key} AND trace_id>{after} ORDER BY trace_id LIMIT {limit}`,
);
const projectPage = slottedRead<ProjectPageRow>(
  'telemetryRequeue.projectPage',
  `SELECT d.session_id,d.trace_id,EXISTS (SELECT 1 FROM sessions s WHERE s.project_id={project} AND s.session_id=d.session_id) AS here
    FROM telemetry_dependency_ids d INDEXED BY idx_telemetry_dependency_key_session
    WHERE d.key_id={key} AND (d.session_id,d.trace_id)>({afterSession},{afterTrace})
    ORDER BY d.session_id,d.trace_id LIMIT {limit}`,
);
const mark = write<[key: string, traces: string]>({
  name: 'telemetryRequeue.mark',
  sql: `UPDATE telemetry_trace_keys
    SET next_check=CASE WHEN next_check=0 THEN 0 ELSE 1 END,revision=revision+1
    WHERE key_id=?1 AND trace_id IN (SELECT value FROM json_each(?2)) AND spans>0`,
});
const advance = write<[key: string, project: string, revision: number, cursorSession: string, cursorTrace: string]>({
  name: 'telemetryRequeue.advance',
  sql: 'UPDATE telemetry_requeue SET cursor_session=?4,cursor_trace=?5 WHERE key_id=?1 AND project_id=?2 AND revision=?3',
});
const end = write<[key: string, project: string, revision: number]>({
  name: 'telemetryRequeue.end',
  sql: 'DELETE FROM telemetry_requeue WHERE key_id=?1 AND project_id=?2 AND revision=?3',
});

/**
 * Marks one bounded page of retained traces due for a key whose creator scope changed or upgraded. A change to one Project
 * walks the sessions the key's own reports name, so its cost follows those reports and never the Project's sessions.
 */
export async function drainTelemetryRequeue(db: RelationalStore): Promise<number> {
  const row = (await rows(db, next.bind()))[0];
  if (row === undefined) return 0;
  if (row.revoked_at !== null) {
    await commit(db, end.bind(row.key_id, row.project_id, row.revision));
    return 0;
  }
  if (row.project_id === '') {
    const found = await readSlotted(db, allPage, {
      key: row.key_id,
      after: row.cursor_trace,
      limit: TELEMETRY_REQUEUE_PAGE + 1,
    });
    const more = found.length > TELEMETRY_REQUEUE_PAGE;
    const batch = more ? found.slice(0, TELEMETRY_REQUEUE_PAGE) : found;
    await commit(
      db,
      ...(batch.length > 0 ? [mark.bind(row.key_id, JSON.stringify(batch.map((entry) => entry.trace_id)))] : []),
      more
        ? advance.bind(row.key_id, row.project_id, row.revision, '', batch.at(-1)!.trace_id)
        : end.bind(row.key_id, row.project_id, row.revision),
    );
    return batch.length;
  }
  const found = await readSlotted(db, projectPage, {
    key: row.key_id,
    project: row.project_id,
    afterSession: row.cursor_session,
    afterTrace: row.cursor_trace,
    limit: TELEMETRY_REQUEUE_PAGE + 1,
  });
  const batch = found.slice(0, TELEMETRY_REQUEUE_PAGE);
  const last = batch.at(-1);
  const traces = [...new Set(batch.filter((entry) => entry.here === 1).map((entry) => entry.trace_id))];
  await commit(
    db,
    ...(traces.length > 0 ? [mark.bind(row.key_id, JSON.stringify(traces))] : []),
    last !== undefined && found.length > batch.length
      ? advance.bind(row.key_id, row.project_id, row.revision, last.session_id, last.trace_id)
      : end.bind(row.key_id, row.project_id, row.revision),
  );
  return traces.length;
}
