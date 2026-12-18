import type { RelationalStore } from '../../core/adapters.js';
import { TELEMETRY_REQUEUE_PAGE, TELEMETRY_REQUEUE_SESSION_PAGE } from '../../core/telemetry-policy.js';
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
interface ProjectPageRow {
  session_id: string;
  trace_id: string;
  sentinel: number;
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
  `WITH window AS (
      SELECT s.session_id, ROW_NUMBER() OVER (ORDER BY s.session_id) AS pos
      FROM sessions s
      WHERE s.project_id={project} AND s.session_id>={afterSession}
      ORDER BY s.session_id
      LIMIT {sessionLimit}
    ),
    bounds AS MATERIALIZED (
      SELECT
        MAX(CASE WHEN pos<{sessionLimit} THEN session_id END) AS max_session,
        MAX(CASE WHEN pos={sessionLimit} THEN session_id END) AS next_session
      FROM window
    ),
    matched AS (
      SELECT s.session_id, d.trace_id
      FROM sessions s
      CROSS JOIN telemetry_dependency_ids d INDEXED BY idx_telemetry_dependency_key_session
        ON d.key_id={key} AND d.session_id=s.session_id
          AND d.trace_id>CASE WHEN s.session_id={afterSession} THEN {afterTrace} ELSE '' END
      WHERE s.project_id={project}
        AND s.session_id>={afterSession}
        AND s.session_id<=(SELECT max_session FROM bounds)
      ORDER BY s.session_id, d.trace_id
      LIMIT {traceLimit}
    )
    SELECT session_id, trace_id, 0 AS sentinel FROM matched
    UNION ALL
    SELECT next_session, '', 1 AS sentinel FROM bounds WHERE next_session IS NOT NULL`,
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

/** Marks one bounded page of retained traces due for a key whose creator scope changed or upgraded. */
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
    sessionLimit: TELEMETRY_REQUEUE_SESSION_PAGE + 1,
    traceLimit: TELEMETRY_REQUEUE_PAGE + 1,
  });
  const matches = found.filter((entry) => entry.sentinel === 0);
  const nextSession = found.find((entry) => entry.sentinel === 1)?.session_id ?? null;
  const moreMatches = matches.length > TELEMETRY_REQUEUE_PAGE;
  const batch = moreMatches ? matches.slice(0, TELEMETRY_REQUEUE_PAGE) : matches;
  const uniqueTraces = [...new Set(batch.map((entry) => entry.trace_id))];
  const finish = moreMatches
    ? advance.bind(row.key_id, row.project_id, row.revision, batch.at(-1)!.session_id, batch.at(-1)!.trace_id)
    : nextSession !== null
      ? advance.bind(row.key_id, row.project_id, row.revision, nextSession, '')
      : end.bind(row.key_id, row.project_id, row.revision);
  await commit(
    db,
    ...(uniqueTraces.length > 0 ? [mark.bind(row.key_id, JSON.stringify(uniqueTraces))] : []),
    finish,
  );
  return uniqueTraces.length;
}
