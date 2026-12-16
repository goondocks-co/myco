import type { RelationalStore } from './adapters.js';
import { admitProject, type ProjectAdmission } from '../db/storage/projects.js';

interface Creator { db: RelationalStore; memberId: string; now: number }

/** A fresh project id in the `proj_<32 hex>` form every project a machine has named uses. */
export const freshProjectId = (): string => `proj_${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;

/** An administrator creates a Project under the id they asked for. One that exists is never answered as created. */
export async function createRequestedProject({ db, memberId, now }: Creator, { projectId, name }: { projectId: string; name: string }) {
  const result = await admitProject(db, { projectId, name, now }, { kind: 'member', memberId });
  if (!result.resolved) return { refused: result.reason };
  return result.created ? { projectId, name: result.name, createdAt: now } : { refused: 'exists' as const };
}

/** A member creates a Project to connect a folder to, under the Deployment's creation policy. Its id is made here, so a request can ask for none. */
export async function createJoinedProject({ db, memberId, now }: Creator, { name }: { name: string }) {
  const result = await admitProject(db, { projectId: freshProjectId(), name, now }, { kind: 'member', memberId });
  return result.resolved ? { projectId: result.projectId, name: result.name } : { refused: result.reason };
}

/** A request named a new Project and none could be created: creation is off, or the Deployment holds as many as it may. */
export class ProjectNotRegistered extends Error {
  readonly off: boolean;
  constructor(reason: Extract<ProjectAdmission, { resolved: false }>['reason']) {
    super('the Project was not registered');
    this.off = reason === 'auto_create_off';
  }
}

/** Registers the Project a machine's request is first to name, under the id it named. One already there is left as it is. */
export async function registerProject({ db, memberId, now }: Creator, projectId: string): Promise<void> {
  const result = await admitProject(db, { projectId, name: projectId, now }, { kind: 'member', memberId });
  if (!result.resolved) throw new ProjectNotRegistered(result.reason);
}
