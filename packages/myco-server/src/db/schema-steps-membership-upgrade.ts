import { membershipUpgradePhase, membershipUpgradeSource } from '@goondocks/myco-shared/vocabulary';
import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_MEMBERSHIP_UPGRADE } from './schema-vNEXT-membership-upgrade.js';

const list = (values: readonly string[]) => values.map(value => `'${value}'`).join(', ');
const phase = membershipUpgradePhase.key;

export const MEMBERSHIP_UPGRADE_STEP: SchemaStep = {
  version: NEXT_MEMBERSHIP_UPGRADE,
  statements: [
    `ALTER TABLE project_membership_upgrade ADD COLUMN unresolved INTEGER NOT NULL DEFAULT 0
      CHECK(unresolved>=0 AND phase IN (${list(membershipUpgradePhase.values)}) AND source IN (${list(membershipUpgradeSource.values)}))`,
    'ALTER TABLE project_membership_upgrade ADD COLUMN claim_digest TEXT',
    'ALTER TABLE project_membership_upgrade ADD COLUMN restore_digest TEXT',
    "ALTER TABLE project_membership_upgrade ADD COLUMN unresolved_by_source TEXT NOT NULL DEFAULT '{}'",
    `UPDATE project_membership_upgrade SET phase='${phase.fresh}',completed_at=0
      WHERE id=1 AND phase='${phase.pending}' AND NOT EXISTS (SELECT 1 FROM members)
        AND NOT EXISTS (SELECT 1 FROM enrollment_authorities)`,
    `CREATE TABLE IF NOT EXISTS project_membership_upgrade_marks (
      subject TEXT PRIMARY KEY, generation INTEGER NOT NULL) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS project_membership_upgrade_review (
      generation INTEGER NOT NULL, source TEXT NOT NULL CHECK(source IN (${list(membershipUpgradeSource.values)})),
      source_key TEXT NOT NULL, PRIMARY KEY(generation,source,source_key)) WITHOUT ROWID`,
  ],
  reaches: changing(['project_membership_upgrade'], 'Placement owns its claim, evidence counts and progress.'),
};
