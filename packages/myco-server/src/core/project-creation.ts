import { membershipRefusal } from '@goondocks/myco-shared/vocabulary';
import { membershipChange } from '../db/identity/project-memberships.js';
import { commit, refusalCode, refusalDetail, type Bound } from '../db/index.js';
import { creationRefusal, joinHolder, projectIdNeverUsed, type CreationRefusal } from '../db/storage/projects.js';
import { emit } from '../telemetry.js';
import type { RelationalStore } from './adapters.js';

/** The person a Project is created for, at the revision their memberships stood at. */
export interface Creator { db: RelationalStore; memberId: string; tokenId: string | null; revision: number; now: number }
interface Request {
  name: string;
  remote: string | null;
  /** The id a Myco 1.4 Project keeps as it moves here, which only an administrator's request may carry. */
  legacyProjectId?: string;
}

/** A fresh project id in the `proj_<32 hex>` form every project a machine has named uses. */
export const freshProjectId = (): string => `proj_${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;

const STALE_REVISION = refusalCode(membershipRefusal.key.stale_revision);
/** How often one creation is tried while the same person's other changes land first. */
const CREATION_ATTEMPTS = 8;

/**
 * Creates a Project with its address, its creator's membership, that membership's history and its revision, all in the
 * one commit `land` makes of them, or none of them. The id is made here, except a moved 1.4 Project's own, which must
 * never have been used on this server: otherwise nothing is written and nobody joins what holds it.
 */
export async function createProjectWith<Landed>({ memberId, now, ...creator }: Omit<Creator, 'db' | 'tokenId'>, { name, remote, legacyProjectId }: Request,
  land: (change: readonly Bound[], projectId: string) => Promise<Landed>): Promise<{ projectId: string; landed: Landed } | { refused: CreationRefusal }> {
  const projectId = legacyProjectId ?? freshProjectId();
  const unused = legacyProjectId === undefined ? [] : [projectIdNeverUsed(legacyProjectId)];
  let { revision } = creator;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return { projectId, landed: await land([...unused, ...membershipChange({ via: 'create', memberId, actorId: memberId, projectId, revision, name, remote, now })], projectId) };
    } catch (error) {
      const refused = creationRefusal(error);
      if (refused !== null) return { refused };
      const current = refusalDetail(error, STALE_REVISION);
      if (current === null || attempt === CREATION_ATTEMPTS) throw error;
      revision = Number(current);
    }
  }
}

/** The outcome of asking for a Project under a name, and for a repository's address where it has one. */
export type PlacedProject = { projectId: string; name: string; created: boolean } | { refused: Exclude<CreationRefusal, 'invalid_field'> | 'invalid_field' | 'archived' };

/**
 * A Project created under the name asked for. An address another Project holds creates nothing: the member joins the
 * holder where they may reach it, and is told the address is held where they may not.
 */
export async function createOrJoinProject(creator: Creator, request: Request,
  { guards = [], writes = [] }: { guards?: readonly Bound[]; writes?: readonly Bound[] } = {}): Promise<PlacedProject> {
  const { db, memberId } = creator;
  const created = await createProjectWith(creator, request, change => commit(db, ...guards, ...change, ...writes));
  if ('projectId' in created) {
    const { projectId } = created;
    emit({ kind: 'project_created', projectId, actor: memberId });
    return { projectId, name: request.name.trim(), created: true };
  }
  if (created.refused !== 'held' || request.remote === null) return created;
  const joined = await joinHolder(db, request.remote, creator, { guards, writes });
  if (!('refused' in joined)) return { ...joined, created: false };
  if (joined.refused === 'released') throw new Error('The address was released while it was joined');
  return { refused: joined.refused };
}
