import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { createProject } from '@myco-server-worker/db/storage/projects.js';

/** Creates, as the operator does, the Projects a test captures into: capture itself creates none. */
export async function seedProjects(db: RelationalStore, ...projectIds: string[]): Promise<void> {
  for (const projectId of projectIds) if (!await createProject(db, projectId, projectId, Date.now())) throw new Error(`Project ${projectId} was not created`);
}

const PERSON = /g\.project_id=([^)\s]+)\)[\s\S]*?ELSE EXISTS \(SELECT 1 FROM members m WHERE m\.id=(\S+) AND m\.revoked_at IS NULL\)/g;

/**
 * The store of a Deployment where a person sees only the Projects they are in, in what is decided and in what is
 * committed alike. `narrowed` counts the statements it changed, so a test can tell that it did.
 */
export function membersOnly<Store extends { prepare(sql: string): unknown }>(db: Store): { store: Store; narrowed(): number } {
  let narrowed = 0;
  const prepare = (sql: string) => db.prepare(sql.replace(PERSON, (found, project: string, member: string) => {
    narrowed += 1;
    return `${found} AND EXISTS (SELECT 1 FROM project_memberships joined WHERE joined.project_id=${project} AND joined.member_id=${member})`;
  }));
  return { store: new Proxy(db, { get: (target, key) => {
    if (key === 'prepare') return prepare;
    const value = Reflect.get(target, key) as unknown;
    return typeof value === 'function' ? value.bind(target) : value;
  } }), narrowed: () => narrowed };
}
