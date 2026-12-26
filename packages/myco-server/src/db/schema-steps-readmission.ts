import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_READMISSION } from './schema-vNEXT-readmission.js';

/**
 * When the owner last brought a person back; null for one who never lost access. A dashboard session made before it is
 * over. A person removed before this step gets what removal has done since: a change reviewed while they still had access
 * no longer matches them, and the links they made for others are over, so bringing them back brings neither back.
 */
export const READMISSION_STEP: SchemaStep = {
  version: NEXT_READMISSION,
  statements: [
    'ALTER TABLE members ADD COLUMN readmitted_at INTEGER',
    'UPDATE members SET role_revision=role_revision+1 WHERE revoked_at IS NOT NULL',
    `UPDATE identity_link_authorities SET (revoked_at,revoked_by)=(SELECT m.revoked_at,m.revoked_by FROM members m WHERE m.id=issued_by)
      WHERE used_at IS NULL AND revoked_at IS NULL AND issued_by IN (SELECT id FROM members WHERE revoked_at IS NOT NULL)`,
  ],
  reaches: [
    ...changing(['members'], 'A member row keeps when the person was last re-admitted, so a dashboard session from before that is refused, and a removed person’s role revision moves past what was reviewed before the removal.'),
    ...changing(['identity_link_authorities'], 'Links a removed person made for others end, as they have at every removal since.'),
  ],
};
