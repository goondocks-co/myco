import { membershipRefusal, membershipVia, projectExitRefusal, projectMemberRefusal, type ProjectExitRefusal, type ProjectMemberRefusal } from '@goondocks/myco-shared/vocabulary';
import type { ServerEnv } from '../core/adapters.js';
import { ownershipOperations } from '../core/ownership-operations.js';
import { peoplePage, type PersonRow } from '../db/identity/access-pages.js';
import { membershipPage } from '../db/identity/membership-pages.js';
import { dismissPlacement, placementSummary, unresolvedPage, type PlacementSource } from '../db/identity/placement-review.js';
import { dismissHeldPerson } from '../db/identity/held-people.js';
import { rows } from '../db/index.js';
import { sandboxRefusal } from '../db/identity/enrollment.js';
import { changeMembership, endMembership, membershipRefusedAs } from '../db/identity/project-memberships.js';
import { inactiveAmong } from '../db/identity/invitation-offer.js';
import { emit } from '../telemetry.js';
import { approveDevice, denyDevice, previewDevice } from './device.js';
import { EnrollmentAuthorizationError, issueEnrollmentAuthority, listInvitations, revokeEnrollmentAuthority } from './enrollment.js';
import { ADMIN_IDENTITY_LINK_TTL_MS, issueIdentityLinkAuthority } from './identity-link.js';
import { isSystemMember } from './member-kind.js';
import { ResourceWriteRefused } from './member-write-refusal.js';
import { ProjectWriteRefused } from './member-write-store.js';
import { renameMember } from '../db/identity/member-naming.js';
import { everyMember, listMembers, revokeMember, type MemberRow } from './members-admin.js';
import type { MemberRole } from './roles.js';
import type { Page } from '../read/scope.js';

/** A member the decision read as the target of a request, as they stood when it was decided. */
export interface AdmittedMember { id: string; revoked: boolean; linked: boolean; membershipRevision: number }

/** Who made a dashboard request and from where: what a device decision records and shows. */
export interface Visitor { source: string; sub: string; login: string }

/** The member who acts on people, with everything the decision resolved for them. */
export interface Administrator {
  env: ServerEnv;
  memberId: string;
  role: MemberRole;
  now: number;
  /** The admitted member a request acts on. It throws where the decision admitted none. */
  target: () => AdmittedMember;
  /** The existing member an invitation is for, or null for a new one. */
  recipient: AdmittedMember | null;
  /** The one Project a request names: the one an invitation binds to or a person is added to, or null. */
  projectId: string | null;
  visitor: () => Visitor;
}

const refusal = projectMemberRefusal.key;

const exit = projectExitRefusal.key;
/** What each refusal of an exit by the membership itself is told as. The others are of a start and refuse no exit. */
const EXIT_REFUSED: Partial<Record<typeof membershipRefusal.values[number], ProjectExitRefusal>> = {
  not_admin: exit.not_admin, self_only: exit.not_admin, target_not_live_person: exit.member_revoked, project_missing: exit.not_found,
  stale_revision: exit.revision_conflict, wrong_start_revision: exit.revision_conflict, membership_counter_mismatch: exit.revision_conflict,
};
/** Ends the membership of the person the decision admitted that began at `startRevision`, and never a later one. */
const exiting = (via: 'leave' | 'remove') => async ({ env, memberId, now, target, projectId }: Administrator, { startRevision }: { startRevision: number }) => {
  const person = target();
  if (projectId === null) throw new Error('Expected an admission to one Project');
  if (isSystemMember(person.id)) return { refused: exit.member_is_runtime };
  if (person.revoked) return { refused: exit.member_revoked };
  let ended;
  try {
    ended = await endMembership(env.db, { via, actorId: memberId, memberId: person.id, projectId, revision: person.membershipRevision, startRevision, now });
  } catch (error) {
    if (error instanceof ResourceWriteRefused) return { refused: exit.member_changed };
    if (error instanceof ProjectWriteRefused) return { refused: error.stillVisible ? exit.revision_conflict : exit.not_found };
    const refused = membershipRefusedAs(error);
    const told = refused === null ? undefined : EXIT_REFUSED[refused];
    if (told === undefined) throw error;
    return { refused: told };
  }
  if (ended.endedAt === now) emit({ kind: 'project_member_ended', via, memberId: person.id, projectId, actor: memberId });
  return { ended };
};

interface PageAsk { limit?: number; cursor?: string }

/** What people do to membership: invite, link, remove, sign a machine in, and hand over the Deployment. */
export const administrationOperations = {
  ...ownershipOperations,
  members: ({ env, now, role }: Administrator, ask: PageAsk): Promise<Page<MemberRow | PersonRow>> => role === 'admin' ? listMembers(env.db, now, ask) : peoplePage(env.db, ask),
  everyMember: ({ env, now }: Administrator) => everyMember(env.db, now),
  revokeMember: async ({ env, memberId, now, target }: Administrator) => ({ ...await revokeMember(env.db, target().id, memberId, now), actor: memberId }),
  async renameMember({ env, memberId, target }: Administrator, { name }: { name: string }) {
    const { id, revoked } = target();
    if (isSystemMember(id) || revoked || !await renameMember(env.db, id, name)) return null;
    emit({ kind: 'member_renamed', memberId: id, actor: memberId });
    return { memberId: id, name };
  },
  /** Creating a key withdraws the member's earlier unspent ones. It binds only while its issuer is still a live, linked admin. */
  async linkMember({ env, memberId, now, target }: Administrator) {
    const { id, revoked, linked } = target();
    if (isSystemMember(id)) return { refused: 'member_is_runtime' as const };
    if (revoked) return { refused: 'member_revoked' as const };
    if (linked) return { refused: 'member_linked' as const };
    const issued = await issueIdentityLinkAuthority(env.db, id, now, { issuedBy: memberId, ttlMs: ADMIN_IDENTITY_LINK_TTL_MS, replaceUnspent: true });
    if (issued === null) return null;
    emit({ kind: 'identity_link_issued', memberId: id, issuedBy: memberId });
    return { key: issued.key, expiresAt: issued.expiresAt };
  },
  /** The membership the request leaves the person with, whether this request added them or found them there. */
  async addProjectMember({ env, memberId, now, target, projectId }: Administrator) {
    const refuse = (code: ProjectMemberRefusal) => ({ refused: code });
    const person = target();
    if (projectId === null) throw new Error('Expected an admission to one Project');
    if (isSystemMember(person.id)) return refuse(refusal.member_is_runtime);
    if (person.revoked) return refuse(refusal.member_revoked);
    const revision = person.membershipRevision;
    let membership;
    try {
      membership = await changeMembership(env.db, { via: membershipVia.key.add, actorId: memberId, memberId: person.id, projectId, revision, now });
    } catch (error) {
      if (error instanceof ResourceWriteRefused) return refuse(refusal.member_changed);
      const refused = membershipRefusedAs(error);
      if (refused === membershipRefusal.key.project_archived) return refuse(refusal.project_archived);
      if (refused === membershipRefusal.key.stale_revision) return refuse(refusal.revision_conflict);
      throw error;
    }
    const written = membership.startRevision === revision + 1 && membership.addedBy === memberId && membership.addedAt === now;
    if (written) emit({ kind: 'project_member_added', memberId: person.id, projectId, actor: memberId });
    return { membership };
  },
  /** An administrator takes a person out of a Project. */
  removeProjectMember: exiting(membershipVia.key.remove),
  /** A person leaves a Project themselves. */
  leaveProject: exiting(membershipVia.key.leave),
  /** Dismisses the held work of one person in one Project, whether or not any is recorded. */
  async dismissHeldPerson({ env, memberId, now, target, projectId }: Administrator) {
    if (projectId === null) throw new Error('Expected an admission to one Project');
    await dismissHeldPerson(env.db, target().id, projectId, memberId, now);
    return { dismissed: true };
  },
  memberships: ({ env }: Administrator, { memberId, ...ask }: { memberId?: string } & Parameters<typeof membershipPage>[2]) => membershipPage(env.db, { memberId }, ask),
  /** The Projects the person who asks is in, archived ones too. */
  ownMemberships: ({ env, memberId }: Administrator, ask: Parameters<typeof membershipPage>[2]) => membershipPage(env.db, { memberId }, ask),
  projectMembers({ env, projectId }: Administrator, ask: Parameters<typeof membershipPage>[2]) {
    if (projectId === null) throw new Error('Expected an admission to one Project');
    return membershipPage(env.db, { projectId }, ask);
  },
  placement: ({ env }: Administrator) => placementSummary(env.db),
  unresolvedPlacements: ({ env }: Administrator, { source, ...ask }: { source: PlacementSource } & Parameters<typeof unresolvedPage>[2]) => unresolvedPage(env.db, source, ask),
  dismissPlacement: ({ env, memberId, now }: Administrator, { generation }: { generation: number }) => dismissPlacement(env.db, generation, memberId, now),
  invitations: ({ env, now }: Administrator, ask: PageAsk) => listInvitations(env.db, now, ask),
  /** A code for a person, or with a Project for a sandbox there, sponsored by the person named or by the administrator who asks. */
  async invite({ env, memberId, now, recipient, projectId }: Administrator, { role, ttlMs, name, projects = [] }: { role?: MemberRole; ttlMs: number; name?: string; projects?: readonly string[] }) {
    if (projectId !== null && role !== undefined) return { refused: 'sandbox_takes_no_role' as const };
    if (name !== undefined && (projectId !== null || recipient !== null)) return { refused: 'name_is_for_a_new_member' as const };
    if (projects.length > 0 && (projectId !== null || recipient !== null)) return { refused: 'projects_are_for_a_new_member' as const };
    if (projects.length > 0 && role === 'admin') return { refused: 'admin_sees_every_project' as const };
    if (projects.length > 0 && (await rows(env.db, inactiveAmong.bind(JSON.stringify(projects)))).length > 0) return { refused: projectMemberRefusal.key.project_archived };
    const issuer = { kind: 'member' as const, memberId };
    const invited = recipient?.id ?? (projectId === null ? null : memberId);
    const granted = projectId === null ? role ?? 'member' : null;
    try {
      const issued = await issueEnrollmentAuthority(env.db, now, projectId === null || invited === null
        ? { role: granted ?? 'member', ttlMs, issuer, memberId: invited, name, projects } : { ttlMs, issuer, memberId: invited, projectId });
      emit({ kind: 'invitation_issued', invitationId: issued.id, memberId: invited, createdBy: memberId });
      return { key: issued.key, id: issued.id, expiresAt: issued.expiresAt, role: granted, projectId };
    } catch (error) {
      const refused = error instanceof EnrollmentAuthorizationError && projectId !== null && invited !== null ? await sandboxRefusal(env.db, invited, projectId) : null;
      if (refused === null) throw error;
      return { refused };
    }
  },
  async revokeInvitation({ env, memberId, now }: Administrator, { id }: { id: string }) {
    const { revoked } = await revokeEnrollmentAuthority(env.db, id, now, memberId);
    if (revoked) emit({ kind: 'invitation_revoked', invitationId: id, actor: memberId });
    return { revoked, revokedBy: memberId };
  },
  previewDevice, approveDevice, denyDevice,
};
