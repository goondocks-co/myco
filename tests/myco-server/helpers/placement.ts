import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { claimGuard } from '@myco-server-worker/db/identity/placement-guard.js';
import { upgradeProjectMemberships } from '@myco-server-worker/db/identity/project-memberships.js';
import { MAINTENANCE_CLAIM_KEY } from '@myco-server-worker/db/meta/write-fence.js';

/** Places people in projects from the work a test store holds, as an update will: the real pass, under its claim, over every record. */
export async function placePeople(db: RelationalStore, at: number): Promise<void> {
  const claim = { owner: 'test-updater', operation: 'update', claimed_at: at };
  await db.prepare("UPDATE project_membership_upgrade SET phase='pending',completed_at=NULL WHERE id=1").run();
  await db.prepare('INSERT INTO schema_meta(key,value) VALUES (?,?)').bind(MAINTENANCE_CLAIM_KEY, JSON.stringify(claim)).run();
  await upgradeProjectMemberships(db, claimGuard(claim));
  await db.prepare('DELETE FROM schema_meta WHERE key=?').bind(MAINTENANCE_CLAIM_KEY).run();
}
