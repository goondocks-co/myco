import { offerStands, type Offer } from './invitation-offer.js';
import { invitedMemberships } from './project-memberships.js';
import { matchesEnrollment } from './enrollment.js';
import { MEMBER_ROLES_SQL } from '../../auth/roles.js';
import { enrollmentAuthorityPredicate } from '../auth/write-predicates.js';
import { FIRST_MEMBER_KEY, FIRST_OWNER_MEMBER_LABEL } from '../../core/ownership.js';
import { GITHUB_LOGIN_KEY_PREFIX, namesNobodySql } from './member-naming.js';
import { memberLive } from '../liveness.js';
import { assertion, read, refusalCode, write, type Bound } from '../index.js';
import { notDueForReclaim } from './authority-retention.js';
import { machineFreeForSql } from './machine-claim.js';
import { deploymentOwnerSql } from './ownership-policy.js';

export const JOIN_REFUSED = refusalCode('enrollment_join_refused');

/** The key is unspent, its issuer and recipient live, the machine unheld or this member's, and any device request approved for this machine. */
const joinAdmitted = assertion<[keyHash: string, now: number, memberId: string, machineId: string, kind: string]>({
  name: 'enrollment.joinAdmitted', refusal: JOIN_REFUSED,
  when: `EXISTS (SELECT 1 FROM enrollment_authorities a WHERE key_hash=?1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at>?2
      AND ${notDueForReclaim('a', '?2')}
      AND role IN (${MEMBER_ROLES_SQL}) AND ${matchesEnrollment('?5')}
      AND COALESCE(member_id,?3)=?3
      AND (member_id IS NULL OR ${memberLive('a.member_id')})
      AND (created_by_member IS NULL OR ${memberLive('a.created_by_member')})
      AND ${enrollmentAuthorityPredicate('a')})
    AND ${machineFreeForSql('?4', '?3')}
    AND NOT EXISTS (SELECT 1 FROM device_requests WHERE device_hash=?1 AND (machine_id<>?4 OR decision IS NOT 'approved'))`,
});
/** A new person's row, at the role their code grants, under the name it was made for, else their id, and with what they accepted. */
const joinMember = write<[memberId: string, now: number, keyHash: string, accepted: string | null]>({
  name: 'enrollment.joinMember',
  sql: `INSERT OR IGNORE INTO members(id,label,created_at,revoked_at,role,accepted_at,accepted)
    SELECT ?1,COALESCE(invitee_name,?1),?2,NULL,role,CASE WHEN ?4 IS NULL THEN NULL ELSE ?2 END,?4 FROM enrollment_authorities WHERE key_hash=?3`,
});
/** A sign-in asks for the machine's capture folders, so its claim holds none until somebody answers. */
const joinMachineClaim = write<[machineId: string, memberId: string, now: number, label: string | null]>({
  name: 'enrollment.joinMachineClaim',
  sql: 'INSERT OR IGNORE INTO machine_claims(machine_id,member_id,claimed_at,label,folders_asked) SELECT ?1,?2,?3,?4,1',
});
const joinSpend = write<[now: number, runtime: string, keyHash: string], { id: string }>({
  name: 'enrollment.joinSpend',
  sql: 'UPDATE enrollment_authorities SET used_at=?1,used_by_runtime=?2 WHERE key_hash=?3 AND used_at IS NULL AND revoked_at IS NULL RETURNING id',
});
const joinIdentity = read<[loginKeyPrefix: string, tokenId: string, placeholder: string, receiptKey: string], { role: unknown; memberLabel: string | null; owner: number }>({
  name: 'enrollment.joinIdentity',
  sql: `SELECT m.role AS role,COALESCE((SELECT value FROM schema_meta WHERE key=?1||m.github_id),
      CASE WHEN NOT ${namesNobodySql('m', '?3', '?4')} THEN m.label END) AS memberLabel,${deploymentOwnerSql('m.id')} AS owner
    FROM member_credentials c JOIN members m ON m.id=c.member_id WHERE c.id=?2`,
});

interface JoinFacts { keyHash: string; now: number; memberId: string; machineId: string; kind: string; runtimeLabel: string | null;
  /** For a new person: what the invitation offered when they accepted it. */
  offer: Offer | null;
}

/** One join's statements for the caller's `commitNamed`: the admission first, so a refusal leaves no member, claim, credential or spend. A sandbox belongs to the person who sponsors it and adds no member. A new person is put in the Projects they accepted with the invitation. */
export function joinWrites(facts: JoinFacts): { admitted: Bound; member: readonly Bound[]; claim: Bound; spend: Bound<{ id: string }> } {
  const { keyHash, now, memberId, machineId, kind, runtimeLabel, offer } = facts;
  return {
    admitted: joinAdmitted.bind(keyHash, now, memberId, machineId, kind),
    member: kind === 'sandbox' ? [] : [
      ...(offer === null ? [] : [offerStands(keyHash, offer.row)]),
      joinMember.bind(memberId, now, keyHash, offer === null ? null : JSON.stringify(offer.shown)),
      ...(offer === null || offer.row.created_by_member === null ? []
        : invitedMemberships({ memberId, projectIds: offer.projects.map(project => project.projectId), actorId: offer.row.created_by_member, now })),
    ],
    claim: joinMachineClaim.bind(machineId, memberId, now, runtimeLabel),
    spend: joinSpend.bind(now, machineId, keyHash),
  };
}

export const joinIdentityRead = (tokenId: string): Bound<{ role: unknown; memberLabel: string | null; owner: number }, 'read'> => joinIdentity.bind(GITHUB_LOGIN_KEY_PREFIX, tokenId, FIRST_OWNER_MEMBER_LABEL, FIRST_MEMBER_KEY);
