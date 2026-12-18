import { personMemberSql } from '../../auth/member-kind.js';
import type { RelationalStore } from '../../core/adapters.js';
import { commit, read, readSet, rows, write } from '../index.js';
import { bindSlotted, slottedRead } from '../slotted-read.js';
import { settleTelemetryTrace, type Resolution, type TraceRef } from './matching.js';

const ids = write<[trace: string, key: string, ids: string]>({
  name: 'telemetryWaits.ids',
  sql: `INSERT OR IGNORE INTO telemetry_dependency_ids(trace_id,key_id,session_id) SELECT ?1,?2,value FROM json_each(?3)`,
});
const clearIds = write<[trace: string, key: string, ids: string]>({
  name: 'telemetryWaits.clearIds',
  sql: 'DELETE FROM telemetry_dependency_ids WHERE trace_id=?1 AND key_id=?2 AND session_id NOT IN(SELECT value FROM json_each(?3))',
});
const epoch = read<[], { revision: number }>({
  name: 'telemetryWaits.epoch',
  sql: 'SELECT source_revision AS revision FROM telemetry_totals WHERE id=1',
});
const creatorAuthority = slottedRead<{ creator_live: number; creator_revision: number | null }>(
  'telemetryWaits.creatorAuthority',
  `SELECT (creator.id IS NOT NULL AND creator.revoked_at IS NULL AND ${personMemberSql('creator.id')}) AS creator_live,
    creator.membership_revision AS creator_revision
  FROM telemetry_keys k
  LEFT JOIN members creator ON creator.id=k.created_by
  WHERE k.id={key} AND k.revoked_at IS NULL`,
);
async function watchTelemetryTrace(
  db: RelationalStore,
  trace: TraceRef,
  dependencies: { ids: readonly string[] },
): Promise<{ epoch: number; creatorLive: 0 | 1; creatorRevision: number | null } | null> {
  const named = JSON.stringify(dependencies.ids);
  await commit(
    db,
    clearIds.bind(trace.trace_id, trace.key_id, named),
    ids.bind(trace.trace_id, trace.key_id, named),
  );
  const [epochs, authorities] = await readSet(db, epoch.bind(), bindSlotted(creatorAuthority, { key: trace.key_id }));
  const authority = authorities[0];
  if (authority === undefined) return null;
  return {
    epoch: epochs[0]!.revision,
    creatorLive: authority.creator_live === 1 ? 1 : 0,
    creatorRevision: authority.creator_revision,
  };
}
const snapshot = read<[trace: string, key: string], TraceRef>({
  name: 'telemetryWaits.snapshot',
  sql: `SELECT t.trace_id,t.received_at,t.last_received_at,t.revision,q.key_id,q.revision AS work_revision FROM telemetry_traces t JOIN telemetry_trace_keys q ON q.trace_id=t.trace_id AND q.key_id=t.key_id WHERE t.trace_id=?1 AND q.key_id=?2`,
});
export const telemetryTraceSnapshot = async (
  db: RelationalStore,
  trace: TraceRef,
): Promise<TraceRef | undefined> => (await rows(db, snapshot.bind(trace.trace_id, trace.key_id)))[0];

/** Registers dependencies before reading them and fences settlement against the source and creator versions. */
export async function withTelemetryInputs(
  db: RelationalStore,
  options: {
    trace: TraceRef;
    now: number;
    dependencies: { ids: readonly string[] };
  },
  derive: () => Promise<{ resolutions: Resolution[]; pending: boolean }>,
): Promise<number> {
  const watched = await watchTelemetryTrace(db, options.trace, options.dependencies);
  if (watched === null) return 0;
  const result = await derive();
  const known = new Set(options.dependencies.ids);
  const extra = result.resolutions.flatMap((row) =>
    [row.session_id, ...(row.parent_session_id === null ? [] : [row.parent_session_id])].filter((id) => !known.has(id)),
  );
  if (extra.length > 0) {
    await watchTelemetryTrace(db, options.trace, { ...options.dependencies, ids: [...known, ...new Set(extra)] });
  }
  await settleTelemetryTrace(db, options.trace, result.resolutions, {
    now: options.now,
    epoch: watched.epoch,
    creatorLive: watched.creatorLive,
    creatorRevision: watched.creatorRevision,
    pending: result.pending,
  });
  return result.resolutions.length;
}
