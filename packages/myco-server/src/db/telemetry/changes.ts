import type { RelationalStore } from '../../core/adapters.js';
import { TELEMETRY_TRACE_PAGE } from '../../core/telemetry-policy.js';
import { commit, read, rows, write } from '../index.js';
import { readSlotted, slottedRead } from '../slotted-read.js';
import { eligibleKeysForProjectSql } from './authority.js';

interface Change {
  project_id: string;
  session_id: string;
  revision: number;
  cursor_trace: string;
  cursor_key: string;
}
const next = read<[], Change>({
  name: 'telemetryChanges.next',
  sql: 'SELECT * FROM telemetry_session_changes LIMIT 1',
});
const page = slottedRead<{ trace_id: string; key_id: string }>(
  'telemetryChanges.page',
  `WITH eligible_keys AS MATERIALIZED (
    ${eligibleKeysForProjectSql('{project}', ' AND k.id>={cursorKey}')}
    ORDER BY k.id
  )
  SELECT j.value AS trace_id, ek.key_id
  FROM eligible_keys ek
  CROSS JOIN json_each((
    SELECT json_group_array(trace_id) FROM (
      SELECT d.trace_id
      FROM telemetry_dependency_ids d INDEXED BY idx_telemetry_dependency_key_session
      WHERE d.key_id=ek.key_id AND d.session_id={session}
        AND d.trace_id>CASE WHEN ek.key_id={cursorKey} THEN {cursorTrace} ELSE '' END
      ORDER BY d.trace_id
      LIMIT {limit}
    )
  )) j
  ORDER BY ek.key_id, j.value
  LIMIT {limit}`,
);
const mark = write<[pairs: string]>({
  name: 'telemetryChanges.mark',
  sql: `UPDATE telemetry_trace_keys SET next_check=0,revision=revision+1
 WHERE (trace_id,key_id) IN (SELECT json_extract(value,'$.trace_id'),json_extract(value,'$.key_id') FROM json_each(?1))`,
});
const advance = write<[project: string, session: string, revision: number, trace: string, key: string]>({
  name: 'telemetryChanges.advance',
  sql: 'UPDATE telemetry_session_changes SET cursor_trace=?4,cursor_key=?5 WHERE project_id=?1 AND session_id=?2 AND revision=?3',
});
const end = write<[project: string, session: string, revision: number]>({
  name: 'telemetryChanges.end',
  sql: 'DELETE FROM telemetry_session_changes WHERE project_id=?1 AND session_id=?2 AND revision=?3',
});
export async function notifyTelemetrySessions(db: RelationalStore): Promise<void> {
  const change = (await rows(db, next.bind()))[0];
  if (change === undefined) return;
  const found = await readSlotted(db, page, {
    project: change.project_id,
    session: change.session_id,
    cursorKey: change.cursor_key,
    cursorTrace: change.cursor_trace,
    limit: TELEMETRY_TRACE_PAGE,
  });
  const last = found.at(-1);
  await commit(
    db,
    ...(found.length > 0 ? [mark.bind(JSON.stringify(found))] : []),
    found.length < TELEMETRY_TRACE_PAGE
      ? end.bind(change.project_id, change.session_id, change.revision)
      : advance.bind(change.project_id, change.session_id, change.revision, last!.trace_id, last!.key_id),
  );
}
export const telemetrySessionChangesDue = async (db: RelationalStore): Promise<boolean> =>
  (await rows(db, next.bind())).length > 0;
