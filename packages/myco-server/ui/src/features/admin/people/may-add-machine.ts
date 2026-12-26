import type { MemberRow } from '../wire';

/**
 * Whether the viewer, an administrator, may make a machine link for this person, as the server decides it: the owner for
 * anyone, and any other administrator only for a member, since a link signs a machine in with that person's own authority.
 */
export const mayAddMachineFor = (member: Pick<MemberRow, 'role' | 'effectiveRole'>, isOwner: boolean): boolean =>
  isOwner || (member.effectiveRole ?? member.role) === 'member';
