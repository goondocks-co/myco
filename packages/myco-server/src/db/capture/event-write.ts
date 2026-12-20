/** The statements beside a captured event's raw insert: its byte charge, its session receipt, and the reads that decide the answer. */
import { TRANSCRIPT_PARSE_ADAPTER } from '../../constants.js';
import { unchangedDates, unchangedEnd } from '../documents/lifecycle.js';
import { DOCUMENT_EVENT_KINDS } from '../document-tables.js';
import { assertion, read, refusalCode, refused, write, type BindValue, type Bound } from '../index.js';
import { LIVE_CAPTURE_FIELDS, liveEvidenceAdvances, liveEvidenceMax } from './live.js';

/** The raw row this request wrote, named by its nonce: a duplicate or a conflict another request wrote never matches. */
export const storedByThisRequest = (project: string, event: string, nonce: string): string =>
  `EXISTS (SELECT 1 FROM events WHERE project_id = ${project} AND event_id = ${event} AND ingest_nonce = ${nonce})`;

const charge = write<[bytes: number, token: string]>({ name: 'capture.chargeBytes', sql:
  'UPDATE member_credentials SET bytes_written = bytes_written + (?1 * changes()) WHERE id = ?2' });
const uncharged = read<[], { uncharged: number }>({ name: 'capture.uncharged', sql: 'SELECT 1 AS uncharged' });

const queueInsert = `INSERT INTO publish_queue(project_id,session_id,rank,created_at,event_id)
  SELECT project_id,session_id,CASE kind WHEN 'prompt' THEN 0 ELSE 1 END,created_at,event_id
  FROM events WHERE project_id=?1 AND event_id=?2 AND session_id IS NOT NULL`;
const queueCapture = write<[project: BindValue, event: BindValue, nonce: string]>({ name: 'capture.queueEvent', sql:
  `${queueInsert} AND ingest_nonce=?3 ON CONFLICT DO NOTHING` });
/** The restore count reads changes(): a new event with a surviving queue entry counts once and keeps its retry state. */
const queueRestore = write<[project: BindValue, event: BindValue]>({ name: 'restore.queueEvent', sql:
  `${queueInsert} AND changes()=1 ON CONFLICT DO UPDATE SET event_id=excluded.event_id` });

export function queueDocumentEvent(project: BindValue, event: BindValue, kind: unknown, adapter: unknown, nonce: string | null): Bound[] {
  if (adapter === TRANSCRIPT_PARSE_ADAPTER || typeof kind !== 'string' || !DOCUMENT_EVENT_KINDS.includes(kind)) return [];
  return [nonce === null ? queueRestore.bind(project, event) : queueCapture.bind(project, event, nonce)];
}

type Receipt = [project: string, session: string, machine: string, token: string, first: number, last: number, agent: string | null, event: string, nonce: string, liveAt: number | null, liveStartAt: number | null, activityAt: number | null];
const RECEIPT_ROW = `INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, last_live_received_at, last_trust_start_at, latest_activity_at)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?10, ?11, ?12 WHERE ${storedByThisRequest('?1', '?8', '?9')}`;
const liveFields = LIVE_CAPTURE_FIELDS.map(column => `${column}=${liveEvidenceMax('sessions', column)}`).join(',');
const activityFields = 'latest_activity_at=MAX(COALESCE(sessions.latest_activity_at,excluded.latest_activity_at),excluded.latest_activity_at)';
const memberFields = `last_received_at = excluded.last_received_at,${activityFields},${liveFields}`;
const advances = LIVE_CAPTURE_FIELDS.map(column => liveEvidenceAdvances('sessions', column)).join(' OR ');
const memberReceipt = write<Receipt>({ name: 'capture.memberReceipt', sql:
  `${RECEIPT_ROW} ON CONFLICT (project_id, session_id) DO UPDATE SET ${memberFields}` });
const deploymentReceipt = write<Receipt>({ name: 'capture.deploymentReceipt', sql: `${RECEIPT_ROW} ON CONFLICT (project_id, session_id) DO UPDATE SET ${liveFields}
    WHERE ${advances}` });

type Contact = [project: string, session: string, event: string, nonce: string, now: number];
const existing = `sessions.project_id=?1 AND sessions.session_id=?2 AND ${storedByThisRequest('?1', '?3', '?4')}`;
const memberContact = write<[...Contact, activityAt: number]>({ name: 'capture.memberContact', sql:
  `UPDATE sessions SET ${memberFields}
    FROM (SELECT ?5 AS last_received_at, ?6 AS latest_activity_at, ?5 AS last_live_received_at, NULL AS last_trust_start_at) AS excluded
    WHERE ${existing}` });
const deploymentContact = write<Contact>({ name: 'capture.deploymentContact', sql:
  `UPDATE sessions SET ${liveFields}
    FROM (SELECT ?5 AS last_live_received_at, NULL AS last_trust_start_at) AS excluded
    WHERE ${existing} AND (${advances})` });

const captureShapeChanged = refusalCode('capture_shape_changed');
const existingSession = assertion<[project: string, session: string, dates: number, establishesLive: number, turn: number, transcript: string | null]>({
  name: 'capture.existingSession', refusal: captureShapeChanged,
  when: `EXISTS (SELECT 1 FROM sessions s LEFT JOIN session_lifecycle_facts f
      ON f.project_id=s.project_id AND f.session_id=s.session_id
    WHERE s.project_id=?1 AND s.session_id=?2
      AND (?3=0 OR ${unchangedDates('?4')})
      AND (?5=0 OR ${unchangedEnd('s')}))
    AND (?6 IS NULL OR EXISTS (SELECT 1 FROM transcripts WHERE project_id=?1 AND transcript_id=?6 AND imported_at IS NULL))`,
});

interface SessionOmissions { dates: boolean; turn: boolean }

export function sessionGuard(project: string, session: string, omit: SessionOmissions & { establishesLive?: boolean; transcript?: string | null }) {
  return existingSession.bind(project, session, Number(omit.dates), Number(omit.establishesLive === true), Number(omit.turn), omit.transcript ?? null);
}

/** Only a refused session guard proves that the short batch wrote nothing and the full batch can run. */
export async function commitSessionWrite<T, R>(full: T, guarded: T | undefined, run: (batch: T) => Promise<R>) {
  if (guarded !== undefined) {
    try { return { batch: guarded, results: await run(guarded) }; }
    catch (error) { if (!refused(error, captureShapeChanged)) throw error; }
  }
  return { batch: full, results: await run(full) };
}

const stored = read<[project: string, event: string, machine: string], { envelope_hash: string; ingest_nonce: string }>({ name: 'capture.storedEvent', sql:
  `SELECT ev.envelope_hash, ev.ingest_nonce FROM events ev JOIN sessions s ON s.project_id = ev.project_id AND s.session_id = ev.session_id
    WHERE ev.project_id = ?1 AND ev.event_id = ?2 AND s.machine_id IS ?3` });

interface Writer { project: string; session: string; machine: string; token: string; event: string; nonce: string }

interface ReceiptFacts {
  charged: boolean;
  now: number;
  createdAt: number;
  agent: string | null;
  live: boolean;
  start: boolean;
  activityAt: number;
}

/** Only a live end or segment establishes live sources itself among non-start events. */
export function existingSessionWrite(w: Writer, receipt: ReceiptFacts, omit: {
  dates: boolean; establishesLive: boolean; turn: boolean; transcript: string | null;
}) {
  if (!receipt.live || receipt.start) return null;
  const contact: Contact = [w.project, w.session, w.event, w.nonce, receipt.now];
  return {
    guard: sessionGuard(w.project, w.session, omit),
    receipt: receipt.charged ? memberContact.bind(...contact, receipt.activityAt) : deploymentContact.bind(...contact),
  };
}

/** A member's stored bytes counted on its credential, by the rows the raw insert just wrote; a Deployment's own write is counted nothing. */
export const chargeStoredBytes = (charged: boolean, bytes: number, token: string): Bound => (charged ? charge.bind(bytes, token) : uncharged.bind());

/**
 * The stored event's session receipt. Member contact moves the receipt date; Deployment parsing retains it.
 * Live-channel receipts advance activity. Starts retain the earlier client or receipt clock independently of harness reports.
 */
export function sessionReceipt(w: Writer, receipt: ReceiptFacts): Bound {
  const at = receipt.charged ? receipt.now : receipt.createdAt;
  const liveStart = receipt.live && receipt.start ? Math.min(receipt.now, receipt.createdAt) : null;
  return (receipt.charged ? memberReceipt : deploymentReceipt).bind(
    w.project, w.session, w.machine, w.token, at, at, receipt.agent, w.event, w.nonce,
    receipt.live ? receipt.now : null, liveStart, receipt.charged ? receipt.activityAt : null,
  );
}

/** The stored event as its session's machine sees it: the nonce, not a change count, says whether this request wrote it. */
export const storedEvent = (project: string, event: string, machine: string): Bound<{ envelope_hash: string; ingest_nonce: string }, 'read'> =>
  stored.bind(project, event, machine);
