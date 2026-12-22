/**
 * The raw event archive's cursor and the statements that move a hot event body to its archived representation. Every page
 * commits its source changes with the cursor advance, and each advance holds only while the cursor is exactly as read.
 */
import type { RelationalStore } from '../../core/adapters.js';
import { effectiveRawOwnerSql } from '../raw/claims.js';
import { commit, write, type Bound } from '../index.js';
import { learningHoldsSql } from '../learning/hold.js';
import { contentGuard } from './content-guard.js';

type Guard = { sql: string; params: readonly unknown[] };

export interface RawEventPosition { cursor_received: number; cursor_rowid: number }

const RAW_EVENT_STATE_HELD = `EXISTS (SELECT 1 FROM raw_event_archive_state WHERE id=1
  AND cursor_received=? AND cursor_rowid=? AND revision=?)`;
const advanceRawEvents = write<[received: number, rowid: number, heldReceived: number, heldRowid: number, heldRevision: number], { revision: number }>({
  name: 'rawArchive.advanceEvents', sql:
  `UPDATE raw_event_archive_state SET cursor_received=?1,cursor_rowid=?2,revision=revision+1
        WHERE id=1 AND cursor_received=?3 AND cursor_rowid=?4 AND revision=?5 RETURNING revision` });

/**
 * The event cursor moves to `last` (or back to the start) with `writes`, while the cursor is as read and, where `policy`
 * is given, the retention policy is as observed; false when the cursor moved.
 */
export async function commitRawEventPage(db: RelationalStore, held: RawEventPosition & { revision: number },
  last: { received_at: number; source_rowid: number } | null, writes: readonly Bound<never, 'write'>[], policy: Guard | null): Promise<boolean> {
  const params = [held.cursor_received, held.cursor_rowid, held.revision] as const;
  const results = await commit(db,
    ...contentGuard(policy === null ? RAW_EVENT_STATE_HELD : `${RAW_EVENT_STATE_HELD} AND ${policy.sql}`, policy === null ? params : [...params, ...policy.params]),
    ...writes,
    advanceRawEvents.bind(last?.received_at ?? -1, last?.source_rowid ?? -1, ...params));
  return results.at(-1)?.results.length === 1;
}

const SOURCES_DUE = `NOT EXISTS (SELECT 1 FROM json_each(?) j LEFT JOIN events e
    ON e.project_id=json_extract(j.value,'$.project_id') AND e.event_id=json_extract(j.value,'$.event_id')
    LEFT JOIN raw_credentials c ON c.token_id=e.token_id
    WHERE e.event_id IS NULL OR e.session_id<>json_extract(j.value,'$.session_id')
      OR e.token_id<>json_extract(j.value,'$.token_id')
      OR COALESCE(e.raw_revision,0)<>json_extract(j.value,'$.raw_revision')
      OR e.received_at<>json_extract(j.value,'$.received_at') OR e.received_at>?
      OR e.payload_format<>'inline' OR c.provenance IS NOT json_extract(j.value,'$.raw_provenance')
      OR ${effectiveRawOwnerSql('c.owner_member_id', 'c.provenance', 'e.raw_revision')}
        IS NOT json_extract(j.value,'$.raw_owner'))`;
const SOURCES_UNHELD = `NOT EXISTS (SELECT 1 FROM json_each(?) j
      WHERE ${learningHoldsSql("json_extract(j.value,'$.project_id')", "json_extract(j.value,'$.session_id')")})`;

/** The selected raw events are still unheld by learning, and still the inline revisions read, received by `cutoff`. */
export function rawEventsStillDue(identities: string, cutoff: number): Bound<never, 'write'>[] {
  return [...contentGuard(SOURCES_UNHELD, [identities]), ...contentGuard(SOURCES_DUE, [identities, cutoff])];
}
