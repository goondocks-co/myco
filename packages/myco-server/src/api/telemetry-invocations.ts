import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectRead } from '../auth/operation-handler.js';
import { invocationsForSession, type InvocationCursor } from '../core/telemetry-invocations.js';
import { badRequest, notFound, sessionInScope } from './scope.js';

/** Project-scoped exact invocation reports retain their own sender times. */
export const handleSessionInvocations = projectRead(dashboardPolicies.processed, ({ params, searchParams }) => {
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(params.sessionId);
  } catch {
    return notFound();
  }
  return { sessionId, raw: searchParams.get('cursor') };
}, ({ db, key }) => async ({ sessionId, raw }) => {
  if (!(await sessionInScope(db, key, sessionId))) return notFound();
  let cursor: InvocationCursor | undefined;
  if (raw !== null) {
    const parts = /^(0|[1-9]\d*):([0-9a-f]{32}):([0-9a-f]{16}):(tk_[A-Za-z0-9_-]{16})$/.exec(raw);
    if (parts === null || !Number.isSafeInteger(Number(parts[1])))
      return badRequest('malformed invocation cursor; request the first page without cursor');
    cursor = { startAt: Number(parts[1]), traceId: parts[2]!, spanId: parts[3]!, keyId: parts[4]! };
  }
  return invocationsForSession(db, key.projectId, sessionId, cursor);
}, page => {
  return Response.json({
    rows: page.rows,
    nextCursor:
      page.nextCursor === null
        ? null
        : [
            page.nextCursor.startAt,
            page.nextCursor.traceId,
            page.nextCursor.spanId,
            page.nextCursor.keyId,
          ].join(':'),
  });
});
