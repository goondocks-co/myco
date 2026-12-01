import type { RelationalStore } from '../../core/adapters.js';
import { learningHoldsSql } from '../learning/hold.js';
import { effectiveRawOwnerSql } from '../raw/claims.js';
import { first, read, rows } from '../index.js';
import { HOLD_OPEN } from './release-queue.js';
import type { RawArchiveState } from './raw-archive.js';

/**
 * Eligible hot sources, sought by receipt age. The probe and the archive select through the same hold predicates.
 */
export interface RawEventCursor { cursor_received: number; cursor_rowid: number; revision: number }
export interface DueRawEvent {
  source_rowid: number; project_id: string; event_id: string; session_id: string; token_id: string;
  raw_revision: number; raw_owner: string | null; raw_provenance: string | null;
  created_at: number; received_at: number;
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

const eventDue = (range: '>' | '<=') => read<[cutoff: number, received: number, rowid: number], DueRawEvent>({ name: range === '>' ? 'storage.rawEventDueAfter' : 'storage.rawEventDueBefore', sql:
  `SELECT ${IDENTITY}
    FROM events e INDEXED BY idx_events_hot_received LEFT JOIN raw_credentials c ON c.token_id=e.token_id
    WHERE e.payload_format='inline' AND e.received_at<=?1 AND (e.received_at,e.rowid)${range}(?2,?3)
      AND NOT ${archiveWaitsSql('e.project_id', 'e.session_id')}
    ORDER BY e.received_at,e.rowid LIMIT 1` });
const eventAfter = eventDue('>');
const eventBefore = eventDue('<=');

/** The first eligible event after the cursor, wrapping once to the disjoint earlier range. */
export async function dueRawEvent(db: RelationalStore, cutoff: number, received = -1, rowid = -1): Promise<DueRawEvent | null> {
  const head = await first(db, eventAfter.bind(cutoff, received, rowid));
  return head === null && received !== -1 ? first(db, eventBefore.bind(cutoff, received, rowid)) : head;
}

const neighbours = read<[project: string, session: string, createdAt: number, rowid: number, span: number, cutoff: number], DueRawEvent>({ name: 'storage.rawEventSessionDue', sql:
  `SELECT ${IDENTITY}
    FROM (SELECT rowid AS rid FROM events INDEXED BY idx_events_session WHERE project_id=?1 AND session_id=?2 AND (created_at,rowid)>=(?3,?4)
      ORDER BY created_at,rowid LIMIT ?5) s
    JOIN events e ON e.rowid=s.rid LEFT JOIN raw_credentials c ON c.token_id=e.token_id
    WHERE e.payload_format='inline' AND e.received_at<=?6 ORDER BY e.created_at,e.rowid` });
/** The due events beside `head` in its session, in session order from it: at most `span` rows of the session are examined. */
export const dueRawEventsBeside = (db: RelationalStore, head: DueRawEvent, span: number, cutoff: number) =>
  rows(db, neighbours.bind(head.project_id, head.session_id, head.created_at, head.source_rowid, span, cutoff));

/** A segment selected for archival. */
export interface DueSegment {
  project_id: string; source_kind: 'transcript'; source_id: string; session_id: string; size: number; received_at: number;
  transcript_id: string | null; base_offset: number | null; length: number | null; created_at: number | null;
  source_blob_key: string | null; source_generation: string | null; token_id: string; eligible_at: number;
}

/** The byte a transcript's live publication has reached; -1 while it has none or its publication stopped on a failure. */
export const publishedOffsetSql = (row: string): string => `COALESCE((SELECT p.published_offset FROM session_documents d JOIN transcript_publication p
  ON p.project_id=d.project_id AND p.generation=d.generation AND p.transcript_id=${row}.transcript_id
  WHERE d.project_id=${row}.project_id AND d.session_id=${row}.session_id AND d.state='live' AND p.state<>'failed'),-1)`;

const segmentCanArchive = (source: string, transcript: string) =>
  `NOT ${HOLD_OPEN} AND NOT ${archiveWaitsSql(`${transcript}.project_id`, `${transcript}.session_id`)}
    AND ${publishedOffsetSql(transcript)}>=${source}.base_offset+${source}.length`;

const segmentDue = (range: '>' | '<=') => read<[cutoff: number, received: number, project: string, kind: string, id: string], DueSegment>({ name: range === '>' ? 'storage.rawSegmentDueAfter' : 'storage.rawSegmentDueBefore', sql:
  `SELECT r.project_id,r.source_kind,r.source_id,r.session_id,r.size,r.received_at,r.transcript_id,r.base_offset,r.length,r.created_at,
    r.source_blob_key,r.source_generation,r.token_id,r.eligible_at
    FROM raw_archive_refs r INDEXED BY idx_raw_archive_refs_due WHERE r.disposition='hot' AND r.eligible_at<=?1
      AND (r.eligible_at,r.project_id,r.source_kind,r.source_id)${range}(?2,?3,?4,?5)
      AND r.received_at<=?1 AND ${segmentCanArchive('r', 'r')}
    ORDER BY r.eligible_at,r.project_id,r.source_kind,r.source_id LIMIT 1` });
const segmentAfter = segmentDue('>');
const segmentBefore = segmentDue('<=');
const SEGMENT_START = { received: -1, project: '', kind: '', id: '' };

/** The first published, eligible segment, wrapping once to the disjoint earlier range. */
export async function dueRawSegment(db: RelationalStore, cutoff: number, { received, project, kind, id } = SEGMENT_START): Promise<DueSegment | null> {
  const head = await first(db, segmentAfter.bind(cutoff, received, project, kind, id));
  return head === null && received !== -1 ? first(db, segmentBefore.bind(cutoff, received, project, kind, id)) : head;
}

const historicalDue = read<[cutoff: number, project: string, transcript: string, offset: number], { due: number }>({ name: 'storage.historicalRawSegmentDue', sql:
  `SELECT 1 AS due FROM transcript_segments x
    JOIN transcripts t ON (t.project_id,t.transcript_id)=(x.project_id,x.transcript_id)
    JOIN blobs b ON (b.project_id,b.key)=(x.project_id,x.blob_key)
    WHERE (x.project_id,x.transcript_id,x.base_offset)>(?2,?3,?4) AND x.received_at<=?1
      AND ${segmentCanArchive('x', 't')}
      AND NOT EXISTS (SELECT 1 FROM raw_archive_refs r WHERE r.project_id=x.project_id AND r.source_kind='transcript'
        AND r.source_id=x.transcript_id||':'||x.base_offset)
    LIMIT 1` });

/** Only an eligible unseeded segment can wake the historical reference backfill. */
export const historicalRawSegmentDue = async (db: RelationalStore, cutoff: number, state: RawArchiveState) =>
  await first(db, historicalDue.bind(cutoff, state.cursor_project, state.cursor_id, state.cursor_offset)) !== null;
