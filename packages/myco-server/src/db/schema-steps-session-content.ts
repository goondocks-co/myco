import { NEXT_SESSION_CONTENT } from './schema-vNEXT-session-content.js';
import { changing, reaching, type SchemaStep } from './schema-step.js';
import { activityAt, occurredAt } from './session-dates.js';

const contentExists = (session: string) => `(
  EXISTS (SELECT 1 FROM transcripts t WHERE (t.project_id,t.session_id)=(${session}.project_id,${session}.session_id))
  OR EXISTS (SELECT 1 FROM publish_queue q WHERE (q.project_id,q.session_id)=(${session}.project_id,${session}.session_id))
  OR EXISTS (SELECT 1 FROM session_documents d WHERE (d.project_id,d.session_id)=(${session}.project_id,${session}.session_id)
    AND (d.prompts>0 OR d.replies>0 OR d.tool_calls>0))
)`;

const markContent = `UPDATE sessions SET holds_content=1
  WHERE (project_id,session_id)=(NEW.project_id,NEW.session_id) AND holds_content=0;`;

/** The event's publication row and the transcript registration each admit their session to the lists. */
export const SESSION_CONTENT_STEPS: readonly SchemaStep[] = [{
  version: NEXT_SESSION_CONTENT,
  statements: [
    'ALTER TABLE sessions ADD COLUMN holds_content INTEGER NOT NULL DEFAULT 0 CHECK (holds_content IN (0,1))',
    `UPDATE sessions SET holds_content=1 WHERE holds_content=0 AND ${contentExists('sessions')}`,
    `CREATE TRIGGER IF NOT EXISTS transcripts_session_content AFTER INSERT ON transcripts BEGIN ${markContent} END`,
    `CREATE TRIGGER IF NOT EXISTS publish_queue_session_content AFTER INSERT ON publish_queue BEGIN ${markContent} END`,
    `CREATE TRIGGER IF NOT EXISTS sessions_prior_content AFTER INSERT ON sessions
      WHEN NEW.holds_content=0 AND ${contentExists('NEW')} BEGIN ${markContent} END`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_listed ON sessions(project_id,${occurredAt()},session_id) WHERE holds_content=1`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_listed_project ON sessions(${occurredAt()},project_id,session_id) WHERE holds_content=1`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_listed_activity ON sessions(${activityAt()}) WHERE holds_content=1`,
  ],
  reaches: [
    ...changing(['sessions'], 'Content admission is recorded once per session and keeps empty sessions outside the list indexes.'),
    ...reaching(['transcripts', 'publish_queue'], 'Transcript registration and queuing a document event mark the owning session.'),
  ],
  deploymentIndexes: [
    { index: 'idx_sessions_listed_project', read: 'The cross-Project list pages over sessions with content in occurrence order.' },
    { index: 'idx_sessions_listed_activity', read: 'The activity window seeks sessions with content from its lower bound.' },
  ],
}];
