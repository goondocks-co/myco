import { credentialPurpose } from '@goondocks/myco-shared/vocabulary';
import { ENROLLMENT_TTL_MS, EnrollmentAuthorizationError } from '../auth/enrollment.js';
import { administration, deploymentSummary, ownResource } from '../auth/operation-handler.js';
import type { CredentialAsk } from '../auth/own-resources.js';
import { displayName, DISPLAY_NAME_MAX } from './display-name.js';
import { badRequest, notFound, ok } from './scope.js';
import { isProjectId } from '@goondocks/myco-shared/member-protocol';
import { MAX_PROJECTS, MINUTE_MS } from '../constants.js';
import { asMemberRole, forbiddenToMember } from '../auth/roles.js';
import { paging } from './sessions.js';
import { decodeProjectCursor, PROJECT_CURSOR_REFUSAL } from '../read/project-cursor.js';

/** The longest invitation the dashboard mints, in minutes: one day. */
const MAX_INVITATION_MINUTES = 1440;

/** `GET /api/sharing`: what this server's machines share and its own terms, for everyone on it. */
export const handleSharing = deploymentSummary('sharing', () => undefined);

export const handleMembers = administration('members', ({ searchParams }) => paging({ searchParams }), ({ rows, cursor }) => ok({ members: rows, cursor }));

/** `POST /api/members/{memberId}/revoke`: flat, attributed, and never the last linked member. */
export const handleRevokeMember = administration('revokeMember', () => undefined, result => {
  if (result.ok) return ok({ revoked: true, revokedBy: result.actor });
  return result.reason === 'absent' ? notFound() : Response.json({ error: result.reason }, { status: 409 });
});

/** `PATCH /api/members/{memberId} {name}`: what an administrator calls a person, which every member then reads. */
export const handleRenameMember = administration('renameMember', ({ form, fields }) => {
  if (form !== 'object') return badRequest('body must be a JSON object');
  const name = displayName(fields.name);
  return name === null ? badRequest(`name must be 1 to ${DISPLAY_NAME_MAX} printable characters`) : { name };
}, renamed => renamed === null ? notFound() : ok(renamed));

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
 * `POST /api/enrollment {memberId?, ttlMinutes?, role?, projectId?, name?, projects?}`: an
 * invitation for a new member, or for another runtime of an existing one. The
 * key is answered once.
 *
 * `name` is what the new member is called from the moment they join; only an invitation for a new one takes it.
 * `projects` are the active Projects that person is put in as they join; an administrator sees every one, so theirs names none.
 * `role` defaults to `member`. An existing member keeps their effective authority.
 * Invitations that grant admin or owner authority require the owner. With
 * `projectId` the key signs a sandbox in to that one active Project, as
 * `memberId` or else the administrator who asks: it takes no `role`, and the
 * person it names must be an administrator or a member of the Project. A key
 * without a Project admits a person, and neither kind works for the other. The decision
 * reads the member and the Project, so a missing one is answered before the rest of the body is judged.
 */
export const handleMintInvitation = administration('invite', ({ form, fields: { ttlMinutes, role, name: given, projects }, unreadableRecipient }) => {
  if (form !== 'object') return badRequest('body must be a JSON object');
  if (unreadableRecipient) return badRequest('memberId must match the member-id grammar');
  if (ttlMinutes !== undefined && (typeof ttlMinutes !== 'number' || !Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > MAX_INVITATION_MINUTES))
    return badRequest(`ttlMinutes must be an integer from 1 to ${MAX_INVITATION_MINUTES}`);
  const name = given === undefined ? undefined : displayName(given);
  if (name === null) return badRequest(`name must be 1 to ${DISPLAY_NAME_MAX} printable characters`);
  if (projects !== undefined && !(Array.isArray(projects) && projects.length <= MAX_PROJECTS && projects.every(id => typeof id === 'string' && isProjectId(id))))
    return badRequest(`projects must be a list of at most ${MAX_PROJECTS} project ids`);
  const granted = role === undefined ? undefined : asMemberRole(role);
  return granted === null ? badRequest('role must be admin or member') : { role: granted, name, projects: projects as string[] | undefined, ttlMs: ttlMinutes === undefined ? ENROLLMENT_TTL_MS : ttlMinutes * MINUTE_MS };
}, issued => {
  if (!('refused' in issued)) return Response.json(issued, { status: 201 });
  if (issued.refused === 'name_is_for_a_new_member') return badRequest('only an invitation for a new member takes a name');
  if (issued.refused === 'projects_are_for_a_new_member') return badRequest('only an invitation for a new member takes projects');
  if (issued.refused === 'admin_sees_every_project') return badRequest('an administrator sees every project: leave out projects');
  return issued.refused === 'sandbox_takes_no_role' ? badRequest('a sandbox takes no role: leave out role or projectId') : Response.json({ error: issued.refused }, { status: 409 });
}, error => {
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
