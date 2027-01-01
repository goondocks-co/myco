/**
 * Sessions, spores and plans read across Projects: `/api/sessions`, `/api/spores` and `/api/plans`.
 *
 * Each takes the filters of its per-Project twin, plus a repeatable `project=` naming the Projects it covers; sessions
 * and spores take a window from a start instant (inclusive) to an end instant (exclusive), and plans a start instant; naming no Project covers every Project the caller may see. A named Project the caller may not see answers 404,
 * as the twin does. Rows carry their `projectId`, and each list pages exactly as its twin pages.
 */
import { nameOwnMachines, ownMachineNames } from '../read/capture.js';
import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectSetRead } from '../auth/operation-handler.js';
import { badRequest, instantParam } from './scope.js';
import { paging, sessionFilters } from './sessions.js';
import {
  sessions_listSessionSummariesAcross as listSessionSummariesAcross,
} from '../read/catalog/sessions.js';
import { listSporePageAcross, sporeListWindow, type ListSporesOptions } from '../core/spores.js';
import {
  plans_ACROSS_CURSOR_REFUSAL as ACROSS_CURSOR_REFUSAL,
  plans_decodeAcrossCursor as decodeAcrossCursor,
  plans_pagePlansAcross as pagePlansAcross,
  plans_planTotals as planTotals,
  plans_PLAN_STATUS_MESSAGE as PLAN_STATUS_MESSAGE,
  plans_WRITABLE_PLAN_STATUSES as WRITABLE_PLAN_STATUSES,
} from '../read/catalog/plans.js';
import { decodeSessionsAcrossCursor, PROJECT_CURSOR_REFUSAL, SESSIONS_ACROSS_CURSOR_REFUSAL } from '../read/project-cursor.js';
import { MAX_PAGE, OFFSET_REFUSAL } from './intelligence.js';
import { searchRepairRefusal } from '../core/search-repair.js';
import { sessionQuietBefore } from '../core/session-quiet.js';

const clampLimit = (raw: string | null): number => {
  const n = raw === null ? NaN : Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, MAX_PAGE) : 50;
};

/** `GET /api/sessions`: the session list across Projects, newest first, with the per-Project list's filters, an agent, and a window of starts. */
export const handleSessionsAcross = projectSetRead(dashboardPolicies.processedAcross, (searchParams, { named }) => {
  const page = paging({ searchParams }, { decode: decodeSessionsAcrossCursor, refusal: SESSIONS_ACROSS_CURSOR_REFUSAL });
  if (page instanceof Response) return page;
  const filters = sessionFilters({ searchParams }, named);
  return filters instanceof Response ? filters : { ...page, ...filters };
}, ({ db, admitted, readable, memberId, now }) => async options => {
  const listed = await listSessionSummariesAcross(db, admitted, { ...options, readable, quietBefore: await sessionQuietBefore({ db }, now) }, now);
  return { ...listed, rows: nameOwnMachines(listed.rows, await ownMachineNames(db, memberId)) };
});

/**
 * `GET /api/spores`: the spore list across Projects, newest first, written inside a window, a page at a time by the
 * `cursor` the previous page answered, with `hasMore`. `total` and, on the first page, `facets` (each type's and each
 * Project's count under the other filters) come from the maintained counters, for filters they answer: status, type, a
 * session, or a window on whole UTC days. While existing spores are still being counted the answer carries `counting:
 * 'building'` instead. A text match is a search (`/api/search`).
 */
export const handleSporesAcross = projectSetRead(dashboardPolicies.sporesAcross, (searchParams, { named }): ListSporesOptions | Response => {
  if (searchParams.has('offset')) return badRequest(OFFSET_REFUSAL);
  const since = instantParam({ searchParams }, 'since');
  if (since instanceof Response) return since;
  const until = instantParam({ searchParams }, 'until');
  if (until instanceof Response) return until;
  const text = (name: string): string | undefined => searchParams.get(name) ?? undefined;
  const q = text('q');
  if (q !== undefined) return badRequest(searchRepairRefusal('q', { type: 'spore', text: q, projects: named,
    status: text('status'), observationType: text('type'), sessionId: text('session'), ...sporeListWindow({ createdFrom: since, createdTo: until }) }));
  return {
    observationType: text('type'),
    status: text('status'),
    sessionId: text('session'),
    createdFrom: since,
    createdTo: until,
    limit: clampLimit(searchParams.get('limit')),
    cursor: searchParams.get('cursor') ?? undefined,
  };
}, ({ db, admitted, readable }) => async options => {
  const listed = await listSporePageAcross(db, admitted, readable, options);
  if (listed === null) return badRequest(PROJECT_CURSOR_REFUSAL);
  const { rows, ...page } = listed;
  return { spores: rows, ...page, maxPage: MAX_PAGE };
});

/**
 * `GET /api/plans`: the plan list across Projects, newest edit first, a page at a time with `hasMore`, each row the
 * plan's metadata, a preview and its progress (never its body); `status` must be
 * one the catalogue holds. The first page (no cursor) carries `totals`, how many plans of each status the Projects
 * hold, from the maintained counters (or `counting: 'building'` while existing plans are being counted). Named totals
 * withhold readiness while their Projects retire plans; all-Project totals omit retiring Projects. With a start instant
 * there are no totals. A text match is a search (`/api/search`).
 * Cursors mark a position, not a snapshot: a plan edited between pages moves to the head and may be absent from
 * the continuation; a fresh first page shows it.
 */
export const handlePlansAcross = projectSetRead(dashboardPolicies.plansAcross, (searchParams, { named }) => {
  const status = searchParams.get('status');
  const q = searchParams.get('q');
  // The plan list's start bounds the last edit, and search bounds when a plan is written: search cannot narrow the same way.
  if (q !== null) return badRequest(searchRepairRefusal('q', { type: 'plan', text: q, projects: named, status: status ?? undefined,
    unsupported: searchParams.has('since') ? ['since (the last edit)'] : [] }));
  if (status !== null && !WRITABLE_PLAN_STATUSES.has(status)) return badRequest(PLAN_STATUS_MESSAGE);
  const since = instantParam({ searchParams }, 'since');
  if (since instanceof Response) return since;
  const cursor = searchParams.get('cursor');
  if (cursor !== null && decodeAcrossCursor(cursor) === null) return badRequest(ACROSS_CURSOR_REFUSAL);
  return {
    ...(status === null ? {} : { status }),
    ...(since === undefined ? {} : { since }),
    limit: clampLimit(searchParams.get('limit')),
    ...(cursor === null ? {} : { cursor }),
  };
}, ({ db, admitted }) => async options => {
  const [page, totals] = await Promise.all([
    pagePlansAcross(db, admitted, options),
    options.cursor === undefined && options.since === undefined ? planTotals(db, admitted) : Promise.resolve(undefined),
  ]);
  if (page === null) return badRequest(ACROSS_CURSOR_REFUSAL);
  return {
    plans: page.rows, cursor: page.cursor, hasMore: page.cursor !== null, maxPage: MAX_PAGE,
    ...(totals === undefined ? {} : totals.state === 'ready' ? { totals: totals.value } : { counting: 'building' }),
  };
});
