import type { RelationalStore } from '../../core/adapters.js';
import { read, rows } from '../index.js';

/** The publications holding a count of set-aside records: the few Health reads, never every transcript. */
export const SET_ASIDE_INDEX = 'idx_transcript_publication_set_aside';

/** The newest sessions Health names by link; the count covers every one. */
export const SET_ASIDE_SESSIONS_NAMED = 5;

interface SetAsideSessionRow { project_id: string; session_id: string; title: string | null; received_at: number; sessions: number }

const sessionsSettingAside = read<[since: number, limit: number], SetAsideSessionRow>({ name: 'publication.setAsideSessions', sql:
  `SELECT project_id,session_id,title,received_at,COUNT(*) OVER () AS sessions FROM (
      SELECT p.project_id,p.session_id,s.title,s.last_received_at AS received_at
      FROM transcript_publication p INDEXED BY ${SET_ASIDE_INDEX}
      JOIN session_documents d ON d.project_id=p.project_id AND d.session_id=p.session_id AND d.generation=p.generation AND d.state='live'
      JOIN sessions s ON s.project_id=p.project_id AND s.session_id=p.session_id
      WHERE p.set_aside IS NOT NULL AND s.last_received_at>=?1
        AND NOT EXISTS (SELECT 1 FROM session_tombstones z WHERE z.project_id=p.project_id AND z.session_id=p.session_id)
      GROUP BY p.project_id,p.session_id)
    ORDER BY received_at DESC,project_id,session_id LIMIT ?2` });

export interface SetAsideSessions {
  /** Every live session received since the instant whose transcript reads set conversation records aside. */
  sessions: number;
  /** The most recently received of them, newest first. */
  newest: { projectId: string; sessionId: string; title: string | null }[];
}

/** The sessions received since `since` whose transcripts hold records read and not shown. */
export async function setAsideSessions(db: RelationalStore, since: number): Promise<SetAsideSessions> {
  const held = await rows(db, sessionsSettingAside.bind(since, SET_ASIDE_SESSIONS_NAMED));
  return {
    sessions: held[0]?.sessions ?? 0,
    newest: held.map(row => ({ projectId: row.project_id, sessionId: row.session_id, title: row.title })),
  };
}
