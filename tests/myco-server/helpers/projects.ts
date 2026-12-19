import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { createProject } from '@myco-server-worker/db/storage/projects.js';

/** Creates, as the operator does, the Projects a test captures into: capture itself creates none. */
export async function seedProjects(db: RelationalStore, ...projectIds: string[]): Promise<void> {
  for (const projectId of projectIds) if (!await createProject(db, projectId, projectId, Date.now())) throw new Error(`Project ${projectId} was not created`);
}
