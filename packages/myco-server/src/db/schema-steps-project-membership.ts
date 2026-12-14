import { credentialPurpose, enrollmentPurpose, membershipKind, membershipStart, membershipVia } from '@goondocks/myco-shared/vocabulary';
import { HARNESS_MEMBER_ID } from '../constants.js';
import { trigger } from './ddl.js';
import { PROJECT_ID_GRAMMAR, projectIdGrammar } from './project-id.js';
import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_PROJECT_MEMBERSHIP } from './schema-vNEXT-project-membership.js';

const list = (values: readonly string[]) => values.map(value => `'${value}'`).join(', ');
const starts = list(membershipStart.values);
const { sandbox, run } = credentialPurpose.key;
const end = membershipKind.key.end;
const startReference = 'FOREIGN KEY(member_id,project_id,start_revision) REFERENCES project_membership_history(member_id,project_id,revision)';
const history = 'project_membership_history';
const current = 'project_memberships';
const immutable = "SELECT RAISE(ABORT,'membership history is immutable')";
const namesEnd = `EXISTS (SELECT 1 FROM ${history}
      WHERE member_id=NEW.member_id AND revision=NEW.start_revision AND kind='${end}')`;
const ended = (row: 'NEW' | 'OLD', revision = 'start_revision') => `EXISTS (SELECT 1 FROM ${history}
      WHERE member_id=${row}.member_id AND project_id=${row}.project_id AND start_revision=${row}.${revision} AND kind='${end}')`;

// REPLACE can remove a conflicting row without firing DELETE triggers.
const protectHistory = `CREATE TRIGGER IF NOT EXISTS membership_history_insert BEFORE INSERT ON ${history}
    WHEN EXISTS (SELECT 1 FROM ${history} WHERE rowid=NEW.rowid OR (member_id=NEW.member_id AND revision=NEW.revision)
      OR (member_id=NEW.member_id AND project_id=NEW.project_id AND start_revision=NEW.start_revision AND kind=NEW.kind))
    BEGIN ${immutable}; END`;
const protectCurrent = `CREATE TRIGGER IF NOT EXISTS membership_current_insert BEFORE INSERT ON ${current}
    WHEN EXISTS (SELECT 1 FROM ${current} WHERE rowid=NEW.rowid OR (member_id=NEW.member_id AND project_id=NEW.project_id))
      OR ${namesEnd} OR ${ended('NEW')}
    BEGIN SELECT RAISE(ABORT,'membership already present or ended'); END`;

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
      ${startReference},
      CHECK((kind='${membershipKind.key.start}' AND via IN (${starts}) AND revision=start_revision)
         OR (kind='${end}' AND via NOT IN (${starts}) AND revision>start_revision)))`,
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_membership_start ON project_membership_history(member_id,project_id,revision)',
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
      ${startReference})`,
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_member_live_start ON project_memberships(member_id,project_id,start_revision)',
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_project_members ON project_memberships(project_id,member_id)',
    protectHistory,
    // A page may insert either side of a reference first.
    trigger('membership_history_end', history, 'INSERT', "SELECT RAISE(ABORT,'membership end must name a start')",
      `NEW.kind='${end}' AND (${namesEnd} OR ${ended('NEW', 'revision')})`).sql,
    trigger('membership_history_update', history, 'UPDATE', immutable).sql,
    trigger('membership_history_delete', history, 'DELETE', immutable).sql,
    protectCurrent,
    trigger('membership_current_update', current, 'UPDATE', "SELECT RAISE(ABORT,'membership cannot be updated')").sql,
    trigger('membership_current_delete', current, 'DELETE', "SELECT RAISE(ABORT,'membership requires an end')", `NOT ${ended('OLD')}`).sql,
    `ALTER TABLE enrollment_authorities ADD COLUMN purpose TEXT CHECK(purpose IS NULL OR purpose IN (${list(enrollmentPurpose.values)}))`,
    'CREATE INDEX IF NOT EXISTS idx_member_enrollments ON enrollment_authorities(member_id,project_id,purpose,revoked_at)',
    'ALTER TABLE member_credentials ADD COLUMN bound_project_id TEXT',
    'ALTER TABLE member_credentials ADD COLUMN source_enrollment_id TEXT',
    'ALTER TABLE member_credentials ADD COLUMN binding_ended_at INTEGER',
    `ALTER TABLE member_credentials ADD COLUMN purpose TEXT CHECK(
      (purpose IS NULL OR purpose IN (${list(credentialPurpose.values)})) AND
      (purpose IS NULL OR (purpose='${run}')=(member_id='${HARNESS_MEMBER_ID}')) AND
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
    { index: 'idx_membership_start', read: 'Identify the Project of a member revision for both start references.' },
    { index: 'idx_membership_interval', read: 'A member has at most one end for each start in a Project.' },
    { index: 'idx_member_enrollments', read: 'Find unrevoked Project codes for one member.' },
    { index: 'idx_member_bindings', read: 'Find live Project bindings for one member.' },
    { index: 'idx_sandbox_source', read: 'One enrollment identifies one sandbox lineage root.' },
  ],
};
