/**
 * Retires the records of two storage forms nothing writes any more: transcript pieces an earlier server archived, and
 * proofs of the session views that documents replaced. An archived piece's object is the object capture stored, so
 * its row returns to `transcript_segments` and its second record, proofs and receipt go. Each page is one transaction.
 */
import { BLOB_RESERVATION_TTL_MS } from '../../constants.js';
import type { RelationalStore } from '../../core/adapters.js';
import type { BlobRef } from '../../core/blob-references.js';
import { assertion, commitNamed, first, read, refusalCode, refused, rows, write } from '../index.js';
import { RESTORE_RUNNING_SQL } from '../recovery/restore-jobs.js';
import { HOLD_OPEN, holderReleaseCandidatesSql, RELEASE_PAGE } from './release-queue.js';

const available = `NOT ${HOLD_OPEN} AND NOT ${RESTORE_RUNNING_SQL}`;
const paused = refusalCode('retired_records_paused');
const canRetire = assertion<[]>({ name: 'retiredRecords.available', refusal: paused, when: available });

const proofOfPiece = `p.project_id=r.project_id AND p.source_kind='transcript' AND p.source_id=r.source_id`;
/** A session being deleted keeps its own order. */
const live = `NOT EXISTS (SELECT 1 FROM session_tombstones z WHERE z.project_id=r.project_id AND z.session_id=r.session_id)`;
/** A queued record repeats its piece's row; an archived one returns through the proof that names its event. */
const RETIRING_PIECE = `${live} AND (r.disposition='hot' OR (r.transcript_id IS NOT NULL AND r.base_offset IS NOT NULL AND r.length IS NOT NULL
  AND r.created_at IS NOT NULL AND EXISTS (SELECT 1 FROM registered_content_proofs p WHERE ${proofOfPiece} AND p.key=r.archive_key)))`;
const VIEW_PROOFS = `projects j CROSS JOIN registered_content_proofs p ON p.project_id=j.project_id AND p.source_kind='view'`;

const pending = read<[], { pending: number }>({ name: 'retiredRecords.pending', sql:
  `SELECT 1 AS pending WHERE ${available} AND (EXISTS (SELECT 1 FROM raw_archive_refs r WHERE ${RETIRING_PIECE})
    OR EXISTS (SELECT 1 FROM ${VIEW_PROOFS}))` });
/** Whether a record waits to be retired and nothing holds it now. */
export const retiredRecordsPending = async (db: RelationalStore): Promise<boolean> => await first(db, pending.bind()) !== null;

interface RetiredRecord { p: string; i: string; k: string }
const pieces = read<[limit: number], RetiredRecord>({ name: 'retiredRecords.pieces', sql:
  `SELECT r.project_id AS p,r.source_id AS i,'' AS k FROM raw_archive_refs r WHERE ${RETIRING_PIECE}
    ORDER BY r.project_id,r.source_kind,r.source_id LIMIT ?1` });
const views = read<[limit: number], RetiredRecord>({ name: 'retiredRecords.views', sql:
  `SELECT p.project_id AS p,p.source_id AS i,p.key AS k FROM ${VIEW_PROOFS} LIMIT ?1` });

const PAGE = `(SELECT json_extract(j.value,'$.p') AS p,json_extract(j.value,'$.i') AS i,json_extract(j.value,'$.k') AS k FROM json_each(?1) j) c`;
const PIECES = `${PAGE} CROSS JOIN raw_archive_refs r ON r.project_id=c.p AND r.source_kind='transcript' AND r.source_id=c.i`;
const PIECE_HELD = `EXISTS (SELECT 1 FROM transcript_segments s WHERE s.project_id=r.project_id AND s.transcript_id=r.transcript_id
  AND s.base_offset=r.base_offset AND s.blob_key=COALESCE(r.archive_key,r.source_blob_key))`;
const RECEIPT = `p.project_id=r.project_id AND p.source_kind='receipt' AND p.source_id='transcript:'||r.source_id`;

/** The archived record owns its range, so it replaces a row that another writer left at the same offset. */
const returnPieces = write<[page: string]>({ name: 'retiredRecords.returnPieces', sql:
  `INSERT INTO transcript_segments(project_id,transcript_id,base_offset,length,blob_key,event_id,created_at,received_at,token_id)
    SELECT r.project_id,r.transcript_id,r.base_offset,r.length,r.archive_key,p.event_id,r.created_at,r.received_at,r.token_id
      FROM ${PIECES} JOIN registered_content_proofs p ON ${proofOfPiece} AND p.key=r.archive_key
      WHERE r.disposition='archived' AND ${RETIRING_PIECE}
    ON CONFLICT(project_id,transcript_id,base_offset) DO UPDATE SET length=excluded.length,blob_key=excluded.blob_key,
      event_id=excluded.event_id,created_at=excluded.created_at,received_at=excluded.received_at,token_id=excluded.token_id` });
const candidates = (name: string, holders: string) => write<[page: string, now: number, cutoff: number], BlobRef>({ name, sql:
  `${holderReleaseCandidatesSql(`${holders} JOIN blobs b ON b.project_id=p.project_id AND b.key=p.key AND b.generation IS p.generation`, '?2', '?3')}
    RETURNING project_id AS projectId,key` });
const releaseReceipts = candidates('retiredRecords.releaseReceipts', `${PIECES} JOIN registered_content_proofs p ON ${RECEIPT} AND ${PIECE_HELD}`);
const dropPieceProofs = write<[page: string]>({ name: 'retiredRecords.dropPieceProofs', sql:
  `DELETE FROM registered_content_proofs WHERE rowid IN (SELECT p.rowid FROM ${PIECES} JOIN registered_content_proofs p ON ${proofOfPiece} WHERE ${PIECE_HELD}
    UNION ALL SELECT p.rowid FROM ${PIECES} JOIN registered_content_proofs p ON ${RECEIPT} WHERE ${PIECE_HELD})` });
const dropPieces = write<[page: string], { archived: number }>({ name: 'retiredRecords.dropPieces', sql:
  `DELETE FROM raw_archive_refs WHERE rowid IN (SELECT r.rowid FROM ${PIECES} WHERE ${live} AND (r.disposition='hot' OR ${PIECE_HELD}))
    RETURNING disposition='archived' AS archived` });

const VIEWS = `${PAGE} CROSS JOIN registered_content_proofs p ON p.project_id=c.p AND p.source_kind='view' AND p.source_id=c.i AND p.key=c.k`;
const releaseViews = candidates('retiredRecords.releaseViews', VIEWS);
const dropViews = write<[page: string], { dropped: number }>({ name: 'retiredRecords.dropViews', sql:
  `DELETE FROM registered_content_proofs WHERE rowid IN (SELECT p.rowid FROM ${VIEWS}) RETURNING 1 AS dropped` });

interface Retired { pieces: number; repeats: number; views: number; released: BlobRef[] }
const NOTHING: Retired = { pieces: 0, repeats: 0, views: 0, released: [] };

/** Retires one page of records, naming the objects whose last holder may have gone; null when none waits or a hold opened. */
export async function retireRecordsPage(db: RelationalStore, now: number): Promise<Retired | null> {
  const cutoff = now - BLOB_RESERVATION_TTL_MS;
  try {
    const piecePage = await rows(db, pieces.bind(RELEASE_PAGE));
    if (piecePage.length > 0) {
      const page = JSON.stringify(piecePage);
      const done = await commitNamed(db, { admitted: canRetire.bind(), returned: returnPieces.bind(page), released: releaseReceipts.bind(page, now, cutoff),
        proofs: dropPieceProofs.bind(page), dropped: dropPieces.bind(page) });
      const archived = done.dropped.results.filter(row => row.archived === 1).length;
      return { ...NOTHING, pieces: archived, repeats: done.dropped.results.length - archived, released: done.released.results };
    }
    const viewPage = await rows(db, views.bind(RELEASE_PAGE));
    if (viewPage.length === 0) return null;
    const page = JSON.stringify(viewPage);
    const done = await commitNamed(db, { admitted: canRetire.bind(), released: releaseViews.bind(page, now, cutoff), dropped: dropViews.bind(page) });
    return { ...NOTHING, views: done.dropped.results.length, released: done.released.results };
  } catch (error) {
    if (refused(error, paused)) return null;
    throw error;
  }
}
