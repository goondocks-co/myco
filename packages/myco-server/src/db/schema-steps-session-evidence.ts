import { PROJECT_ID_GRAMMAR } from './project-id.js';
import type { SchemaStep } from './schema-step.js';
import { NEXT_SESSION_EVIDENCE } from './schema-vNEXT-session-evidence.js';

/**
 * What a session's own calls say of another session, beside what its start says: one row per side of an exchange, written
 * once. The other session is kept as it was named, or empty where the exchange alone tells; which session that is, is
 * worked out when it is read.
 */
export const SESSION_EVIDENCE_STEP: SchemaStep = {
  version: NEXT_SESSION_EVIDENCE,
  statements: [
    `CREATE TABLE IF NOT EXISTS session_evidence (
      project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
      session_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('gave_work','took_work')), source TEXT NOT NULL,
      exchange TEXT NOT NULL CHECK (length(exchange) BETWEEN 1 AND 192),
      other_session TEXT NOT NULL CHECK (length(other_session) <= 384), at INTEGER NOT NULL,
      PRIMARY KEY (project_id,session_id,kind,source,exchange,other_session)) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS idx_session_evidence_other ON session_evidence(other_session,project_id,session_id)`,
  ],
};
