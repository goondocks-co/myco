import { IMPORTED_AGENT_SOURCE, MYCO_AGENT_IDS } from '../constants.js';
import { changing, reaching, retiring, type SchemaStep } from './schema-step.js';
import { liveCreatorKey, requeueCreatorKeys } from './schema-steps-telemetry-scope.js';
import { NEXT_MEMBERSHIP_MARKS } from './schema-vNEXT-membership-marks.js';

const membershipTrigger = (name: string, event: 'INSERT' | 'DELETE', row: 'NEW' | 'OLD') =>
  `CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON project_memberships
    WHEN ${liveCreatorKey(`${row}.member_id`)} BEGIN ${requeueCreatorKeys(`${row}.member_id`, `${row}.project_id`)} END`;

/**
 * What one membership or role change moves, and no more: the reports of that person's keys in that one Project, and the
 * settings revision of that person's own machines. An agent no run names, which Myco did not name itself and nobody
 * gave a provider or a model, came with imported notes and is listed where they are.
 */
export const MEMBERSHIP_MARKS_STEP: SchemaStep = {
  version: NEXT_MEMBERSHIP_MARKS,
  statements: [
    'DROP TRIGGER IF EXISTS telemetry_membership_added',
    membershipTrigger('telemetry_membership_added', 'INSERT', 'NEW'),
    'DROP TRIGGER IF EXISTS telemetry_membership_removed',
    membershipTrigger('telemetry_membership_removed', 'DELETE', 'OLD'),
    `CREATE TRIGGER IF NOT EXISTS member_access_settings_revision AFTER UPDATE OF role,revoked_at,membership_revision ON members
      WHEN OLD.role IS NOT NEW.role OR OLD.revoked_at IS NOT NEW.revoked_at OR OLD.membership_revision IS NOT NEW.membership_revision BEGIN
      UPDATE machine_claims SET settings_revision=settings_revision+1 WHERE member_id=NEW.id; END`,
    'CREATE INDEX IF NOT EXISTS idx_spores_agent_project ON spores(agent_id,project_id)',
    'DROP INDEX IF EXISTS idx_fk_spores_agent_id',
    `UPDATE agents SET source='${IMPORTED_AGENT_SOURCE}' WHERE source='built-in' AND provider IS NULL AND model IS NULL
      AND id NOT IN (${MYCO_AGENT_IDS.map(id => `'${id}'`).join(',')}) AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.agent_id=agents.id)`,
  ],
  retires: [
    ...retiring('trigger', ['telemetry_membership_added', 'telemetry_membership_removed'],
      'A membership change queues its own Project’s reports, not the whole history of the person who made the key.'),
    ...retiring('index', ['idx_fk_spores_agent_id'], 'The index on an agent and its Project seeks an agent’s notes whole or inside one Project.'),
  ],
  reaches: [
    ...reaching(['project_memberships', 'members', 'spores'],
      'A membership change queues one Project’s reports for each live key of that person, a change of access moves their machines’ settings revision, and an agent’s notes are found inside one Project.'),
    ...changing(['agents'], 'An agent that only imported notes name is told from one this server runs.'),
  ],
  deploymentIndexes: [{ index: 'idx_spores_agent_project', read: 'The agents list seeks each imported agent’s notes inside each admitted Project, so its notes elsewhere add no work.' }],
};
