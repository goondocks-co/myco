import type { RelationalStore } from '../../core/adapters.js';
import { TITLING_MAX_ATTEMPTS } from '../../constants.js';
import { first, read } from '../index.js';
import { titleRunInFlightSql } from '../session-read-model.js';

/**
 * An automatic titling claim the session admits: under the attempt bound, and
 * either never attempted or an attempt that ended untitled — stamped before the
 * bound instant, with no title run of the session queued or running. Binds one
 * value, the latest stamp a retry may replace.
 */
export const titlingClaimAvailableSql = (alias: string): string => `(${alias}.titling_attempts < ${TITLING_MAX_ATTEMPTS} AND (${alias}.titled_at IS NULL OR (
  ${alias}.title IS NULL AND ${alias}.titled_at < ? AND NOT ${titleRunInFlightSql(alias)})))`;

/** No transcript of the session has a stopped publication, and where `caughtUp` is asked, each is published to its size in the live document with its last reply whole. */
const transcriptsSql = (alias: string, caughtUp: boolean): string => `NOT EXISTS (SELECT 1 FROM transcripts t
    WHERE t.project_id = ${alias}.project_id AND t.session_id = ${alias}.session_id AND ${caughtUp ? 'NOT ' : ''}EXISTS (SELECT 1 FROM session_documents d
      JOIN transcript_publication p ON p.project_id = d.project_id AND p.generation = d.generation AND p.transcript_id = t.transcript_id
      WHERE d.project_id = t.project_id AND d.session_id = t.session_id AND d.state = 'live'
        AND ${caughtUp ? "p.published_offset >= t.size AND p.reply_unfinished = 0 AND p.state <> 'failed'" : "p.state = 'failed'"}))`;

/**
 * The publisher has caught up with the session: its transcripts are published, and no member event of the session waits
 * in the active publish queue. Terminal event holds retain their diagnostics separately.
 */
export const sessionMaterialReadySql = (alias: string): string => `(${transcriptsSql(alias, true)}
  AND NOT EXISTS (SELECT 1 FROM publish_queue q WHERE q.project_id = ${alias}.project_id AND q.session_id = ${alias}.session_id AND q.failure IS NULL))`;

/**
 * The session's turn is open: one was started, or none has ended yet, since a first turn's start can arrive before its
 * session does. There is always more on its way then, so a title is written from what is published.
 */
const turnOpenSql = (alias: string): string => `(${transcriptsSql(alias, false)} AND EXISTS (SELECT 1 FROM sessions w
    WHERE w.project_id = ${alias}.project_id AND w.session_id = ${alias}.session_id
      AND (w.working_since > COALESCE(w.ended_at, 0) OR (w.ended_at IS NULL AND w.last_turn_end_at IS NULL))))`;

/** What a title needs to be queued, claimed and read: a publisher that has caught up with the session, or an open turn. */
export const titleMaterialReadySql = (alias: string): string => `(${turnOpenSql(alias)} OR ${sessionMaterialReadySql(alias)})`;

/** What a title write needs: published transcripts alone, so member events arriving while a run titles the session never refuse its write. */
export const titleWritableSql = (alias: string): string => `(${turnOpenSql(alias)} OR ${transcriptsSql(alias, true)})`;

export class SessionMaterialPendingError extends Error {
  constructor() { super('Session capture is incomplete or has errors; retry after its transcripts are fully published.'); }
}

const titleReady = read<[project: string, session: string], { ready: number }>({ name: 'sessionMaterial.titleReady',
  sql: `SELECT ${titleMaterialReadySql('x')} AS ready FROM (SELECT ?1 AS project_id, ?2 AS session_id) x` });

/** Refuses a session whose turn has ended and whose publisher has not caught up with it. */
export async function assertTitleMaterialReady(db: RelationalStore, projectId: string, sessionId: string): Promise<void> {
  const row = await first(db, titleReady.bind(projectId, sessionId));
  if (row?.ready !== 1) throw new SessionMaterialPendingError();
}
