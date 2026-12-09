import { NEXT_SESSION_CONTENT } from './schema-vNEXT-session-content.js';
import { changing, reaching, retiring, type SchemaStep } from './schema-step.js';
import { activityAt, occurredAt } from './session-dates.js';
import { listedProjectStatisticsStatements, RETIRED_SESSION_COUNT_TRIGGERS } from './sessions/statistics-schema.js';

/** Every count the publisher keeps for an event kind that admits a session: a plan-only document counts. */
const documentHasContent = (row: string) => `(${row}.prompts>0 OR ${row}.replies>0 OR ${row}.tool_calls>0 OR ${row}.plans>0)`;
const contentExists = (session: string) => `(
  EXISTS (SELECT 1 FROM transcripts t WHERE (t.project_id,t.session_id)=(${session}.project_id,${session}.session_id))
  OR EXISTS (SELECT 1 FROM publish_queue q WHERE (q.project_id,q.session_id)=(${session}.project_id,${session}.session_id))
  OR EXISTS (SELECT 1 FROM session_documents d WHERE (d.project_id,d.session_id)=(${session}.project_id,${session}.session_id)
    AND ${documentHasContent('d')})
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
    `CREATE TRIGGER IF NOT EXISTS session_documents_session_content_insert AFTER INSERT ON session_documents
      WHEN ${documentHasContent('NEW')} BEGIN ${markContent} END`,
    `CREATE TRIGGER IF NOT EXISTS session_documents_session_content_update AFTER UPDATE OF prompts,replies,tool_calls,plans ON session_documents
      WHEN ${documentHasContent('NEW')} AND NOT ${documentHasContent('OLD')} BEGIN ${markContent} END`,
    `CREATE TRIGGER IF NOT EXISTS sessions_prior_content AFTER INSERT ON sessions
      WHEN NEW.holds_content=0 AND ${contentExists('NEW')} BEGIN ${markContent} END`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_listed ON sessions(project_id,${occurredAt()},session_id) WHERE holds_content=1`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_listed_project ON sessions(${occurredAt()},project_id,session_id) WHERE holds_content=1`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_listed_activity ON sessions(${activityAt()}) WHERE holds_content=1`,
    ...listedProjectStatisticsStatements(),
  ],
  reaches: [
    ...changing(['sessions'], 'Content admission is recorded once per session and keeps empty sessions outside the list indexes.'),
    ...reaching(['transcripts', 'publish_queue', 'session_documents'], 'Capture admission and a restored document with records mark the owning session.'),
    ...reaching(['session_statistics', 'session_tombstones'], 'Only listed sessions contribute to open, daily and overall session totals.'),
    ...changing(['project_session_counts'], 'The total counts untombstoned sessions that entered the lists.'),
    ...changing(['projection_catchup'], 'Paced reconciliation removes earlier open and daily contributions from sessions without content.'),
  ],
  retires: retiring('trigger', RETIRED_SESSION_COUNT_TRIGGERS, 'The Project total follows content and tombstones directly.'),
  deploymentIndexes: [
    { index: 'idx_sessions_listed_project', read: 'The cross-Project list pages over sessions with content in occurrence order.' },
    { index: 'idx_sessions_listed_activity', read: 'The activity window seeks sessions with content from its lower bound.' },
  ],
}];
