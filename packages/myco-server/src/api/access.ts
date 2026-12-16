import { credentialPurpose } from '@goondocks/myco-shared/vocabulary';
import { ENROLLMENT_TTL_MS, EnrollmentAuthorizationError } from '../auth/enrollment.js';
import { administration, ownResource } from '../auth/operation-handler.js';
import type { CredentialAsk } from '../auth/own-resources.js';
import { badRequest, notFound, ok } from './scope.js';
import { MINUTE_MS } from '../constants.js';
import { asMemberRole, forbiddenToMember } from '../auth/roles.js';
import { paging } from './sessions.js';
import { decodeProjectCursor, PROJECT_CURSOR_REFUSAL } from '../read/project-cursor.js';

/** The longest invitation the dashboard mints, in minutes: one day. */
const MAX_INVITATION_MINUTES = 1440;

export const handleMembers = administration('members', ({ searchParams }) => paging({ searchParams }), ({ rows, cursor }) => ok({ members: rows, cursor }));

/** `POST /api/members/{memberId}/revoke`: flat, attributed, and never the last linked member. */
export const handleRevokeMember = administration('revokeMember', () => undefined, result => {
  if (result.ok) return ok({ revoked: true, revokedBy: result.actor });
  return result.reason === 'absent' ? notFound() : Response.json({ error: result.reason }, { status: 409 });
});

/**
 * `POST /api/members/{memberId}/link-github`: an admin creates a one-time key
 * that links a GitHub account to the member they name. The member opens it,
 * signs in with GitHub, and confirms; the admin's act authorises the link and
 * the member's sign-in proves the account. Answered once.
 */
export const handleIssueMemberLink = administration('linkMember', () => undefined, issued => {
  if (issued === null) return forbiddenToMember();
  return 'refused' in issued ? Response.json({ error: issued.refused }, { status: 409 }) : Response.json(issued, { status: 201 });
});

export const handleInvitations = administration('invitations', ({ searchParams }) => paging({ searchParams }), ({ rows, cursor }) => ok({ invitations: rows, cursor }));

/**
 * `POST /api/enrollment {memberId?, ttlMinutes?, role?, projectId?}`: an
 * invitation for a new member, or for another runtime of an existing one. The
 * key is answered once.
 *
 * `role` defaults to `member`. An existing member keeps their effective authority.
 * Invitations that grant admin or owner authority require the owner. `projectId` binds
 * the invitation to one Project, which a sandbox requires and a person does
 * not — an invitation without one admits a person to the Deployment, and a
 * sandbox presenting it is refused rather than bound to a guess. The decision
 * reads the member and the Project, so a missing one is answered before the rest of the body is judged.
 */
export const handleMintInvitation = administration('invite', ({ form, fields: { ttlMinutes, role = 'member' }, unreadableRecipient }) => {
  if (form !== 'object') return badRequest('body must be a JSON object');
  if (unreadableRecipient) return badRequest('memberId must match the member-id grammar');
  if (ttlMinutes !== undefined && (typeof ttlMinutes !== 'number' || !Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > MAX_INVITATION_MINUTES))
    return badRequest(`ttlMinutes must be an integer from 1 to ${MAX_INVITATION_MINUTES}`);
  const granted = asMemberRole(role);
  return granted === null ? badRequest('role must be admin or member') : { role: granted, ttlMs: ttlMinutes === undefined ? ENROLLMENT_TTL_MS : ttlMinutes * MINUTE_MS };
}, issued => Response.json(issued, { status: 201 }), error => {
  if (error instanceof EnrollmentAuthorizationError) return error.recipientChanged ? Response.json({ error: 'revision_conflict' }, { status: 409 }) : forbiddenToMember();
  throw error;
});

export const handleRevokeInvitation = administration('revokeInvitation', ({ id }) => ({ id }));

/**
 * The Deployment's credentials, paginated under the individual credential read policy.
 * `token_hash` is never selected.
 */
export const handleCredentials = ownResource('credentials', ({ searchParams }): CredentialAsk | Response => {
  const page = paging({ searchParams });
  if (page instanceof Response) return page;
  const purpose = searchParams.get('purpose');
  if (purpose !== null && !credentialPurpose.has(purpose)) return badRequest(`purpose must be one of ${credentialPurpose.values.join(', ')}`);
  return { ...page, purpose: purpose ?? undefined };
});

export const handleRevokeCredential = ownResource('revokeCredential', () => undefined);

/** What one credential wrote, across every Project: any credential's to an admin, and only a member's own to a member. */
export const handleCredentialActivity = ownResource('credentialActivity',
  ({ searchParams }) => paging({ searchParams }, { decode: decodeProjectCursor, refusal: PROJECT_CURSOR_REFUSAL }));
