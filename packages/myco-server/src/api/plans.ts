/**
 * A Project's plans, read across its sessions.
 *
 * The session surface already serves a session's own plans, and the MCP tool
 * serves the ones a runtime asks for. This serves the reader who wants the
 * Project's plans as one list: what is in progress, what someone abandoned, and what
 * a session produced weeks ago.
 *
 * All three callers read through `read/catalog/plans.ts`: a list carries a plan's
 * metadata, preview, progress and tags, and only a plan's own read carries its body. The status write is NOT
 * here: a plan's status is set through the session route that already owns it, so
 * there is one write path for a plan's status and this surface stays a read.
 *
 * An empty list is an answer. A Project that has produced no plan answers 200 with
 * none, and 404 names only a Project this caller may not see.
 */
import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectRead } from '../auth/operation-handler.js';
import { notFound, ok } from './scope.js';
import {
  plans_getPlan as getPlan,
  plans_pageProjectPlans as pageProjectPlans,
  plans_PLAN_STATUS_MESSAGE as PLAN_STATUS_MESSAGE,
  plans_WRITABLE_PLAN_STATUSES as WRITABLE_PLAN_STATUSES,
} from '../read/catalog/plans.js';
import { clampLimit, MAX_PAGE } from './intelligence.js';

/** The refusal of a cursor this list did not issue. */
const PROJECT_PLAN_CURSOR_REFUSAL = 'malformed cursor: this list pages by "<instant>:<planKey>" exactly as its last answer returned it in `cursor`. '
  + 'Nothing was read: request the first page again with the same status and no cursor.';

/**
 * The plans this Project holds, newest edit first, a page at a time (`cursor` names the next, `hasMore` says one
 * follows), optionally one status. Each row is the plan's metadata, a preview and its progress; the body is read from
 * the plan's own route.
 * Cursors mark a position, not a snapshot: a plan edited between pages moves to the head and may be absent from
 * the continuation; a fresh first page shows it.
 *
 * A status outside the catalogue is refused rather than answered empty: a filter
 * nothing matches and a filter nothing could match read the same on a page, and
 * only one of them is the caller's mistake.
 */
export const handleProjectPlans = projectRead(dashboardPolicies.plan, ({ searchParams }) => {
  const status = searchParams.get('status');
  if (status !== null && !WRITABLE_PLAN_STATUSES.has(status)) return Response.json({ error: 'bad_request', reason: PLAN_STATUS_MESSAGE }, { status: 400 });
  const cursor = searchParams.get('cursor');
  return {
    ...(status === null ? {} : { status }),
    limit: clampLimit(searchParams.get('limit')),
    ...(cursor === null ? {} : { cursor }),
  };
}, ({ db, key }) => options => pageProjectPlans(db, key, options), page => {
  if (page === null) return Response.json({ error: 'bad_request', reason: PROJECT_PLAN_CURSOR_REFUSAL }, { status: 400 });
  return ok({ plans: page.rows, cursor: page.cursor, hasMore: page.cursor !== null, maxPage: MAX_PAGE });
});

export const handleProjectPlan = projectRead(dashboardPolicies.plan, ({ params }) => params.planKey,
  ({ db, key }) => async planKey => {
    const plan = await getPlan(db, key, planKey);
    return plan === null ? notFound() : { plan, projectId: key.projectId };
  });
