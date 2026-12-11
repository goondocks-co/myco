import type { RelationalStore } from '../../core/adapters.js';
import { read, rows } from '../index.js';
import { rawMemberResourceSql } from '../raw/resources.js';
import { notTombstonedSql } from '../session-read-model.js';
import { setAsideCounts } from '../../content/transcript-diagnostic.js';

/**
 * The publications holding a count of set-aside records, by the instant the frontier statement last wrote them: Health
 * seeks the last days' range of it, never every flagged row ever stored.
 */
export const SET_ASIDE_INDEX = 'idx_transcript_publication_set_aside';

/** The newest sessions Health names by link; the count covers every one. */
export const SET_ASIDE_SESSIONS_NAMED = 5;

interface SetAsideSessionRow { project_id: string; session_id: string; title: string | null; read_at: number; sessions: number; invalid_json_records: number }

const sessionsSettingAside = read<[since: number, limit: number], SetAsideSessionRow>({ name: 'publication.setAsideSessions', sql:
  `SELECT f.project_id,f.session_id,s.title,f.read_at,f.sessions,f.invalid_json_records FROM (
      SELECT project_id,session_id,read_at,COUNT(*) OVER () AS sessions,SUM(invalid_json) OVER () AS invalid_json_records FROM (
        SELECT p.project_id,p.session_id,MAX(p.updated_at) AS read_at,
          COALESCE(SUM(json_extract(p.set_aside,'$.invalid_json')),0) AS invalid_json
        FROM transcript_publication p INDEXED BY ${SET_ASIDE_INDEX}
        JOIN session_documents d ON d.project_id=p.project_id AND d.session_id=p.session_id AND d.generation=p.generation AND d.state='live'
        WHERE p.set_aside IS NOT NULL AND p.updated_at>=?1
          AND NOT EXISTS (SELECT 1 FROM session_tombstones z WHERE z.project_id=p.project_id AND z.session_id=p.session_id)
        GROUP BY p.project_id,p.session_id)
      ORDER BY read_at DESC,project_id,session_id LIMIT ?2) f
    LEFT JOIN sessions s ON s.project_id=f.project_id AND s.session_id=f.session_id
    ORDER BY f.read_at DESC,f.project_id,f.session_id` });

export interface SetAsideSessions {
  /** Every live session whose transcript was read since the instant and whose reads set conversation records aside. */
  sessions: number;
  invalidJsonRecords: number;
  /** The most recently read of them, newest first. */
  newest: { projectId: string; sessionId: string; title: string | null }[];
}

/** The sessions whose transcripts were read since `since` and hold records read and not shown in full. */
export async function setAsideSessions(db: RelationalStore, since: number): Promise<SetAsideSessions> {
  const held = await rows(db, sessionsSettingAside.bind(since, SET_ASIDE_SESSIONS_NAMED));
  return {
    sessions: held[0]?.sessions ?? 0,
    invalidJsonRecords: held[0]?.invalid_json_records ?? 0,
    newest: held.map(row => ({ projectId: row.project_id, sessionId: row.session_id, title: row.title })),
  };
}

const countsForSession = read<[project: string, session: string, member: string], { reason: string; n: number }>({
  name: 'publication.setAsideCountsForSession',
  sql: `SELECT j.key AS reason,SUM(j.value) AS n
    FROM session_documents d CROSS JOIN transcript_publication p INDEXED BY idx_transcript_publication_session
      ON p.project_id=d.project_id AND p.session_id=d.session_id AND p.generation=d.generation
    CROSS JOIN json_each(p.set_aside) j
    WHERE d.project_id=?1 AND d.session_id=?2 AND d.state='live' AND p.set_aside IS NOT NULL
      AND ${notTombstonedSql('d')} AND ${rawMemberResourceSql('?1', 'transcript', 'p.transcript_id', '?3')}
    GROUP BY j.key`,
});

/** Totals from the session's current publications for transcripts this member uploaded. */
export async function sessionSetAsideCounts(db: RelationalStore, project: string, session: string, member: string) {
  const held = await rows(db, countsForSession.bind(project, session, member));
  return setAsideCounts(Object.fromEntries(held.map(({ reason, n }) => [reason, n])));
}
