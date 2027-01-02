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

/** The session's turn is open, so a reply it has not finished is no reason to wait: the next one follows at once, for as long as it works. */
const turnOpenSql = (alias: string): string => `EXISTS (SELECT 1 FROM sessions w WHERE w.project_id = ${alias}.project_id AND w.session_id = ${alias}.session_id
        AND (w.working_since > COALESCE(w.ended_at, 0) OR (w.ended_at IS NULL AND w.last_turn_end_at IS NULL)))`;

/**
 * Every known transcript of the session is published to its size in the live document without a stopped publication, and
 * the last reply of a turn that has ended is whole.
 * A title write requires this alone, so member events arriving while a run titles the session never refuse its write.
 */
export const transcriptsPublishedSql = (alias: string): string => `NOT EXISTS (SELECT 1 FROM transcripts t
    WHERE t.project_id = ${alias}.project_id AND t.session_id = ${alias}.session_id AND NOT EXISTS (SELECT 1 FROM session_documents d
      JOIN transcript_publication p ON p.project_id = d.project_id AND p.generation = d.generation AND p.transcript_id = t.transcript_id
      WHERE d.project_id = t.project_id AND d.session_id = t.session_id AND d.state = 'live' AND p.published_offset >= t.size AND p.state <> 'failed'
        AND (p.reply_unfinished = 0 OR ${turnOpenSql('t')})))`;

/**
 * The publisher has caught up with the session: its transcripts are published, and no member event of the session waits
 * in the active publish queue. Terminal event holds retain their diagnostics separately.
 */
export const sessionMaterialReadySql = (alias: string): string => `(${transcriptsPublishedSql(alias)}
  AND NOT EXISTS (SELECT 1 FROM publish_queue q WHERE q.project_id = ${alias}.project_id AND q.session_id = ${alias}.session_id AND q.failure IS NULL))`;

export class SessionMaterialPendingError extends Error {
  constructor() { super('Session capture is incomplete or has errors; retry after its transcripts are fully published.'); }
}

const materialReady = read<[project: string, session: string], { ready: number }>({ name: 'sessionMaterial.ready',
  sql: `SELECT ${sessionMaterialReadySql('x')} AS ready FROM (SELECT ?1 AS project_id, ?2 AS session_id) x` });

/** Refuses a session whose publisher has not caught up with it. */
export async function assertSessionMaterialReady(db: RelationalStore, projectId: string, sessionId: string): Promise<void> {
  const row = await first(db, materialReady.bind(projectId, sessionId));
  if (row?.ready !== 1) throw new SessionMaterialPendingError();
}
