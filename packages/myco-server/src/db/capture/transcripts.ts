/**
 * A captured `transcript.segment` event's projections: the segment, its transcript's size and receipt, and the session's
 * agent, each written only when this request stored the event and the segment row it adds. A transcript registers once
 * with the prompt and record schemes its group admits, and keeps them.
 */
import { LEGACY_RECORD_ID_SCHEME } from '@goondocks/myco-shared/record-identity';
import { archivedTranscriptRangeSql } from '../documents/ranges.js';
import { admittedSchemeSql } from '../documents/pins.js';
import { recordDeclarations, recordSchemeSql } from '../documents/record-pins.js';
import { read, write, type BindValue, type Bound } from '../index.js';
import { storedByThisRequest } from './event-write.js';
import type { Stored } from './sessions.js';
import { Slots } from './slots.js';

type Label = 'project' | 'transcript' | 'session' | 'machine' | 'agent' | 'originPath' | 'role' | 'headHash' | 'size' | 'now' | 'token'
  | 'importedAt' | 'legacy' | 'event' | 'nonce' | 'baseOffset';

const segment = write<[project: string, transcript: string, offset: number, length: number, blob: string, event: string, createdAt: number,
  receivedAt: number, token: string, nonce: string], { applied: number }>({ name: 'capture.transcriptSegment', sql:
  `INSERT INTO transcript_segments (project_id, transcript_id, base_offset, length, blob_key, event_id, created_at, received_at, token_id)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9 WHERE ${storedByThisRequest('?1', '?6', '?10')} AND NOT ${archivedTranscriptRangeSql('?1', '?2', '?3')}
    ON CONFLICT (project_id, transcript_id, base_offset) DO NOTHING RETURNING 1 AS applied` });

/** The segment row this request added. */
const segmentWritten = (s: Slots<Label>) =>
  `EXISTS (SELECT 1 FROM transcript_segments WHERE project_id = ${s.at('project')} AND transcript_id = ${s.at('transcript')} AND base_offset = ${s.at('baseOffset')} AND event_id = ${s.at('event')})`;

const segmentGate = (s: Slots<Label>) =>
  `${storedByThisRequest(s.at('project'), s.at('event'), s.at('nonce'))} AND ${segmentWritten(s)}`;
const advance = (size: string, received: string, head: string) =>
  `size = ${size}, segment_count = transcripts.segment_count + 1,
   last_received_at = ${received}, head_hash = COALESCE(transcripts.head_hash, ${head})`;
const continuationSlots = new Slots<Label>();
const continuation = write<BindValue[], { applied: number }>({ name: 'capture.continueTranscript', sql:
  `UPDATE transcripts SET ${advance(continuationSlots.at('size'), continuationSlots.at('now'), continuationSlots.at('headHash'))}
    WHERE project_id=${continuationSlots.at('project')} AND transcript_id=${continuationSlots.at('transcript')}
      AND ${segmentGate(continuationSlots)} RETURNING 1 AS applied` });

/**
 * The transcript row. `imported_at` is the lane of the newest segment, not the first: a session imported and then
 * continued live is live work. The record scheme's declarations are rendered once and validated again for every
 * segment, so an invalid declaration refuses every registering transcript with `record_identity_scheme_unsupported`.
 */
const registration = ((): { slots: Slots<Label>; statement: ReturnType<typeof write<BindValue[], { applied: number }>> } | { refused: unknown } => {
  const s = new Slots<Label>();
  let record: string;
  try { record = recordSchemeSql(s.at('agent'), s.at('legacy')); }
  catch (error) { return { refused: error }; }
  const statement = write<BindValue[], { applied: number }>({ name: 'capture.transcriptRegistration', sql:
    `INSERT INTO transcripts (project_id, transcript_id, session_id, machine_id, agent, origin_path, role, head_hash, size, segment_count, first_received_at,
        last_received_at, token_id, imported_at, prompt_identity_scheme, record_identity_scheme)
      SELECT ${s.at('project')}, ${s.at('transcript')}, ${s.at('session')}, ${s.at('machine')}, ${s.at('agent')}, ${s.at('originPath')}, ${s.at('role')},
        ${s.at('headHash')}, ${s.at('size')}, 1, ${s.at('now')}, ${s.at('now')}, ${s.at('token')}, ${s.at('importedAt')},
        ${admittedSchemeSql(s.at('project'), s.at('session'), s.at('agent'))}, ${record}
        WHERE ${segmentGate(s)}
      ON CONFLICT (project_id, transcript_id) DO UPDATE SET ${advance('excluded.size', 'excluded.last_received_at', 'excluded.head_hash')},
        imported_at = excluded.imported_at RETURNING 1 AS applied` });
  return { slots: s, statement };
})();

const agentSlots = new Slots<Label>();
const sessionAgent = write<BindValue[], { applied: number }>({ name: 'capture.transcriptSessionAgent', sql:
  `UPDATE sessions SET agent = COALESCE(agent, ${agentSlots.at('agent')}) WHERE project_id = ${agentSlots.at('project')} AND session_id = ${agentSlots.at('session')}
    AND ${segmentGate(agentSlots)} RETURNING 1 AS applied` });

const transcriptRow = read<[project: string, transcript: string], { size: number; segment_count: number; machine_id: string; head_hash: string | null; last_offset: number | null }>({
  name: 'capture.transcriptHeld', sql: `SELECT size, segment_count, machine_id, head_hash,
    (SELECT MAX(base_offset) FROM transcript_segments WHERE project_id = ?1 AND transcript_id = ?2) AS last_offset
  FROM transcripts WHERE project_id = ?1 AND transcript_id = ?2` });
/** The most segments one answer names. A member that proved them all asks again from the end of the last. */
export const HELD_SEGMENTS_PAGE = 500;
export interface HeldSegmentRow { base_offset: number; length: number; blob_key: string }
const HELD_AT = 'project_id = ?1 AND transcript_id = ?2 AND base_offset = ?3 AND length = ?5';
/**
 * The segments held from an offset on, archived ones under the key they were sent with. Where the one at the offset is
 * the one that was sent, just stored or sent before, it is the whole answer: the later ones are read only to prove bytes that differ.
 */
const segmentsHeld = read<[project: string, transcript: string, offset: number, limit: number, length: number, blob: string], HeldSegmentRow>({ name: 'capture.segmentsHeld', sql:
  `SELECT base_offset, length, blob_key FROM transcript_segments WHERE project_id = ?1 AND transcript_id = ?2 AND base_offset >= ?3
   UNION ALL
   SELECT base_offset, length, source_blob_key AS blob_key FROM raw_archive_refs INDEXED BY idx_raw_archive_transcript_page
    WHERE project_id = ?1 AND transcript_id = ?2 AND base_offset >= ?3 AND source_kind = 'transcript' AND disposition = 'archived'
   ORDER BY base_offset LIMIT CASE WHEN EXISTS (SELECT 1 FROM transcript_segments WHERE ${HELD_AT} AND blob_key = ?6)
     OR EXISTS (SELECT 1 FROM raw_archive_refs INDEXED BY idx_raw_archive_transcript_page WHERE ${HELD_AT} AND source_blob_key = ?6
       AND source_kind = 'transcript' AND disposition = 'archived') THEN 1 ELSE ?4 END` });
const blobSize = read<[project: string, blob: string], { size: number }>({ name: 'capture.segmentBlobSize', sql:
  'SELECT size FROM blobs WHERE project_id = ?1 AND key = ?2' });

/** One segment event's values. */
export interface SegmentEvent {
  transcriptId: string; baseOffset: number; length: number; blob: string; headHash: string | null; agent: string | null; originPath: string | null;
  role: string; machine: string; token: string; createdAt: number; now: number; imported: boolean;
}

/** The segment, the transcript and the session's agent, in that order. */
export function segmentProjections(st: Stored, g: SegmentEvent) {
  recordDeclarations();
  if ('refused' in registration) throw registration.refused;
  const values: Record<Label, BindValue> = {
    project: st.project, transcript: g.transcriptId, session: st.session, machine: g.machine, agent: g.agent, originPath: g.originPath, role: g.role,
    headHash: g.headHash, size: g.baseOffset + g.length, now: g.now, token: g.token, importedAt: g.imported ? g.now : null, legacy: LEGACY_RECORD_ID_SCHEME,
    event: st.event, nonce: st.nonce, baseOffset: g.baseOffset,
  };
  const insert = segment.bind(st.project, g.transcriptId, g.baseOffset, g.length, g.blob, st.event, g.createdAt, g.now, g.token, st.nonce);
  const agent = sessionAgent.bind(...agentSlots.values(values));
  const projections = (row: Bound<{ applied: number }>) => [insert, row, agent];
  return {
    projections: projections(registration.statement.bind(...registration.slots.values(values))),
    continuation: g.imported || g.baseOffset === 0 ? undefined : {
      transcriptId: g.transcriptId,
      projections: projections(continuation.bind(...continuationSlots.values(values))),
    },
  };
}

/** The reads a segment's answer is decided from: the transcript held, what is held from this offset on, and the blob's size. */
export const segmentReads = (project: string, g: Pick<SegmentEvent, 'transcriptId' | 'baseOffset' | 'length' | 'blob'>) =>
  [transcriptRow.bind(project, g.transcriptId), segmentsHeld.bind(project, g.transcriptId, g.baseOffset, HELD_SEGMENTS_PAGE, g.length, g.blob), blobSize.bind(project, g.blob)] as const;
