import type { ServerEnv } from '../core/adapters.js';
import { badRequest, notFound } from '../api/scope.js';
import { forbiddenToMember } from './roles.js';
import { authorize, authorizeOperation, memberSubjectOf, type AuthorizationDeclaration, type AuthorizationResource, type AuthorizationSubject, type Action, type RESOURCE_ACTIONS, type RESOURCE_RESOLVERS } from './authorization.js';
import type { Principal, AdmittedInput, Denial } from './operation-input.js';
import { readAuthorization } from '../db/auth/authorization.js';

export function httpPolicy<const S extends Exclude<AuthorizationDeclaration['source'], { kind: 'argumentThenHeader' }>, R extends AuthorizationDeclaration['resource']>(
  source: S, resource: R, action: typeof RESOURCE_ACTIONS[NoInfer<R>][number] | (Exclude<AuthorizationDeclaration['action'], Action> & { actions: readonly (typeof RESOURCE_ACTIONS[NoInfer<R>][number])[] }),
  resolver: typeof RESOURCE_RESOLVERS[NoInfer<R>][number], subjects: AuthorizationDeclaration['subjects'] = ['member']) {
  return { source, resource, action, resolver, subjects, transport: 'http' as const };
}

export const RUN_CANCEL_POLICY = httpPolicy({ kind: 'path' }, 'run', 'cancel', 'run');

export const invitationAction = {
  actions: ['admin', 'owner'],
  resolve: (input, resource) => {
    if (input.role !== undefined && input.role !== 'member' && input.role !== 'admin') return null;
    if (resource?.grantedRole === 'admin' || resource?.grantedRole === 'owner' || input.role === 'admin') return 'owner';
    return input.memberId !== undefined && resource === undefined ? null : 'admin';
  },
} satisfies AuthorizationDeclaration['action'];

export const memberRevocationAction = {
  actions: ['admin', 'owner'], resolve: (_input, resource) => resource === undefined ? null : resource.grantedRole === 'admin' || resource.grantedRole === 'owner' ? 'owner' : 'admin',
} satisfies AuthorizationDeclaration['action'];

export const runDispatchAction = {
  actions: ['dispatch', 'admin'], resolve: input => input.fresh === true ? 'admin' : 'dispatch',
} satisfies AuthorizationDeclaration['action'];

/** A member's identity, read with the resource in one snapshot; a subject that is not a member arrives resolved. */
export type HttpPrincipal = AuthorizationSubject | { memberId: string };
const isResolved = (principal: HttpPrincipal): principal is AuthorizationSubject => 'kind' in principal;

/** Credential collections apply the individual read policy before pagination. */
export async function credentialListScope(env: ServerEnv, principal: HttpPrincipal): Promise<{ memberId?: string; excludedMemberId?: string }> {
  const snapshot = await readAuthorization(env.db, { ...(isResolved(principal) ? {} : { subjectMember: principal.memberId }), ownership: true });
  const subject = isResolved(principal) ? principal : memberSubjectOf(snapshot, principal.memberId, 'http');
  const resource: AuthorizationResource = { kind: 'credential', deploymentId: snapshot.deploymentId, exists: true };
  if (!authorize(subject, 'read', { ...resource, ownerMemberId: subject.memberId })) throw new Error('Credential collection access refused');
  if (!authorize(subject, 'read', resource)) return { memberId: subject.memberId };
  const owner = snapshot.ownership?.memberId;
  return owner && !authorize(subject, 'read', { ...resource, protectedOwner: true, ownerMemberId: owner }) ? { excludedMemberId: owner } : {};
}

export function authorizeHttp(env: ServerEnv | undefined, declaration: AuthorizationDeclaration | undefined, principal: Principal, input: AdmittedInput, now: number) {
  return authorizeOperation(env?.db, declaration?.transport === 'http' ? declaration : undefined, principal, input, now);
}

export function sessionRefusal(refusal: Denial, memberId?: string): Response {
  switch (refusal.code) {
    case 'malformed': return badRequest(refusal.message);
    case 'not_admin': case 'ended': case 'unserved': return forbiddenToMember();
    case 'fresh_needs_admin': return Response.json({ error: refusal.code }, { status: 403 });
    case 'owner_pending': case 'member_revoked': return Response.json({ error: refusal.code }, { status: 409 });
    case 'not_owner': return Response.json({ error: refusal.code }, { status: 403 });
    case 'credential_edit': return Response.json({ revoked: false, revokedBy: memberId });
    case 'not_claimant': return Response.json({ applied: false, reason: 'forbidden', detail: 'only the member this machine belongs to reaches its settings' }, { status: 403 });
    default: return notFound();
  }
}
