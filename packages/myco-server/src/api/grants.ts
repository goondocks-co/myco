import { keyLifetimeDays, KEY_DAYS_ERROR } from '@goondocks/myco-shared/key-lifetime';
import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectCommand, projectRead } from '../auth/operation-handler.js';
import { GRANT_LABEL_MAX, GRANT_LABEL_PATTERN, listExternalGrants } from '../auth/grants.js';
import { badRequest, notFound, ok } from './scope.js';
import { paging } from './sessions.js';

/** Every grant of the Project, live and revoked. Never a key. */
export const handleGrants = projectRead(dashboardPolicies.grants, query => paging(query),
  ({ db, key }) => page => listExternalGrants(db, key, page), ({ rows, cursor }) => ok({ grants: rows, cursor }));

/**
 * `POST /api/projects/{projectId}/grants {label?, expires_in_days?}`: a grant
 * for this Project. The key is answered once.
 *
 * A grant always ends: naming no window takes the default rather than living
 * forever, and a named window is held to the same bounds a person can read off
 * the refusal.
 */
export const handleMintGrant = projectCommand('issueGrant', ({ form, fields }) => {
  if (form !== 'object') return badRequest('body must be a JSON object');
  let label: string | null = null;
  if (fields.label !== undefined) {
    if (typeof fields.label !== 'string' || !GRANT_LABEL_PATTERN.test(fields.label)) return badRequest(`label must be 1 to ${GRANT_LABEL_MAX} printable characters`);
    label = fields.label;
  }
  const ttlDays = keyLifetimeDays(fields.expires_in_days);
  return ttlDays === null ? badRequest(KEY_DAYS_ERROR) : { label, ttlDays };
}, ({ key, id, expiresAt }) => Response.json({ key, id, expiresAt }, { status: 201 }));

/** Issues a successor and ends the predecessor in one step; the new key is answered once, and keeps the predecessor's window unless `expires_in_days` names another. */
export const handleRotateGrant = projectCommand('rotateGrant', ({ form, params: { grantId }, fields: { expires_in_days: days } }) => {
  // An unreadable body may name a lifetime, and a replacement ends the current key at once.
  if (form !== 'object' && form !== 'none') return badRequest('The key was not replaced: its new lifetime could not be read. Name a number of days, or nothing to keep the same number.');
  const ttlDays = days === undefined ? undefined : keyLifetimeDays(days);
  return ttlDays === null ? badRequest(KEY_DAYS_ERROR) : { grantId, ttlDays };
}, (issued, { input }) =>
  issued === null ? notFound() : Response.json({ key: issued.key, id: issued.id, expiresAt: issued.expiresAt, rotatedFrom: input.grantId }, { status: 201 }));

export const handleRevokeGrant = projectCommand('revokeGrant', ({ params }) => params.grantId,
  ({ revoked }, { memberId }) => ok({ revoked, revokedBy: memberId }));
