import { personMemberSql } from '../auth/member-kind.js';
import { projectIdGrammar } from './project-id.js';
import { changing, reaching, type SchemaStep } from './schema-step.js';
import {
  NEXT_TELEMETRY_DEPENDENCY_KEY,
  NEXT_TELEMETRY_REQUEUE,
} from './schema-vNEXT-telemetry-scope.js';

const sourceRevision = '(SELECT source_revision FROM telemetry_totals WHERE id=1)';

export const liveCreatorKey = (creatorId: string) =>
  `EXISTS(SELECT 1 FROM telemetry_keys k INDEXED BY idx_telemetry_live_key WHERE k.revoked_at IS NULL AND k.created_by=${creatorId})`;

/** Queues each live key of `creatorId` once for `project`: one Project, or `''` for the creator's whole history. */
export const requeueCreatorKeys = (creatorId: string, project = "''") => `UPDATE telemetry_totals SET source_revision=source_revision+1,work_due=0 WHERE id=1;
  INSERT INTO telemetry_requeue(key_id,project_id,revision,cursor_session,cursor_trace)
  SELECT k.id,${project},${sourceRevision},'',''
  FROM telemetry_keys k INDEXED BY idx_telemetry_live_key
  WHERE k.revoked_at IS NULL AND k.created_by=${creatorId}
  ON CONFLICT(key_id,project_id) DO UPDATE SET revision=excluded.revision,cursor_session='',cursor_trace='';`;

const livePersonKeys = (projectExpr: string) => `SELECT k.id,${projectExpr},${sourceRevision},'',''
  FROM telemetry_keys k INDEXED BY idx_telemetry_live_key
  JOIN members creator ON creator.id=k.created_by AND creator.revoked_at IS NULL AND ${personMemberSql('creator.id')}
  WHERE k.revoked_at IS NULL`;

const retainedTraces = `EXISTS(SELECT 1 FROM telemetry_trace_keys q INDEXED BY idx_telemetry_trace_keys_key WHERE q.key_id=k.id AND q.spans>0)`;

/** Telemetry resolves spans within the key creator's active Projects and requeues retained traces on scope changes. */
export const TELEMETRY_SCOPE_STEPS: readonly SchemaStep[] = [
  {
    version: NEXT_TELEMETRY_DEPENDENCY_KEY,
    statements: [
      'CREATE INDEX IF NOT EXISTS idx_telemetry_dependency_key_session ON telemetry_dependency_ids(key_id,session_id,trace_id)',
    ],
    reaches: reaching(['telemetry_dependency_ids'], 'Session dependency notifications and Project-scoped requeues seek only matching traces for one telemetry key.'),
    deploymentIndexes: [
      {
        index: 'idx_telemetry_dependency_key_session',
        read: 'Dependency fan-out and Project-scoped requeue seek matching traces per telemetry key without scanning unrelated keys.',
      },
    ],
  },
  {
    version: NEXT_TELEMETRY_REQUEUE,
    statements: [
      `CREATE TABLE IF NOT EXISTS telemetry_requeue(
        key_id TEXT NOT NULL REFERENCES telemetry_keys(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL DEFAULT '' CHECK(project_id='' OR (${projectIdGrammar('project_id')})),
        revision INTEGER NOT NULL DEFAULT 1,
        cursor_session TEXT NOT NULL DEFAULT '',
        cursor_trace TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(key_id,project_id)
      ) WITHOUT ROWID`,
      `CREATE TRIGGER IF NOT EXISTS telemetry_membership_added AFTER INSERT ON project_memberships
        WHEN ${liveCreatorKey('NEW.member_id')} BEGIN ${requeueCreatorKeys('NEW.member_id')} END`,
      `CREATE TRIGGER IF NOT EXISTS telemetry_membership_removed AFTER DELETE ON project_memberships
        WHEN ${liveCreatorKey('OLD.member_id')} BEGIN ${requeueCreatorKeys('OLD.member_id')} END`,
      `CREATE TRIGGER IF NOT EXISTS telemetry_creator_status AFTER UPDATE OF revoked_at ON members
        WHEN OLD.revoked_at IS NOT NEW.revoked_at AND ${liveCreatorKey('NEW.id')} BEGIN ${requeueCreatorKeys('NEW.id')} END`,
      `CREATE TRIGGER IF NOT EXISTS telemetry_project_archive AFTER UPDATE OF archived_at ON projects
        WHEN OLD.archived_at IS NOT NEW.archived_at AND EXISTS(${livePersonKeys('NEW.project_id')})
        BEGIN
          UPDATE telemetry_totals SET source_revision=source_revision+1,work_due=0 WHERE id=1;
          INSERT INTO telemetry_requeue(key_id,project_id,revision,cursor_session,cursor_trace) ${livePersonKeys('NEW.project_id')}
          ON CONFLICT(key_id,project_id) DO UPDATE SET revision=excluded.revision,cursor_session='',cursor_trace='';
        END`,
      `INSERT OR IGNORE INTO telemetry_requeue(key_id,project_id,revision,cursor_session,cursor_trace)
        SELECT k.id,p.project_id,${sourceRevision},'',''
        FROM telemetry_keys k INDEXED BY idx_telemetry_live_key
        JOIN members creator ON creator.id=k.created_by AND creator.revoked_at IS NULL AND ${personMemberSql('creator.id')}
        CROSS JOIN projects p
        WHERE k.revoked_at IS NULL AND p.archived_at IS NOT NULL AND ${retainedTraces}`,
      `INSERT OR IGNORE INTO telemetry_requeue(key_id,project_id,revision,cursor_session,cursor_trace)
        SELECT k.id,'',${sourceRevision},'',''
        FROM telemetry_keys k INDEXED BY idx_telemetry_live_key
        WHERE k.revoked_at IS NULL
          AND NOT EXISTS(SELECT 1 FROM members creator WHERE creator.id=k.created_by AND creator.revoked_at IS NULL AND ${personMemberSql('creator.id')})
          AND ${retainedTraces}`,
      'UPDATE telemetry_totals SET work_due=0 WHERE id=1 AND EXISTS(SELECT 1 FROM telemetry_requeue)',
    ],
    reaches: [
      ...reaching(
        ['project_memberships', 'members', 'projects'],
        'Membership, creator status and Project archive changes enqueue bounded trace requeue work per affected telemetry key.',
      ),
      ...changing(['telemetry_totals'], 'Wake telemetry reconciliation when retained traces require creator-scoped requeue.'),
    ],
  },
];
