import { resolveProjectSet } from './scope.js';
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
import {
  SESSION_ACTIVITY_TYPES,
  type session_activity_SessionActivityType as SessionActivityType,
} from '../read/catalog/session-activity.js';
import { badRequest, instantParam, notFound, ok, resolveProjectScope, sessionInScope } from './scope.js';
import { searchRepairRefusal } from '../core/search-repair.js';
import { decodeCursor } from '../read/scope.js';
import {
  children_listAttachments as listAttachments,
  children_listContextInjections as listContextInjections,
} from '../read/catalog/children.js';
import { untitledReason } from '../db/sessions/title-work.js';
import { sessionLaunch } from '../db/sessions/launch-parent.js';
import {
  turns_parseOrigins as parseOrigins,
  turns_sessionTurnContexts as sessionTurnContexts,
} from '../read/catalog/turns.js';
import { decodeTurnCursor, documentCounters, listSessionTurns } from '../read/document-catalog.js';
import { TurnLocatorBuilding } from '../db/documents/locators.js';
import { documentPromptTools, documentTurnCollection, documentTurnDetail, documentUnplacedRecords, TURN_COLLECTIONS, type TurnCollection } from '../content/session-turns.js';
import { documentSessionActivity } from '../content/session-activity.js';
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
import { lineage_sessionLineage as sessionLineage } from '../read/catalog/lineage.js';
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
export function paging(url: URL, cursors: { decode: (cursor: string) => unknown; refusal: string } = { decode: decodeCursor, refusal: 'malformed cursor' }): { limit?: number; cursor?: string } | Response {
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
/** The Projects and the session a request reads, by its path or its `project` parameters, which a refused text filter's search keeps. */
function pathScope(url: URL): { projects: string[] | 'all'; sessionId?: string } {
  const [, projectId, sessionId] = /^\/api\/projects\/([^/]+)(?:\/sessions\/([^/]+))?/.exec(url.pathname) ?? [];
  const named = url.searchParams.getAll('project');
  return {
    projects: projectId !== undefined ? [decodeURIComponent(projectId)] : named.length > 0 ? named : 'all',
    ...(sessionId === undefined ? {} : { sessionId: decodeURIComponent(sessionId) }),
  };
}

export function sessionFilters(url: URL): SessionFilters | Response {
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
    const unsupported = [...(text('member') === undefined ? [] : ['member']), ...(window === 'activity' ? ['window=activity'] : [])];
    return badRequest(searchRepairRefusal('q', { type: 'session', text: q, ...pathScope(url), sessionId: text('session'), agent: text('agent'), branch: text('branch'),
      ...(state === 'open' ? { status: 'active' } : state === 'ended' ? { status: 'completed' } : {}),
      ...(window === 'activity' ? {} : { from: since, to: until }), unsupported }));
  }
  return { state: state ?? undefined, branch: text('branch'), memberLabel: text('member'), agent: text('agent'), sessionId: text('session'), since, until, window: window ?? undefined };
}

export async function handleProjectSessions(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const page = paging(ctx.url);
  if (page instanceof Response) return page;
  const filters = sessionFilters(ctx.url);
  if (filters instanceof Response) return filters;
  const listed = await listSessionSummaries(env.db, scope, { ...page, ...filters, quietBefore: await sessionQuietBefore(env, ctx.now) }, ctx.now);
  return ok({ ...listed, rows: nameOwnMachines(listed.rows, await ownMachineNames(env.db, ctx.member.id, ctx.now)) });
}

/** One session, with what came of it (the runs that read it or wrote from it, and the spores written from it) and how to resume it in its agent: the command and the line to paste, or null. */
export async function handleSession(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const read = await getSession(env.db, scope, sessionId, ctx.now, await sessionQuietBefore(env, ctx.now));
  if (read === null) return notFound();
  const [session] = nameOwnMachines([read], await ownMachineNames(env.db, ctx.member.id, ctx.now));
  const counters = await documentCounters(env.db, scope, sessionId);
  const evidence = sessionEvidence(session.agent, counters);
  const raw = new RawResourceReader(env, scope, { kind: 'member', memberId: ctx.member.id });
  return Response.json({
    learningAgedOutAt: await learningAgedOutAt(env.db, scope.projectId, sessionId),
    ...evidence,
    turnContexts: await sessionTurnContexts(env.db, scope, sessionId),
    setAside: await raw.setAsideCounts(sessionId),
    metrics: { tools: evidence.toolsByName, tokens: null, durationMs: await sessionDurationMs(env.db, scope, sessionId) },
    session, lifecycle: await sessionLifecycleState(env.db, scope.projectId, sessionId), resume: resumeCommandFor(session.agent, session.sessionId, session.originPath), untitled: await untitledReason(env.db, scope.projectId, sessionId),
    launch: await sessionLaunch(env.db, scope.projectId, sessionId),
    release: await getReleaseStatus(env.db, scope, 'session', sessionId), outcome: await sessionOutcome(env.db, scope, sessionId), projectId: scope.projectId,
  }, { headers: RAW_CACHE_HEADERS });
}

export async function handleSessionChildren(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const query = CHILDREN[ctx.params.child as keyof typeof CHILDREN];
  if (query === undefined) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  if (!(await sessionInScope(env.db, scope, sessionId))) return notFound();
  const page = paging(ctx.url);
  if (page instanceof Response) return page;
  if (query === documentUnplacedRecords) {
    const rows = await documentUnplacedRecords(env, scope, sessionId, page.cursor);
    return rows === null ? badRequest('malformed cursor') : rows === 'stale' ? staleCursor() : ok(rows);
  }
  if (query === listPlans) {
    const filters = planFilters(ctx.url);
    if (filters instanceof Response) return filters;
    return ok(await listPlans(env.db, scope, sessionId, { ...page, ...filters }));
  }
  return ok(await (query as typeof listAttachments)(env.db, scope, sessionId, page));
}

/** A session's plans list narrows by `status`, one the catalogue holds; a text match is a search. */
function planFilters(url: URL): { status?: string } | Response {
  const status = url.searchParams.get('status');
  if (status !== null && !WRITABLE_PLAN_STATUSES.has(status)) return badRequest(PLAN_STATUS_MESSAGE);
  const q = url.searchParams.get('q');
  if (q !== null) return badRequest(searchRepairRefusal('q', { type: 'plan', text: q, ...pathScope(url), status: status ?? undefined }));
  return status === null ? {} : { status };
}

/** The commits the session's member observed at its start and end, and the release check that classified one of them. */
export async function handleSessionCommits(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  if (!(await sessionInScope(env.db, scope, sessionId))) return notFound();
  return ok(await sessionCommits(env.db, scope, sessionId));
}

/** What the session reported it created, oldest first, one page at a time. */
export async function handleSessionArtifacts(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null || !(await sessionInScope(env.db, scope, sessionId))) return notFound();
  const page = paging(ctx.url);
  if (page instanceof Response) return page;
  const artifacts = await listSessionArtifacts(env.db, scope, sessionId, page);
  return artifacts === null ? badRequest('malformed cursor') : ok(artifacts);
}

/** The session's family over both parent edges: its parents up to the roots, and what descends from them. */
export async function handleSessionLineage(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const visible = await resolveProjectSet(env.db, ctx.member, []);
  if (visible === null) return notFound();
  const lineage = await sessionLineage(env.db, scope, sessionId, visible, await sessionQuietBefore(env, ctx.now));
  return lineage === null ? notFound() : ok(lineage);
}

/** The session's related sessions, narrowed by relationship type. */
export async function handleSessionActivity(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null || !(await sessionInScope(env.db, scope, sessionId))) return notFound();
  const page = paging(ctx.url);
  if (page instanceof Response) return page;
  const type = ctx.url.searchParams.get('type');
  if (type !== null && !SESSION_ACTIVITY_TYPES.some(value => value === type)) return badRequest('unknown activity type');
  if (ctx.url.searchParams.has('tool') || ctx.url.searchParams.has('failed')) return badRequest('tool outcomes are listed in turns');
  const activity = await documentSessionActivity(env, scope, sessionId, {
    ...page, type: type === null ? undefined : type as SessionActivityType,
  });
  return ok(activity);
}

/** A session's turns of the named origins; `order=desc` reads backward, and `turn` resolves a named prompt directly. */
export async function handleSessionTurns(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  if (!(await sessionInScope(env.db, scope, sessionId))) return notFound();
  const filter = ctx.url.searchParams.get('filter');
  if (filter !== null && filter !== 'key' && filter !== 'failed' && filter !== 'myco') return badRequest('filter must be key, failed or myco');
  const page = paging(ctx.url, { decode: cursor => decodeTurnCursor(cursor, filter ?? undefined),
    refusal: 'The turn cursor is invalid. Request the first page again without a cursor.' });
  if (page instanceof Response) return page;
  const origins = parseOrigins(ctx.url.searchParams.get('origins') ?? (filter === null ? null : PROMPT_ORIGINS.join(',')));
  if (origins === null) return badRequest('origins must name prompt origins');
  const order = ctx.url.searchParams.get('order');
  if (order !== null && order !== 'asc' && order !== 'desc') return badRequest('order must be asc or desc');
  const promptId = ctx.url.searchParams.get('turn') ?? undefined;
  const around = page.cursor === undefined ? ctx.url.searchParams.get('around') ?? undefined : undefined;
  return ok(await listSessionTurns(env.db, scope, sessionId, { ...page, origins, order: order === 'desc' ? 'DESC' : 'ASC', promptId,
    filter: filter ?? undefined, around }));
}

export async function handleSessionFiles(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null || !(await sessionInScope(env.db, scope, sessionId))) return notFound();
  const args = paging(ctx.url);
  if (args instanceof Response) return args;
  const kind = ctx.url.searchParams.get('kind') ?? 'all';
  if (kind !== 'edited' && kind !== 'read' && kind !== 'all') return badRequest('kind must be edited, read or all');
  return ok(await sessionFiles(env.db, scope, sessionId, { ...args, kind }));
}

/** One turn's body: the prompt, its responses, attachments and steering children. */
export async function handleSessionTurn(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const collection = ctx.url.searchParams.get('collection');
  if (collection !== null) {
    if (!TURN_COLLECTIONS.includes(collection as TurnCollection)) return badRequest('unknown turn collection');
    const page = paging(ctx.url);
    if (page instanceof Response) return page;
    const rows = await documentTurnCollection(env, scope, sessionId, ctx.params.promptId, collection as TurnCollection, page.cursor);
    return rows === null ? notFound() : rows === 'stale' ? staleCursor() : ok(rows);
  }
  try {
    const detail = await documentTurnDetail(env, scope, sessionId, ctx.params.promptId);
    return detail === null ? notFound() : ok(detail);
  } catch (error) {
    if (error instanceof TurnLocatorBuilding) return Response.json({ error: 'turn_locator_building', retryable: true, message: error.message }, { status: 503 });
    throw error;
  }
}

/** One turn's tool calls, oldest first, paged; read when the reader opens them. */
export async function handleSessionTurnToolCalls(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const sessionId = sessionIdParam(ctx.params.sessionId);
  if (sessionId === null) return notFound();
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const page = paging(ctx.url);
  if (page instanceof Response) return page;
  const rows = await documentPromptTools(env, scope, sessionId, ctx.params.promptId, page.cursor);
  return rows === null ? notFound() : rows === 'stale' ? staleCursor() : ok(rows);
}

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
  const outcome = await endSession(env.db, scope, sessionId, ctx.now, ctx.member.id);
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
export async function handleProjectActivity(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const rawLimit = ctx.url.searchParams.get('limit');
  if (rawLimit !== null && !/^[0-9]+$/.test(rawLimit)) return badRequest('limit must be a positive integer');
  const cursor = ctx.url.searchParams.get('cursor');
  const [feed, stats] = await Promise.all([
    activityFeed(env.db, scope, { ...(rawLimit === null ? {} : { limit: Number(rawLimit) }), ...(cursor === null ? {} : { cursor }) }),
    projectStatistics(env.db, scope.projectId, ctx.now),
  ]);
  if (feed === null) return badRequest(ACTIVITY_CURSOR_REFUSAL);
  return ok({ ...feed, stats });
}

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
