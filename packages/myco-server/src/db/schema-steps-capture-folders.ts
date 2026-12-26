import { AUTO_JOIN_ROOTS_LEAF } from '@goondocks/myco-shared/member-protocol';
import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_CAPTURE_FOLDERS } from './schema-vNEXT-capture-folders.js';

/** The folder a machine captured under without having chosen one, before sign-in asked. */
const UNCHOSEN = '["~/Repos"]';
const REASON = 'A machine nobody asked for its capture folders keeps the one it captured under as its own stored value.';

/**
 * Every machine known here keeps the folder it captured under, as a value its member can see and change. A claim says
 * whether its sign-in asks for the folders; one that does not say so was made by a release that never asked, while the
 * upgrade runs or from its backup, and is given the same value as it lands. One read of the claims, one row each.
 */
export const CAPTURE_FOLDERS_STEP: SchemaStep = {
  version: NEXT_CAPTURE_FOLDERS,
  statements: [
    'ALTER TABLE machine_claims ADD COLUMN folders_asked INTEGER',
    `CREATE TRIGGER IF NOT EXISTS machine_claims_unasked_folders AFTER INSERT ON machine_claims WHEN NEW.folders_asked IS NULL BEGIN
      INSERT OR IGNORE INTO machine_settings(machine_id,leaf,value,updated_at,updated_by)
        VALUES(NEW.machine_id,'${AUTO_JOIN_ROOTS_LEAF}','${UNCHOSEN}',NEW.claimed_at,NEW.member_id);
      UPDATE machine_claims SET folders_asked=1 WHERE machine_id=NEW.machine_id; END`,
    `INSERT OR IGNORE INTO machine_settings(machine_id,leaf,value,updated_at,updated_by)
      SELECT machine_id,'${AUTO_JOIN_ROOTS_LEAF}','${UNCHOSEN}',claimed_at,member_id FROM machine_claims WHERE folders_asked IS NULL`,
    'UPDATE machine_claims SET folders_asked=1 WHERE folders_asked IS NULL',
  ],
  reaches: changing(['machine_claims', 'machine_settings'], REASON),
};
