import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { createProject } from '@myco-server-worker/db/storage/projects.js';

/** Creates, as the operator does, the Projects a test captures into: capture itself creates none. */
export async function seedProjects(db: RelationalStore, ...projectIds: string[]): Promise<void> {
  for (const projectId of projectIds) if (!await createProject(db, projectId, projectId, Date.now())) throw new Error(`Project ${projectId} was not created`);
}

/** Puts a person in Projects, as an administrator adding them does. */
export async function enterProjects(db: RelationalStore, memberId: string, ...projectIds: string[]): Promise<void> {
  for (const projectId of projectIds) await db.batch([
    db.prepare(`INSERT INTO project_membership_history(member_id,revision,project_id,kind,via,actor_id,at,start_revision)
      SELECT id,membership_revision+1,?2,'start','add',?1,1,membership_revision+1 FROM members WHERE id=?1`).bind(memberId, projectId),
    db.prepare(`INSERT INTO project_memberships(member_id,project_id,added_by,added_at,via,start_revision)
      SELECT id,?2,?1,1,'add',membership_revision+1 FROM members WHERE id=?1`).bind(memberId, projectId),
    db.prepare('UPDATE members SET membership_revision=membership_revision+1 WHERE id=?1').bind(memberId),
  ]);
}
