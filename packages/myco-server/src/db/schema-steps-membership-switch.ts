import { credentialPurpose, membershipUpgradePhase } from '@goondocks/myco-shared/vocabulary';
import { HARNESS_MEMBER_ID } from '../constants.js';
import { changing, reaching, type SchemaStep } from './schema-step.js';
import { NEXT_MEMBERSHIP_SWITCH } from './schema-vNEXT-membership-switch.js';

const { fresh, pending } = membershipUpgradePhase.key;
const requirePurpose = (name: string, table: string, live: string, message: string) =>
  `CREATE TRIGGER IF NOT EXISTS ${name} BEFORE INSERT ON ${table} WHEN NEW.purpose IS NULL AND ${live}
    BEGIN SELECT RAISE(ABORT,'${message}'); END`;

/**
 * A store that holds people or codes has its people placed before it serves, and every live sign-in and code says what
 * it is for. Ended rows are history and may say nothing. The step places nobody and ends nothing.
 */
export const MEMBERSHIP_SWITCH_STEP: SchemaStep = {
  version: NEXT_MEMBERSHIP_SWITCH,
  statements: [
    `UPDATE project_membership_upgrade SET phase='${pending}',completed_at=NULL WHERE id=1 AND phase='${fresh}'
      AND (EXISTS (SELECT 1 FROM members) OR EXISTS (SELECT 1 FROM enrollment_authorities))`,
    `UPDATE member_credentials SET purpose='${credentialPurpose.key.run}' WHERE member_id='${HARNESS_MEMBER_ID}' AND purpose IS NULL`,
    requirePurpose('member_credentials_purpose', 'member_credentials', 'NEW.revoked_at IS NULL', 'a live sign-in says what it is for'),
    requirePurpose('enrollment_authorities_purpose', 'enrollment_authorities', 'NEW.revoked_at IS NULL AND NEW.used_at IS NULL', 'an open code says what it is for'),
  ],
  reaches: [
    ...changing(['project_membership_upgrade', 'member_credentials'],
      'A server that already holds people places them once, and its own runs’ sign-ins are told apart by what they are for. No live sign-in is stored without a purpose.'),
    ...reaching(['enrollment_authorities'], 'No open code is stored without a purpose.'),
  ],
};
