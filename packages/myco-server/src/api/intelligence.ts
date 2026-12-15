/**
 * The generated intelligence, read through the product surface.
 *
 * The member routes under `/spores` and `/runs` serve the harness that produces
 * this; these serve the people who read it. Same rows, different callers, and
 * the distinction matters: a harness writes on behalf of one Project it was
 * dispatched for, while an owner browses across Projects they hold.
 *
 * **An empty answer is not a missing one.** Every collection here answers `200`
 * with an empty list for a Project that has generated nothing yet, and `404`
 * only when the Project itself is not one this caller may see. A surface that
 * conflated them would make "the task has not run" indistinguishable from "the
 * task does not exist", which is exactly the report an operator needs when
 * intelligence stops appearing.
 */
import type { ServerEnv } from '../core/adapters.js';
import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectRead } from '../auth/operation-handler.js';
import { badRequest, instantParam, notFound, ok } from './scope.js';
import { listSporePage, sporeListWindow } from '../core/spores.js';
import { getSpore } from '../db/spores/records.js';
import { listSupersededSporeIds, listSupersedingSporeIds } from '../db/spores/edges.js';
import { latestSporeResolution } from '../db/spores/resolutions.js';
import { getRun } from '../db/runs/lifecycle.js';
import { TASK_WORDS, type RetainedTask } from '../core/task-catalogue.js';
import { searchRepairRefusal } from '../core/search-repair.js';
import { canonicalNamespace, decodeReleaseStatesCursor, listReleaseStates } from '../core/provenance.js';
import { decodeCursor, type ProjectKey } from '../read/scope.js';

/** The largest page this surface serves, whatever a caller asks for. */
export const MAX_PAGE = 200;

export const clampLimit = (raw: string | null): number => {
  const n = raw === null ? NaN : Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, MAX_PAGE) : 50;
};

/** The refusal of offset paging, retired for keyset cursors. */
export const OFFSET_REFUSAL = 'offset paging is retired, and nothing was read: send the cursor the previous page answered as cursor.';

/**
 * A Project's spores, newest first, a page at a time by `cursor`, the keyset the previous page answered. A start instant
 * (inclusive) and an end instant (exclusive) bound when they were written, widened to whole UTC days (the answer's
 * `window`), and `author` names who wrote them, as a run's id. `hasMore` says whether another page follows. `total` is
 * read from the maintained counters, replaced by `counting: 'building'` while existing spores are still being counted;
 * a list by author has no total.
 */
export const handleProjectSpores = projectRead(dashboardPolicies.spore, (query, projectId) => {
  if (query.searchParams.has('offset')) return badRequest(OFFSET_REFUSAL);
  const since = instantParam(query, 'since');
  if (since instanceof Response) return since;
  const until = instantParam(query, 'until');
  if (until instanceof Response) return until;
  const q = query.searchParams.get('q');
  if (q !== null) {
    const param = (name: string) => query.searchParams.get(name) ?? undefined;
    return badRequest(searchRepairRefusal('q', { type: 'spore', text: q, projects: [projectId], status: param('status'), observationType: param('type'),
      sessionId: param('session'), ...sporeListWindow({ createdFrom: since, createdTo: until }), unsupported: param('author') === undefined ? [] : ['author'] }));
  }
  const cursor = query.searchParams.get('cursor') ?? undefined;
  if (cursor !== undefined && decodeCursor(cursor) === null) return badRequest('malformed cursor');
  return {
    observationType: query.searchParams.get('type') ?? undefined,
    status: query.searchParams.get('status') ?? undefined,
    sessionId: query.searchParams.get('session') ?? undefined,
    author: query.searchParams.get('author') ?? undefined,
    createdFrom: since,
    createdTo: until,
    limit: clampLimit(query.searchParams.get('limit')),
    cursor,
  };
}, ({ db, key }) => options => listSporePage(db, key, options), listed => {
  if (listed === null) return badRequest('malformed cursor');
  const { rows, ...page } = listed;
  return ok({ spores: rows, ...page, maxPage: MAX_PAGE });
});

/**
 * One spore and its lineage in both directions, so a reader sees a retired spore's replacement rather than a dead end, and a
 * replacement what it grew out of; its newest lifecycle event, naming who moved it, when and why; and the name of the task whose
 * run wrote it, when a run did. Null for a spore the Project does not hold.
 */
export async function sporeArticle(env: Pick<ServerEnv, 'db'>, scope: ProjectKey, sporeId: string) {
  const spore = await getSpore(env.db, scope, sporeId);
  if (spore === null) return null;
  const [supersededBy, supersedes, resolution, authorRun] = await Promise.all([
    listSupersedingSporeIds(env.db, scope, spore.id),
    listSupersededSporeIds(env.db, scope, spore.id),
    latestSporeResolution(env.db, scope, spore.id),
    spore.authorKind === 'run' && spore.author !== null ? getRun(env.db, scope, spore.author) : null,
  ]);
  // The task of the run that wrote it, by its catalogue name, so the reader is told what Myco was reading; null when no run names one.
  const task = authorRun?.task ?? null;
  const authorTask = task !== null && Object.hasOwn(TASK_WORDS, task) ? TASK_WORDS[task as RetainedTask].name : null;
  return { spore, supersededBy, supersedes, resolution, authorTask };
}

export const handleProjectSpore = projectRead(dashboardPolicies.spore, ({ params }) => params.sporeId,
  ({ db, key }) => id => sporeArticle({ db }, key, id), article => article === null ? notFound() : ok(article));

export const handleProjectReleaseStates = projectRead(dashboardPolicies.processed, query => {
  const named = query.searchParams.get('namespace');
  const namespace = named === null ? undefined : canonicalNamespace(named);
  // A namespace no record carries names no release state.
  if (namespace === null) return ok({ releaseStates: [], nextCursor: null });
  const state = query.searchParams.get('state') ?? undefined;
  const rawCursor = query.searchParams.get('cursor');
  const cursor = rawCursor === null ? null : decodeReleaseStatesCursor(rawCursor);
  if (rawCursor !== null && (cursor === null || cursor.namespace !== (namespace ?? null) || cursor.state !== (state ?? null))) {
    return badRequest('This cursor does not continue this listing, and nothing was read: send the request again without cursor to restart from the newest checked state.');
  }
  return { namespace, state, limit: clampLimit(query.searchParams.get('limit')), cursor };
}, ({ db, key }) => options => listReleaseStates(db, key, options),
  ({ states, nextCursor }) => ok({ releaseStates: states, nextCursor }));
