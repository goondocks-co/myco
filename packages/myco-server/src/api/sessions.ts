import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectRead, type ProjectQuery, type ReadBindings } from '../auth/operation-handler.js';
import { learningAgedOutAt } from '../db/learning/state.js';
import {
  hook_placement_listUnplacedHookRecords as listUnplacedHookRecords,
} from '../read/catalog/hook-placement.js';
import { getReleaseStatus } from '../core/provenance.js';
import { nameOwnMachines, ownMachineNames } from '../read/capture.js';
import type { ServerEnv } from '../core/adapters.js';
import type { OwnerContext } from '../context.js';
import { sessionLifecycleState } from '../db/documents/lifecycle.js';
import {
  sessions_getSession as getSession,
  sessions_listSessionSummaries as listSessionSummaries,
  sessions_sessionDurationMs as sessionDurationMs,
  type sessions_SessionFilters as SessionFilters,
} from '../read/catalog/sessions.js';
import { activity_activityFeed as activityFeed, activity_CURSOR_REFUSAL as ACTIVITY_CURSOR_REFUSAL } from '../read/catalog/activity.js';
import { badRequest, instantParam, notFound, ok, resolveProjectScope, sessionInScope } from './scope.js';
import { searchRepairRefusal } from '../core/search-repair.js';
import { decodeCursor } from '../read/scope.js';
import {
  children_listAttachments as listAttachments,
  children_listContextInjections as listContextInjections,
} from '../read/catalog/children.js';
import { untitledReason } from '../db/sessions/title-work.js';
import { FAMILY_REFUSALS } from '../read/family.js';
import {
  turns_parseOrigins as parseOrigins,
  turns_sessionTurnContexts as sessionTurnContexts,
} from '../read/catalog/turns.js';
import { decodeTurnCursor, documentCounters, listSessionTurns } from '../read/document-catalog.js';
import { TurnLocatorBuilding } from '../db/documents/locators.js';
import { documentPromptTools, documentTurnCollection, documentTurnDetail, documentUnplacedRecords, TURN_COLLECTIONS, type TurnCollection } from '../content/session-turns.js';
import { sessionFiles } from '../read/session-files.js';
import { RawResourceReader, RAW_CACHE_HEADERS } from '../core/raw-resources.js';
import { titleSession } from '../core/titling.js';
import { sessionQuietBefore } from '../core/session-quiet.js';
import { changePlanStatus } from '../core/plans.js';
import {
  plans_PLAN_STATUS_MESSAGE as PLAN_STATUS_MESSAGE,
  plans_pageSessionPlans as listPlans,
  plans_planInSession as planInSession,
  plans_WRITABLE_PLAN_STATUSES as WRITABLE_PLAN_STATUSES,
} from '../read/catalog/plans.js';
import { tombstoneSession } from '../core/tombstones.js';
import { deletionProgress } from '../db/sessions/deletion.js';
import { endSession } from '../core/session-end.js';
import { sessionOutcome } from '../db/runs/reads.js';
import { projectStatistics } from '../db/sessions/statistics.js';
import { sessionCommits } from '../read/session-commits.js';
import { listSessionArtifacts } from '../read/session-artifacts.js';
import { resumeCommandFor } from '../core/resume-command.js';
import { PROMPT_ORIGINS } from '../ingest/kinds.js';
import { sessionEvidence } from '../read/session-evidence.js';

/** A cursor naming a document generation that is no longer live: the reader restarts from the first page. */
const staleCursor = (): Response => Response.json({ error: 'stale_cursor' }, { status: 409 });

/** Session child collections, each served by the same scoped and paginated handler. */
const CHILDREN = {
  unplaced: listUnplacedHookRecords,
  'unplaced-records': documentUnplacedRecords,
  plans: listPlans,
  attachments: listAttachments,
  'context-injections': listContextInjections,
} as const;

export const CHILD_SEGMENTS = Object.keys(CHILDREN);

/** The longest reason a deletion records; the note is an operator's own words, not a structured field. */
const MAX_TOMBSTONE_REASON_CHARS = 512;

/**
 * The session id a path segment names. Ingest admits any non-empty string within
 * `MAX_ID_CHARS` (`ingest/envelope.ts:95-98`), so an id reaches storage carrying spaces,
 * `+`, `~`, `#` or non-ASCII, and a route grammar narrower than that lists such a session
 * and then never opens it. The segment arrives percent-encoded; a malformed escape names
 * no session.
 */
function sessionIdParam(raw: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  return decoded.length > 0 && decoded.length <= 128 ? decoded : null;
}

/** The caller's paging arguments, or a refusal. A malformed cursor is refused rather than ignored: silently serving page one to a client that asked for page nine loses rows without saying so. */
export function paging(url: Pick<URL, 'searchParams'>, cursors: { decode: (cursor: string) => unknown; refusal: string } = { decode: decodeCursor, refusal: 'malformed cursor' }): { limit?: number; cursor?: string } | Response {
  const rawLimit = url.searchParams.get('limit');
  const rawCursor = url.searchParams.get('cursor');
  if (rawLimit !== null && !/^[0-9]+$/.test(rawLimit)) return badRequest('limit must be a positive integer');
  if (rawCursor !== null && cursors.decode(rawCursor) === null) return badRequest(cursors.refusal);
  return { limit: rawLimit === null ? undefined : Number(rawLimit), cursor: rawCursor ?? undefined };
}

/**
 * The list's filters as the query names them: state, branch, member, agent, text, and a window from a start instant
 * (inclusive) to an end instant (exclusive). `window=start` (the default) bounds when a session started;
 * `window=activity` lists the sessions active in the window, and needs the start instant. An unknown state or window, and a
 * bound that is not an instant, are refused.
 */
export function sessionFilters(url: Pick<URL, 'searchParams'>, projectId?: string): SessionFilters | Response {
  const state = url.searchParams.get('state');
  if (state !== null && state !== 'open' && state !== 'ended') return badRequest('state must be open or ended');
  const since = instantParam(url, 'since');
  if (since instanceof Response) return since;
  const until = instantParam(url, 'until');
  if (until instanceof Response) return until;
  const text = (name: string): string | undefined => {
    const value = url.searchParams.get(name);
    return value === null || value === '' ? undefined : value;
  };
  const window = url.searchParams.get('window');
  if (window !== null && window !== 'start' && window !== 'activity') return badRequest('window must be start or activity');
  if (window === 'activity' && since === undefined && state !== 'open') return badRequest('an activity window needs since, except over open sessions: pass since, or state=open');
  const q = url.searchParams.get('q');
  if (q !== null) {
    const named = projectId === undefined ? url.searchParams.getAll('project') : [projectId];
    const unsupported = [...(text('member') === undefined ? [] : ['member']), ...(window === 'activity' ? ['window=activity'] : [])];
    return badRequest(searchRepairRefusal('q', { type: 'session', text: q, projects: named.length > 0 ? named : 'all', sessionId: text('session'), agent: text('agent'), branch: text('branch'),
      ...(state === 'open' ? { status: 'active' } : state === 'ended' ? { status: 'completed' } : {}),
      ...(window === 'activity' ? {} : { from: since, to: until }), unsupported }));
  }
  return { state: state ?? undefined, branch: text('branch'), memberLabel: text('member'), agent: text('agent'), sessionId: text('session'), since, until, window: window ?? undefined };
}

export const handleProjectSessions = projectRead(dashboardPolicies.processed, (query, projectId) => {
  const page = paging(query);
  if (page instanceof Response) return page;
  const filters = sessionFilters(query, projectId);
  return filters instanceof Response ? filters : { ...page, ...filters };
}, ({ db, key, now, memberId }) => async options => {
  const listed = await listSessionSummaries(db, key, { ...options, quietBefore: await sessionQuietBefore({ db }, now) }, now);
  return { ...listed, rows: nameOwnMachines(listed.rows, await ownMachineNames(db, memberId, now)) };
});

function sessionParam({ params }: ProjectQuery) {
  return sessionIdParam(params.sessionId) ?? notFound();
}

/** Session containment precedes paging errors on collections that check the parent separately. */
function sessionCollection<Input, Result>(
  decode: (query: ProjectQuery, projectId: string, sessionId: string) => Input | Response,
  bind: (bindings: ReadBindings) => (sessionId: string, options: Input) => Promise<Result | Response>,
) {
  return projectRead(dashboardPolicies.processed, (query, projectId) => {
    const sessionId = sessionParam(query);
    if (sessionId instanceof Response) return sessionId;
    return { sessionId, options: decode(query, projectId, sessionId) };
  }, bindings => async ({ sessionId, options }) => {
    if (!(await sessionInScope(bindings.db, bindings.key, sessionId))) return notFound();
    return options instanceof Response ? options : bind(bindings)(sessionId, options);
  });
}

export const handleSession = projectRead(dashboardPolicies.processed, sessionParam, ({ db, key: scope, memberId, now, setAside }) => async sessionId => {
  const read = await getSession(db, scope, sessionId, now, await sessionQuietBefore({ db }, now));
  if (read === null) return notFound();
  const [session] = nameOwnMachines([read], await ownMachineNames(db, memberId, now));
  const counters = await documentCounters(db, scope, sessionId);
  const evidence = sessionEvidence(session.agent, counters);
  return {
    learningAgedOutAt: await learningAgedOutAt(db, scope.projectId, sessionId),
    ...evidence,
    turnContexts: await sessionTurnContexts(db, scope, sessionId),
    setAside: await setAside(sessionId),
    metrics: { tools: evidence.toolsByName, tokens: null, durationMs: await sessionDurationMs(db, scope, sessionId) },
    session, lifecycle: await sessionLifecycleState(db, scope.projectId, sessionId), resume: resumeCommandFor(session.agent, session.sessionId, session.originPath), untitled: await untitledReason(db, scope.projectId, sessionId),
    release: await getReleaseStatus(db, scope, 'session', sessionId), outcome: await sessionOutcome(db, scope, sessionId), projectId: scope.projectId,
  };
}, result => Response.json(result, { headers: RAW_CACHE_HEADERS }));

export const handleSessionChildren = sessionCollection((query, projectId, sessionId) => {
  const child = query.params.child;
  if (!Object.hasOwn(CHILDREN, child)) return notFound();
  const page = paging(query);
  if (page instanceof Response) return page;
  const filters = child === 'plans' ? planFilters(query, projectId, sessionId) : {};
  if (filters instanceof Response) return filters;
  return { child: child as keyof typeof CHILDREN, page: { ...page, ...filters } };
}, ({ db, content, key }) => async (sessionId, { child, page }) => {
  if (child === 'unplaced-records') {
    const rows = await documentUnplacedRecords(content, key, sessionId, page.cursor);
    return rows === null ? badRequest('malformed cursor') : rows === 'stale' ? staleCursor() : rows;
  }
  return CHILDREN[child](db, key, sessionId, page);
});

/** A session's plans list narrows by `status`, one the catalogue holds; a text match is a search. */
function planFilters(url: ProjectQuery, projectId: string, sessionId: string): { status?: string } | Response {
  const status = url.searchParams.get('status');
  if (status !== null && !WRITABLE_PLAN_STATUSES.has(status)) return badRequest(PLAN_STATUS_MESSAGE);
  const q = url.searchParams.get('q');
  if (q !== null) return badRequest(searchRepairRefusal('q', { type: 'plan', text: q, projects: [projectId], sessionId, status: status ?? undefined }));
  return status === null ? {} : { status };
}

export const handleSessionCommits = sessionCollection(() => undefined,
  ({ db, key }) => sessionId => sessionCommits(db, key, sessionId));

export const handleSessionArtifacts = sessionCollection(query => paging(query),
  ({ db, key }) => async (sessionId, page) => (await listSessionArtifacts(db, key, sessionId, page)) ?? badRequest('malformed cursor'));

export const handleSessionFamily = projectRead(dashboardPolicies.processed, query => {
  const sessionId = sessionParam(query);
  if (sessionId instanceof Response) return sessionId;
  const page = paging(query, { decode: cursor => cursor, refusal: FAMILY_REFUSALS.invalid_cursor });
  return page instanceof Response ? page : { sessionId, ...page, of: query.searchParams.get('of') ?? undefined };
}, ({ db, family, now }) => async ({ sessionId, ...options }) =>
  family(sessionId, { ...options, quietBefore: await sessionQuietBefore({ db }, now) }),
family => {
  if (family === 'not_found') return notFound();
  return typeof family === 'string' ? badRequest(FAMILY_REFUSALS[family]) : ok(family);
});

export const handleSessionTurns = sessionCollection(query => {
  const filter = query.searchParams.get('filter');
  if (filter !== null && filter !== 'key' && filter !== 'failed' && filter !== 'myco') return badRequest('filter must be key, failed or myco');
  const page = paging(query, { decode: cursor => decodeTurnCursor(cursor, filter ?? undefined),
    refusal: 'The turn cursor is invalid. Request the first page again without a cursor.' });
  if (page instanceof Response) return page;
  const origins = parseOrigins(query.searchParams.get('origins') ?? (filter === null ? null : PROMPT_ORIGINS.join(',')));
  if (origins === null) return badRequest('origins must name prompt origins');
  const order = query.searchParams.get('order');
  if (order !== null && order !== 'asc' && order !== 'desc') return badRequest('order must be asc or desc');
  const promptId = query.searchParams.get('turn') ?? undefined;
  const around = page.cursor === undefined ? query.searchParams.get('around') ?? undefined : undefined;
  return { ...page, origins, order: order === 'desc' ? 'DESC' : 'ASC', promptId, filter: filter ?? undefined, around } as const;
}, ({ db, key }) => (sessionId, options) => listSessionTurns(db, key, sessionId, options));

export const handleSessionFiles = sessionCollection(query => {
  const args = paging(query);
  if (args instanceof Response) return args;
  const kind = query.searchParams.get('kind') ?? 'all';
  if (kind !== 'edited' && kind !== 'read' && kind !== 'all') return badRequest('kind must be edited, read or all');
  return { ...args, kind } as const;
}, ({ db, key }) => (sessionId, options) => sessionFiles(db, key, sessionId, options));

function turnPage(rows: unknown) {
  return rows === null ? notFound() : rows === 'stale' ? staleCursor() : ok(rows);
}

export const handleSessionTurn = projectRead(dashboardPolicies.processed, query => {
  const sessionId = sessionParam(query);
  if (sessionId instanceof Response) return sessionId;
  const promptId = query.params.promptId;
  const collection = query.searchParams.get('collection');
  if (collection === null) return { sessionId, promptId, collection };
  if (!TURN_COLLECTIONS.includes(collection as TurnCollection)) return badRequest('unknown turn collection');
  const page = paging(query);
  return page instanceof Response ? page : { sessionId, promptId, collection: collection as TurnCollection, cursor: page.cursor };
}, ({ content, key }) => async input => {
  const { sessionId, promptId, collection } = input;
  if (collection !== null) return documentTurnCollection(content, key, sessionId, promptId, collection, input.cursor);
  try {
    return await documentTurnDetail(content, key, sessionId, promptId);
  } catch (error) {
    if (error instanceof TurnLocatorBuilding) return Response.json({ error: 'turn_locator_building', retryable: true, message: error.message }, { status: 503 });
    throw error;
  }
}, turnPage);

export const handleSessionTurnToolCalls = projectRead(dashboardPolicies.processed, query => {
  const sessionId = sessionParam(query);
  if (sessionId instanceof Response) return sessionId;
  const page = paging(query);
  return page instanceof Response ? page : { sessionId, promptId: query.params.promptId, cursor: page.cursor };
}, ({ content, key }) => ({ sessionId, promptId, cursor }) => documentPromptTools(content, key, sessionId, promptId, cursor), turnPage);

/** A person's direct titling ask answers with the saved title and summary or a failure; runner work answers with its queued run. */
export async function handleTitleSession(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  if (!(await sessionInScope(env.db, scope, sessionId))) return notFound();
  return ok(await titleSession(env, { projectId: scope.projectId, sessionId, now: ctx.now, origin: ctx.url.origin }, { mode: 'owner', by: ctx.member.id }));
}

/** `POST …/sessions/{sessionId}/end`: a person ends an open session now. Answers the outcome and the end that stands, or that the session reads open; 404 for a session the Project does not hold or has deleted, decided before anything is written and again after it. */
export async function handleEndSession(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const outcome = await endSession(env, scope, sessionId, ctx.now, ctx.member.id);
  return outcome === null ? notFound() : ok(outcome);
}

/** Sets a plan's status as a shared editorial edit; 404 unless the plan sits in the session, 400 for a status outside the writable set. Answers the row as it stands afterwards. */
export async function handleSetPlanStatus(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const planKey = ctx.params.planKey;
  if (!(await planInSession(env.db, scope, sessionId, planKey))) return notFound();
  let body: unknown;
  try { body = await ctx.request.json(); } catch { return badRequest('status is required'); }
  const status = typeof body === 'object' && body !== null ? (body as { status?: unknown }).status : undefined;
  if (typeof status !== 'string' || !WRITABLE_PLAN_STATUSES.has(status)) return badRequest(PLAN_STATUS_MESSAGE);
  const row = await changePlanStatus(env, scope, planKey, status, ctx.member.id, ctx.now);
  return row === null ? notFound() : ok({ plan: row });
}

/**
 * The project's home: what it holds, and what happened most recently, a page at a time (`nextCursor` continues it while
 * `hasMore`). `building` says existing records are being added. During plan retirement, only the deleted
 * session's activity is withheld; other activity and statistics remain visible, with a null plans count. Cursors mark a position, not a snapshot: an edited plan moves to
 * the head and may be absent from the continuation; a fresh first page shows it.
 */
export const handleProjectActivity = projectRead(dashboardPolicies.processed, ({ searchParams }) => {
  const rawLimit = searchParams.get('limit');
  if (rawLimit !== null && !/^[0-9]+$/.test(rawLimit)) return badRequest('limit must be a positive integer');
  const cursor = searchParams.get('cursor');
  return { ...(rawLimit === null ? {} : { limit: Number(rawLimit) }), ...(cursor === null ? {} : { cursor }) };
}, ({ db, key, now }) => options => Promise.all([activityFeed(db, key, options), projectStatistics(db, key.projectId, now)]),
  ([feed, stats]) => feed === null ? badRequest(ACTIVITY_CURSOR_REFUSAL) : ok({ ...feed, stats }));

/**
 * A session's transcripts and their segments. The bytes live in the blob store
 * and are fetched per segment through the blob route.
 *
 * A session holds more than one transcript as soon as a subagent sibling
 * arrives beside the primary, so this answers an array. `transcript` remains
 * beside it, naming the primary, for a reader that wants the session's own.
 */
export async function handleTranscript(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const { url } = ctx;
  const held = await new RawResourceReader(env, scope, { kind: 'member', memberId: ctx.member.id }).transcripts(sessionId, {
    cursor: url.searchParams.get('cursor') ?? undefined,
    transcriptId: url.searchParams.get('transcriptId') ?? undefined,
    segmentCursor: url.searchParams.get('segmentCursor') ?? undefined,
  });
  const withSegments = held.transcripts;
  if (withSegments.length === 0 && held.cursor === null && !url.searchParams.has('cursor') && !url.searchParams.has('segmentCursor'))
    return Response.json({ error: 'not_found' }, { status: 404, headers: RAW_CACHE_HEADERS });
  const primary = withSegments.find((t) => t.role !== 'subagent') ?? withSegments[0]!;
  return Response.json(
    { transcript: primary ?? null, transcripts: withSegments, segments: primary?.segments ?? [], cursor: held.cursor },
    { headers: RAW_CACHE_HEADERS },
  );
}

/**
 * Accepts a session's deletion: the tombstone hides it from every read at once
 * and answers 202 with the job that removes the rest in bounded pages. 404 unless
 * the Project holds the session.
 *
 * The tombstone outlives the rows deliberately. It is what a re-import reads in
 * order to refuse, and what tells a deleted session from one that never
 * arrived. Repeating the call changes nothing and answers the job as it stands.
 */
export async function handleTombstoneSession(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  let reason: string | undefined;
  try {
    const body: unknown = await ctx.request.json();
    const named = typeof body === 'object' && body !== null ? (body as { reason?: unknown }).reason : undefined;
    if (typeof named === 'string' && named.trim() !== '') reason = named.trim().slice(0, MAX_TOMBSTONE_REASON_CHARS);
  } catch { /* a reason is optional */ }
  const progress = await tombstoneSession(env, scope, sessionId, ctx.member.id, ctx.now, reason);
  if (progress === null) return notFound();
  try { await env.wake?.(); } catch { /* the clock's floor still wakes the Deployment */ }
  return Response.json({ persisted: true, deletion: progress }, { status: 202 });
}

/** A deletion job's progress: 404 unless the Project has deleted this session. */
export async function handleSessionDeletion(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const progress = await deletionProgress(env.db, scope.projectId, sessionId, ctx.now);
  return progress === null ? notFound() : ok({ deletion: progress });
}
