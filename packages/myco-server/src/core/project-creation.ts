import type { RelationalStore } from './adapters.js';
import { admitProject } from '../db/storage/projects.js';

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
