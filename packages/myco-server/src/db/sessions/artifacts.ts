/** Session artifact rows: the one report writer's insert, and the stored row it answers. */
import type { RelationalStore } from '../../core/adapters.js';
import type { SessionArtifactRow } from '../../core/session-artifacts.js';
import { first, read, write } from '../index.js';

export const ARTIFACT_COLUMNS = `id, session_id AS sessionId, kind, artifact_id AS artifactId, url, author, reported_at AS reportedAt`;

/** The session is held and not deleted: slots `project` and `session` name it. */
const sessionLive = (project: string, session: string) => `EXISTS (SELECT 1 FROM sessions WHERE project_id = ${project} AND session_id = ${session})
  AND NOT EXISTS (SELECT 1 FROM session_tombstones t WHERE t.project_id = ${project} AND t.session_id = ${session})`;

type ReportValues = [project: string, id: string, session: string, kind: string, artifactId: string, url: string, author: string, reportedAt: number];
const report = write<ReportValues, SessionArtifactRow>({ name: 'sessions.reportArtifact', sql:
  `INSERT INTO session_artifacts (project_id, id, session_id, kind, artifact_id, url, author, reported_at)
    SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
    WHERE ${sessionLive('?1', '?3')}
    ON CONFLICT (project_id, session_id, kind, artifact_id) DO NOTHING
    RETURNING ${ARTIFACT_COLUMNS}` });
const reported = read<[project: string, session: string, kind: string, artifactId: string], SessionArtifactRow>({ name: 'sessions.reportedArtifact', sql:
  `SELECT ${ARTIFACT_COLUMNS} FROM session_artifacts WHERE project_id = ?1 AND session_id = ?2 AND kind = ?3 AND artifact_id = ?4` });

export interface ArtifactInsert { projectId: string; id: string; sessionId: string; kind: string; artifactId: string; url: string; author: string; reportedAt: number }

/** The inserted row, or null when the session is not held or the artifact is already reported. */
export const insertReportedArtifact = (db: RelationalStore, row: ArtifactInsert): Promise<SessionArtifactRow | null> =>
  first(db, report.bind(row.projectId, row.id, row.sessionId, row.kind, row.artifactId, row.url, row.author, row.reportedAt));

export const reportedArtifact = (db: RelationalStore, projectId: string, sessionId: string, kind: string, artifactId: string): Promise<SessionArtifactRow | null> =>
  first(db, reported.bind(projectId, sessionId, kind, artifactId));
