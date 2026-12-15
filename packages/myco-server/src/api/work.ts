/**
 * `GET /api/work`: Myco's work over a window of instants, across Projects, optionally only the Projects named.
 *
 * Today lists the first page of runs beside the day's sessions. Myco's work groups the same counts by outcome,
 * retrieves later evidence pages by cursor, and adds upkeep and cost. Named windows answer full-window counts from
 * maintained rollups when the range is a supported UTC window, one UTC day or seven; any other range answers its
 * paged evidence with no totals. A read naming no window covers the last seven UTC days through today.
 *
 * A member reads all of it, cost included: what the Deployment's own work produced and spent is not an admin's alone.
 */
import type { ServerEnv } from '../core/adapters.js';
import type { OwnerContext } from '../context.js';
import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectSetRead } from '../auth/operation-handler.js';
import type { ProjectCursor } from '../db/runs/now.js';
import { badRequest, instantParam, ok } from './scope.js';
import { DEFAULT_WORK_WINDOW_DAYS, defaultWorkWindow, MAX_WORK_WINDOW_MS, readWork } from '../read/work.js';

function workCursor(raw: string | null): { at: number; projectId: string; id: string } | undefined | Response {
  if (raw === null) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (Array.isArray(value) && value.length === 3 && Number.isSafeInteger(value[0])
      && typeof value[1] === 'string' && value[1].length > 0
      && typeof value[2] === 'string' && value[2].length > 0) {
      return { at: value[0] as number, projectId: value[1], id: value[2] };
    }
  } catch { /* malformed cursor */ }
  return badRequest('malformed cursor');
}

export const handleWork = projectSetRead(dashboardPolicies.processedAcross, (searchParams, { now }) => {
  const from = instantParam({ searchParams }, 'since');
  if (from instanceof Response) return from;
  const to = instantParam({ searchParams }, 'until');
  if (to instanceof Response) return to;
  const fallback = from === undefined && to === undefined ? defaultWorkWindow(now) : null;
  const until = to ?? fallback?.until ?? now;
  const since = from ?? fallback?.since ?? until - DEFAULT_WORK_WINDOW_DAYS * 86_400_000;
  if (since >= until) return badRequest('since must be before until');
  if (until - since > MAX_WORK_WINDOW_MS) return badRequest(`a window spans at most ${MAX_WORK_WINDOW_MS / 86_400_000} days`);
  const cursor = workCursor(searchParams.get('cursor'));
  return cursor instanceof Response ? cursor : { since, until, cursor, includeRoutine: searchParams.get('timeline') === 'today' };
}, ({ db, projects, now, admin }) => ({ since, until, cursor, includeRoutine }) =>
  readWork(db, projects, since, until, cursor, now, { includeSignIn: admin, includeRoutine }));

/**
 * `GET /api/presence`: a person is using the dashboard. It answers nothing else; the request pipeline records the
 * activity, as it does for every request that is not the dashboard fetching on its own.
 */
export async function handlePresence(_env: ServerEnv, _ctx: OwnerContext): Promise<Response> {
  return ok({ present: true });
}

/**
 * `GET /api/work/now`: what Myco is doing now — running, waiting and why, and what needs someone — over one Project
 * (`project`) or every visible Project. The dashboard's live refresh reads it every tick, so it is bounded on every
 * store; a runner's sign-in detail is an administrator's, as on Runners.
 */
export const handleWorkNow = projectSetRead(dashboardPolicies.processedAcross, (searchParams, { named }): { cursor: ProjectCursor | null } | Response => {
  if (named !== 'all' && named.length > 1) return badRequest('name one project, or none for every project');
  const rawCursor = searchParams.get('cursor');
  if (rawCursor === null) return { cursor: null };
  try {
    const value: unknown = JSON.parse(rawCursor);
    if (typeof value === 'object' && value !== null && 'priority' in value && (value.priority === 0 || value.priority === 1) && 'activity' in value && 'projectId' in value
      && typeof value.activity === 'number' && Number.isFinite(value.activity) && typeof value.projectId === 'string') {
      return { cursor: { priority: value.priority, activity: value.activity, projectId: value.projectId } };
    }
  } catch { /* malformed cursor */ }
  return badRequest('cursor must be the continuation value returned by the previous Today page');
}, ({ workNow }) => ({ cursor }) => workNow(cursor));
