import type { RelationalStore } from '../../core/adapters.js';
import { learningHoldsSql } from '../learning/hold.js';
import { effectiveRawOwnerSql } from '../raw/claims.js';
import { first, read, rows } from '../index.js';

/**
 * Hot event bodies due for the archive, read in age order through their due index: a page
 * is the same cost however many hot rows exist or how many of them are not due yet.
 */
export interface RawEventCursor { cursor_received: number; cursor_rowid: number; revision: number }
export interface DueRawEvent {
  source_rowid: number; project_id: string; event_id: string; session_id: string; token_id: string;
  raw_revision: number; raw_owner: string | null; raw_provenance: string | null;
  created_at: number; received_at: number; held: number;
}

/**
 * Whether the archive passes a session's raw source by: learning still holds it, or its deletion job is draining it and
 * a new bundle would land in tables the job has already emptied.
 */
const archiveWaitsSql = (project: string, session: string): string =>
  `(${learningHoldsSql(project, session)} OR EXISTS (SELECT 1 FROM session_tombstones WHERE project_id=${project} AND session_id=${session}))`;

const IDENTITY = `e.rowid AS source_rowid,e.project_id,e.event_id,e.session_id,e.token_id,COALESCE(e.raw_revision,0) AS raw_revision,
  c.provenance AS raw_provenance,${effectiveRawOwnerSql('c.owner_member_id', 'c.provenance', 'e.raw_revision')} AS raw_owner,e.created_at,e.received_at`;

const cursor = read<[], RawEventCursor>({ name: 'storage.rawEventArchiveCursor', sql:
  'SELECT cursor_received,cursor_rowid,revision FROM raw_event_archive_state WHERE id=1' });
export const rawEventArchiveCursor = (db: RelationalStore) => first(db, cursor.bind());

/** Equal receipts seek by rowid, and the remaining window starts at the next receipt. */
const due = read<[cutoff: number, afterReceived: number, afterRowid: number, limit: number], DueRawEvent>({ name: 'storage.rawEventDuePage', sql:
  `WITH same_receipt AS MATERIALIZED (
      SELECT rowid AS rid FROM events INDEXED BY idx_events_hot_received
        WHERE payload_format='inline' AND received_at=?2 AND ?2<=?1 AND rowid>?3 ORDER BY rowid LIMIT ?4
    ), later_receipts AS MATERIALIZED (
      SELECT rowid AS rid FROM events INDEXED BY idx_events_hot_received
        WHERE payload_format='inline' AND received_at>?2 AND received_at<=?1 ORDER BY received_at,rowid
        LIMIT (?4-(SELECT COUNT(*) FROM same_receipt))
    ), page AS (SELECT rid FROM same_receipt UNION ALL SELECT rid FROM later_receipts)
    SELECT ${IDENTITY},CASE WHEN ${archiveWaitsSql('e.project_id', 'e.session_id')} THEN 1 ELSE 0 END AS held
    FROM page CROSS JOIN events e ON e.rowid=page.rid LEFT JOIN raw_credentials c ON c.token_id=e.token_id
    ORDER BY e.received_at,e.rowid` });
/** The next page of hot events past the cursor, oldest first, each with whether the archive waits on its session. */
export const dueRawEvents = (db: RelationalStore, position: Pick<RawEventCursor, 'cursor_received' | 'cursor_rowid'>, cutoff: number, limit: number) =>
  rows(db, due.bind(cutoff, position.cursor_received, position.cursor_rowid, limit));

const neighbours = read<[project: string, session: string, createdAt: number, rowid: number, span: number, cutoff: number], DueRawEvent>({ name: 'storage.rawEventSessionDue', sql:
  `SELECT ${IDENTITY},0 AS held
    FROM (SELECT rowid AS rid FROM events INDEXED BY idx_events_session WHERE project_id=?1 AND session_id=?2 AND (created_at,rowid)>=(?3,?4)
      ORDER BY created_at,rowid LIMIT ?5) s
    JOIN events e ON e.rowid=s.rid LEFT JOIN raw_credentials c ON c.token_id=e.token_id
    WHERE e.payload_format='inline' AND e.received_at<=?6 ORDER BY e.created_at,e.rowid` });
/** The due events beside `head` in its session, in session order from it: at most `span` rows of the session are examined. */
export const dueRawEventsBeside = (db: RelationalStore, head: DueRawEvent, span: number, cutoff: number) =>
  rows(db, neighbours.bind(head.project_id, head.session_id, head.created_at, head.source_rowid, span, cutoff));
