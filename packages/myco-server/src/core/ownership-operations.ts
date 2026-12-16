import { bootstrapOwnership, changeMemberRole, ownershipPreview, transferOwnership } from '../db/identity/ownership.js';
import type { MemberRole } from '../auth/roles.js';
import type { RelationalStore } from './adapters.js';
import { claimUnknownRaw, rawClaimPreview } from './raw-claims.js';
export { OwnershipRefusal } from '../db/identity/ownership.js';

interface OwnershipActor { env: { db: RelationalStore }; memberId: string; now: number }
interface RoleChange { role: MemberRole; revision: string }

/** Who owns the Deployment, what each person may administer, and the raw data no uploader is recorded for. */
export const ownershipOperations = {
  ownership: ({ env }: OwnershipActor) => ownershipPreview(env.db),
  bootstrapOwner: ({ env, memberId, now }: OwnershipActor, ask: { ownerMemberId: string; revision: string }) =>
    bootstrapOwnership(env.db, memberId, ask.ownerMemberId, ask.revision, now),
  transferOwnership: ({ env, memberId, now }: OwnershipActor, ask: { memberId: string; revision: string }) =>
    transferOwnership(env.db, memberId, ask.memberId, ask.revision, now),
  changeRole: ({ env, memberId, now, target }: OwnershipActor & { target: () => { id: string } }, { role, revision }: RoleChange) =>
    changeMemberRole(env.db, memberId, target().id, role, revision, now),
  changeNamedRole: ({ env, memberId, now }: OwnershipActor, ask: RoleChange & { memberId: string }) =>
    changeMemberRole(env.db, memberId, ask.memberId, ask.role, ask.revision, now),
  rawClaims: ({ env, memberId }: OwnershipActor) => rawClaimPreview(env.db, memberId),
  claimRaw: ({ env, memberId, now }: OwnershipActor, { revision }: { revision: string }) => claimUnknownRaw(env.db, memberId, revision, now),
};
