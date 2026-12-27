/** What a member asks about the sessions that are their own: how many a Project holds, and to delete them. */
import { OWN_SESSION_COUNT_MAX } from '@goondocks/myco-shared/member-protocol';
import { OWN_DELETIONS_MAX } from '@goondocks/myco-shared/session-deletion';
import { dashboardPolicies } from '../auth/http-authorization.js';
import { emptyBody } from '../auth/members.js';
import { machineOperation, projectCommand, projectRead } from '../auth/operation-handler.js';
import { sessions_ownSessionCount as ownSessionCount } from '../read/catalog/sessions.js';
import { badRequest, ok } from './scope.js';

/** `POST /members/sessions/count`: how many sessions the asking member uploaded to the named Project and still has there, at most `OWN_SESSION_COUNT_MAX`, or null where that is not known. */
export const handleOwnSessionCount = machineOperation(dashboardPolicies.machineMemory, async ({ db, projectId, memberId }, body) =>
  emptyBody(body) ?? ok({ persisted: true, count: await ownSessionCount(db, { projectId }, memberId, OWN_SESSION_COUNT_MAX) }));

/** The sessions a request names, or a refusal of none, of too many, or of anything that names no session. */
function chosen(ids: readonly unknown[]): readonly string[] | Response {
  if (ids.length === 0) return badRequest('Name at least one session.');
  if (ids.length > OWN_DELETIONS_MAX) return badRequest(`Name at most ${OWN_DELETIONS_MAX} sessions; this request names ${ids.length}. Send the rest in another request.`);
  return ids.every((id): id is string => typeof id === 'string' && id !== '') ? ids : badRequest('Every session must be named by its id.');
}

/** What deleting the named sessions would take and leave, of those that are the reader's alone, and how many are not. */
export const handleOwnDeletionPreview = projectRead(dashboardPolicies.processed, ({ searchParams }) => chosen(searchParams.getAll('session')),
  ({ ownDeletionPreview }) => ownDeletionPreview);

/** Deletes those of the named sessions that are the member's alone, and answers how many it did not delete and why. */
export const handleDeleteOwnSessions = projectCommand('deleteOwnSessions', ({ fields }) => chosen(Array.isArray(fields.sessionIds) ? fields.sessionIds : []),
  outcome => Response.json(outcome, { status: 202 }));
