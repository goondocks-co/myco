import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { credentialPurpose } from '@goondocks/myco-shared/vocabulary';
import { joinRefusal, sharingCodes } from '@goondocks/myco-shared/member-protocol';
import { commitNamed, refused } from '../db/index.js';
import { OFFER_CHANGED } from '../db/identity/invitation-offer.js';
import { JOIN_REFUSED, joinIdentityRead, joinWrites } from '../db/identity/join.js';
import { toBase64Url } from '../base64.js';
import type { RelationalStore } from '../core/adapters.js';
import { MEMBER_ID_PREFIX } from '../constants.js';
import { emit, StorageContractError } from '../telemetry.js';
import { enrollmentRefused, enrollmentTarget, explainEnrollment, presentedKey } from './enrollment.js';
import { invitationOffer } from './invitation-offer.js';
import { asMemberRole } from './roles.js';
import { mintWrite, type CredentialIssue } from './tokens.js';
import { stampRequestWrite } from '../core/activity.js';
import { sha256Hex } from '../hash.js';

/** Bytes of randomness in a server-named member id. */
const MEMBER_ID_BYTES = 12;

type JoinRefusal = typeof joinRefusal.values[number];

/** What a Myco too old to show what joining shares prints: it sends nothing accepted. */
const UNACCEPTED = { code: sharingCodes.unaccepted, reason: 'this invitation says what joining shares, and this Myco is too old to show it. Update it with `myco update`, then run the same command again. The invitation is still unused' };
const CHANGED = { code: sharingCodes.changed, reason: 'what joining shares has changed since you were shown it. Run the command again to read it. The invitation is still unused' };

/** What a joining machine presents, decoded: its key, the machine it is and what runs on it. */
export interface JoinRequest {
  key: string;
  machineId: string;
  runtimeLabel?: string;
  runtimeKind?: string;
  /** The caller expects the key to be bound to one Project. */
  forProject?: boolean;
  /** For a new person: the value that stands for what they were shown and accepted. */
  accepted?: string;
}

/** Exchanges admitted enrollment evidence for an attributable machine credential in one transaction: a person's, or one bound to the code's Project for a sandbox. A refused join leaves the key and identity records unchanged. */
export async function joinMember({ db, now }: { db: RelationalStore; now: number }, { key, machineId, forProject = false, accepted, ...runtime }: JoinRequest, source: 'device' | 'invitation' = 'invitation') {
  const { runtimeLabel = null, runtimeKind = null } = runtime;
  const refuseJoin = (code: JoinRefusal, reason: string) => {
    emit({ kind: 'join_refused', machineId, reason: code });
    return { joined: false as const, code, reason };
  };
  const presented = presentedKey(key, { device: source === 'device', forProject });
  if ('refused' in presented) return refuseJoin(presented.refused.code, presented.refused.reason);
  const { kind } = presented;
  const keyHash = await sha256Hex(MYCO_TOKENS[kind].digestInput(key));
  const invitation = await enrollmentTarget(db, keyHash, kind);
  const memberId = invitation?.memberId ?? `${MEMBER_ID_PREFIX}${toBase64Url(crypto.getRandomValues(new Uint8Array(MEMBER_ID_BYTES)))}`;
  /** Why the key itself is refused, which is said ahead of anything else, or null where it is not. */
  const keyRefused = async () => {
    const explained = await explainEnrollment(db, key, now, { forProject, memberId, device: kind === 'device' });
    return explained.admissible ? null : enrollmentRefused(explained.reason);
  };
  const offer = kind === 'invitation' && invitation?.memberId === null ? await invitationOffer(db, keyHash, invitation.role) : null;
  if (offer !== null && offer.accept !== accepted) {
    const { code, reason } = await keyRefused() ?? (accepted === undefined ? UNACCEPTED : CHANGED);
    return refuseJoin(code, reason);
  }

  // A sandbox key that names no code is refused by the admission, so what it would have been issued as is never stored.
  const issue: CredentialIssue = kind === 'sandbox' && invitation?.projectId ? { purpose: credentialPurpose.key.sandbox, projectId: invitation.projectId, enrollmentId: invitation.id }
    : { purpose: credentialPurpose.key.person };
  const { statement: credential, issued } = await mintWrite(db, { memberId, machineId }, now, issue, { runtimeLabel, runtimeKind });
  const { admitted, member, claim, spend } = joinWrites({ keyHash, now, memberId, machineId, kind, runtimeLabel, offer });

  let identityRow: { role?: unknown; memberLabel?: string | null; owner?: number } | undefined;
  try {
    const committed = await commitNamed(db, {
      admitted, member, claim, credential, spend,
      // Only a committed credential advances the activity clock.
      stamp: stampRequestWrite(now),
      identity: joinIdentityRead(issued.tokenId),
    });
    if (committed.spend.results.length !== 1) throw new StorageContractError(`join spent ${committed.spend.results.length} authorities`);
    identityRow = committed.identity.results[0];
  } catch (error) {
    if (refused(error, OFFER_CHANGED)) return refuseJoin(CHANGED.code, CHANGED.reason);
    if (!refused(error, JOIN_REFUSED)) throw error;
    // Enrollment refusals precede identity refusals.
    const { code, reason } = await keyRefused() ?? { code: joinRefusal.key.identity_claimed, reason: 'machine identity belongs to another member' };
    return refuseJoin(code, reason);
  }

  const committedRole = asMemberRole(identityRow?.role);
  if (committedRole === null) throw new StorageContractError(`credential ${issued.tokenId} inserted but names no member`);

  for (const { projectId } of offer?.row.created_by_member ? offer.projects : []) emit({ kind: 'project_member_added', memberId, projectId, actor: offer!.row.created_by_member! });
  emit({ kind: 'member_joined', memberId, tokenId: issued.tokenId, machineId, enrollmentId: invitation?.id });
  return {
    memberLabel: identityRow?.memberLabel ?? null, owner: identityRow?.owner === 1,
    joined: true as const, memberId, token: issued.token, tokenId: issued.tokenId, expiresAt: issued.expiresAt,
    role: committedRole, projectId: invitation?.projectId ?? null,
  };
}
