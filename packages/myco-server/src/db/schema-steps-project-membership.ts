import { credentialPurpose, enrollmentPurpose, membershipKind, membershipStart, membershipVia } from '@goondocks/myco-shared/vocabulary';
import { PROJECT_ID_GRAMMAR, projectIdGrammar } from './project-id.js';
import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_PROJECT_MEMBERSHIP } from './schema-vNEXT-project-membership.js';

const list = (values: readonly string[]) => values.map(value => `'${value}'`).join(', ');
const starts = list(membershipStart.values);
const sandbox = credentialPurpose.key.sandbox;

export const PROJECT_MEMBERSHIP_STEP: SchemaStep = {
  version: NEXT_PROJECT_MEMBERSHIP,
  statements: [
    'ALTER TABLE members ADD COLUMN membership_revision INTEGER NOT NULL DEFAULT 0 CHECK(membership_revision >= 0)',
    `CREATE TABLE IF NOT EXISTS project_membership_history (
      member_id TEXT NOT NULL REFERENCES members(id),
      revision INTEGER NOT NULL,
      project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
      kind TEXT NOT NULL CHECK(kind IN (${list(membershipKind.values)})),
      via TEXT NOT NULL CHECK(via IN (${list(membershipVia.values)})),
      actor_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      start_revision INTEGER NOT NULL CHECK(start_revision > 0),
      PRIMARY KEY(member_id,revision),
      CHECK((kind='start' AND via IN (${starts}) AND revision=start_revision)
         OR (kind='end' AND via NOT IN (${starts}) AND revision>start_revision)))`,
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_membership_interval ON project_membership_history(member_id,project_id,start_revision,kind)',
    'CREATE INDEX IF NOT EXISTS idx_membership_project_history ON project_membership_history(project_id,member_id,revision)',
    `CREATE TABLE IF NOT EXISTS project_memberships (
      member_id TEXT NOT NULL REFERENCES members(id),
      project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
      added_by TEXT NOT NULL,
      added_at INTEGER NOT NULL,
      via TEXT NOT NULL CHECK(via IN (${starts})),
      start_revision INTEGER NOT NULL CHECK(start_revision > 0),
      PRIMARY KEY(member_id,project_id),
      FOREIGN KEY(member_id,start_revision) REFERENCES project_membership_history(member_id,revision))`,
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_member_live_start ON project_memberships(member_id,start_revision)',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_project_members ON project_memberships(project_id,member_id)',
    `ALTER TABLE enrollment_authorities ADD COLUMN purpose TEXT CHECK(purpose IS NULL OR purpose IN (${list(enrollmentPurpose.values)}))`,
    'CREATE INDEX IF NOT EXISTS idx_member_enrollments ON enrollment_authorities(member_id,project_id,purpose,revoked_at)',
    'ALTER TABLE member_credentials ADD COLUMN bound_project_id TEXT',
    'ALTER TABLE member_credentials ADD COLUMN source_enrollment_id TEXT',
    'ALTER TABLE member_credentials ADD COLUMN binding_ended_at INTEGER',
    `ALTER TABLE member_credentials ADD COLUMN purpose TEXT CHECK(
      (purpose IS NULL OR purpose IN (${list(credentialPurpose.values)})) AND
      CASE WHEN purpose='${sandbox}' THEN
        bound_project_id IS NOT NULL AND (${projectIdGrammar('bound_project_id')}) AND source_enrollment_id IS NOT NULL AND source_enrollment_id<>''
      ELSE bound_project_id IS NULL AND source_enrollment_id IS NULL AND binding_ended_at IS NULL END)`,
    'CREATE INDEX IF NOT EXISTS idx_member_bindings ON member_credentials(member_id,bound_project_id,binding_ended_at)',
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_sandbox_source ON member_credentials(source_enrollment_id)
      WHERE purpose='${sandbox}' AND predecessor_id IS NULL`,
    `CREATE TABLE IF NOT EXISTS project_membership_upgrade (
      id INTEGER PRIMARY KEY CHECK(id=1),
      generation INTEGER NOT NULL, phase TEXT NOT NULL, source TEXT NOT NULL, after_key TEXT,
      started_at INTEGER NOT NULL, completed_at INTEGER,
      people INTEGER NOT NULL DEFAULT 0, projects INTEGER NOT NULL DEFAULT 0,
      ended_credentials INTEGER NOT NULL DEFAULT 0, ended_codes INTEGER NOT NULL DEFAULT 0,
      dismissed_by TEXT, dismissed_at INTEGER)`,
    `INSERT OR IGNORE INTO project_membership_upgrade(id,generation,phase,source,started_at)
      VALUES (1,0,'pending','sessions',0)`,
  ],
  reaches: changing(['members', 'enrollment_authorities', 'member_credentials'],
    'Membership revisions and purpose-bound issuance belong to the existing identities.'),
  deploymentIndexes: [
    { index: 'idx_membership_interval', read: 'A member has at most one end for each start in a Project.' },
    { index: 'idx_member_enrollments', read: 'Find unrevoked Project codes for one member.' },
    { index: 'idx_member_bindings', read: 'Find live Project bindings for one member.' },
    { index: 'idx_sandbox_source', read: 'One enrollment identifies one sandbox lineage root.' },
  ],
};
