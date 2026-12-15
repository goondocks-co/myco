import { keyLifetimeDays, KEY_DAYS_ERROR } from '@goondocks/myco-shared/key-lifetime';
import type { ServerEnv } from '../core/adapters.js';
import type { OwnerContext } from '../context.js';
import {
  GRANT_LABEL_MAX, GRANT_LABEL_PATTERN,
  issueExternalGrant, listExternalGrants, revokeExternalGrant, rotateExternalGrant,
} from '../auth/grants.js';
import { badRequest, notFound, ok, readJsonObject, resolveProjectScope } from './scope.js';
import { paging } from './sessions.js';

/** Every grant of the Project, live and revoked. Never a key. */
export async function handleGrants(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const page = paging(ctx.url);
  if (page instanceof Response) return page;
  const { rows, cursor } = await listExternalGrants(env.db, scope, page);
  return ok({ grants: rows, cursor });
}

/**
 * `POST /api/projects/{projectId}/grants {label?, expires_in_days?}`: a grant
 * for this Project. The key is answered once.
 *
 * A grant always ends: naming no window takes the default rather than living
 * forever, and a named window is held to the same bounds a person can read off
 * the refusal.
 */
export async function handleMintGrant(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const body = await readJsonObject(ctx.request);
  if (body === null) return badRequest('body must be a JSON object');
  let label: string | null = null;
  if (body.label !== undefined) {
    if (typeof body.label !== 'string' || !GRANT_LABEL_PATTERN.test(body.label)) return badRequest(`label must be 1 to ${GRANT_LABEL_MAX} printable characters`);
    label = body.label;
  }
  const ttlDays = keyLifetimeDays(body.expires_in_days);
  if (ttlDays === null) return badRequest(KEY_DAYS_ERROR);
  const issued = await issueExternalGrant(env.db, scope, label, ctx.member.id, ctx.now, ttlDays);
  return Response.json({ key: issued.key, id: issued.id, expiresAt: issued.expiresAt }, { status: 201 });
}

/** Issues a successor and ends the predecessor in one step; the new key is answered once, and keeps the predecessor's window. */
export async function handleRotateGrant(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const issued = await rotateExternalGrant(env.db, scope, ctx.params.grantId, ctx.member.id, ctx.now);
  if (issued === null) return notFound();
  return Response.json({ key: issued.key, id: issued.id, expiresAt: issued.expiresAt, rotatedFrom: ctx.params.grantId }, { status: 201 });
}

export async function handleRevokeGrant(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const result = await revokeExternalGrant(env.db, scope, ctx.params.grantId, ctx.member.id, ctx.now);
  return ok({ revoked: result.revoked, revokedBy: ctx.member.id });
}
