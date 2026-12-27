import { dashboardPolicies } from '../auth/http-authorization.js';
import { emptyBody } from '../auth/members.js';
import { machineOperation } from '../auth/operation-handler.js';
import { sessions_ownSessionCount as ownSessionCount } from '../read/catalog/sessions.js';
import { OWN_SESSION_COUNT_MAX } from '@goondocks/myco-shared/member-protocol';
import { ok } from './scope.js';

/** `POST /members/sessions/count`: how many sessions the asking member uploaded to the named Project and still has there, at most `OWN_SESSION_COUNT_MAX`, or null where that is not known. */
export const handleOwnSessionCount = machineOperation(dashboardPolicies.machineMemory, async ({ db, projectId, memberId }, body) =>
  emptyBody(body) ?? ok({ persisted: true, count: await ownSessionCount(db, { projectId }, memberId, OWN_SESSION_COUNT_MAX) }));
