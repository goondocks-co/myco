import { readSessionDetail } from '../../db/sessions/publication.js';
import { launcherTitles } from '../../db/lineage/columns.js';
import { OUTSIDE_SESSION_WORDS, type RelatedSession } from '@goondocks/myco-shared/session-family';
import {
  documentCountRows, heldSessionRows, importerOwnedSessions, ownSessionCountRow, projectExists, projectListRows, sessionCountsRow, sessionDurationRow,
  sessionHasTitle, sessionInProject, sessionLifecycleRow, sessionOnMachine, sessionsHoldingImportedPrompts,
} from '../../db/sessions/session-reads.js';
import type { RelationalStore as sessions_import_RelationalStore } from "../../core/adapters.js";
import { page as sessions_import_page, clampLimit as sessions_import_clampLimit, decodeCursor as sessions_import_decodeCursor } from "../scope.js";
import { decodeSessionsAcrossCursor as sessions_import_decodeAcrossCursor, sessionsAcrossPage as sessions_import_acrossPage } from "../project-cursor.js";
import {
  readSessionPage as sessions_import_readSessionPage,
  SESSION_OCCURRED_AT as sessions_import_SESSION_OCCURRED_AT,
  WORKING_CAP_MS as sessions_import_WORKING_CAP_MS,
} from "../../db/sessions/browse.js";
import type { Page as sessions_import_Page } from "../scope.js";
import type { AdmittedProjects } from "../scope.js";
import type { ProjectKey as sessions_import_ReadScope } from "../scope.js";
import { CAPTURE_RULE_BUNDLES as sessions_import_CAPTURE_RULE_BUNDLES } from "@goondocks/myco-shared/capture-rules-data";
import { sourceTimestampsRecorded as sessions_import_sourceTimestampsRecorded } from "@goondocks/myco-shared/capture-rules";
import { UNTITLED_SESSION_LABEL } from '@goondocks/myco-shared/prompt-text';
import { relationsOf, type Elsewhere, type SessionElsewhere } from '../../core/lineage/relations.js';
import { elsewhereFor, ownProject } from '../related.js';
import { isInstructionOrigin } from '../extraction-origins.js';
import { turnLead } from '../turn-lead.js';

interface sessions_ProjectRow {
  projectId: string;
  name: string;
  createdAt: number;
  sessionCount: number;
  lastActivityAt: number | null;
  /** The archive time and who archived it; null while the project accepts capture. */
  archivedAt: number | null;
  /** Who archived it, only where the reader asks for it. */
  archivedBy?: string | null;
}

/** A session and the facts that identify the run that produced it. `agent`, `branch`, `originPath` and `startedBy` are what separate a sandboxed headless run from a laptop run; a view without them cannot show which is which. */
interface sessions_SessionRow {
  sessionId: string;
  machineId: string | null;
  createdByTokenId: string;
  firstReceivedAt: number;
  lastReceivedAt: number;
  /** The session's last recorded activity: when its newest event happened, bounded by its receipt. */
  lastActiveAt: number;
  agent: string | null;
  branch: string | null;
  startedAt: number | null;
  endedAt: number | null;
  /** The member whose End session applied the standing end; null for an end an agent's hook or an import applied. */
  endedBy: string | null;
  endedByLabel: string | null;
  originPath: string | null;
  /** The session that started this one, by its own start, as the family projection answers it: a live session of this Project, or the one marker. */
  startedBy: RelatedSession | null;
  /** The session this one continues under a new id, projected the same way, and the continuation's recorded reason. */
  continues: RelatedSession | null;
  parentReason: string | null;
  /** The member and runtime behind the credential that captured the session; null when the credential row is gone. */
  memberId: string | null;
  memberLabel: string | null;
  /**
   * The name of the machine the session came from. A read leaves it null: a facade names the viewer's own machines
   * with `nameOwnMachines`, and anyone else's machine is shown as its member, never by name.
   */
  runtimeLabel: string | null;
  runtimeKind: string | null;
  /**
   * When the session's open turn started, in the member's clock; null while no turn is open, and when the recorded end
   * is newer than the turn. A turn newer than the recorded end is a session resumed after it: working again, with its
   * recorded end left as it stands.
   */
  workingSince: number | null;
  /**
   * Whether the session is working now: a turn open for less than `WORKING_CAP_MS`, however long it has gone without
   * sending anything. False for a read given no instant to judge by.
   */
  working: boolean;
  /** Whether the session is live: heard from within the idle close with no end recorded (`presentedLive`). False for a read given no quiet instant. */
  live: boolean;
  /** When a live session stops being live unless it sends more; null when it is not live. */
  liveUntil: number | null;
  /** The title written on the Deployment after the session ended; null until then. */
  title: string | null;
  summary: string | null;
  /** The time of the titling attempt, whatever its outcome; null while nothing has tried. */
  titledAt: number | null;
  titleCoverage: { throughTurnKey: string | null; throughTurnCount: number | null; lastTurnKey: string | null; throughTurnRevision: number | null; lastTurnRevision: number | null; current: boolean };
  /** What an untitled session's opening turn was when no person typed it, as the turn list's lead says it; null otherwise. */
  lead: string | null;
  /**
   * What a list or a header shows (`sessions_sessionLabel`): the title; else, for a session a launcher named, the
   * worker name it gave and its launcher; else, for a session a person started, `lead` as it stands, else the opening
   * line of the first instruction prompt; else the agent; else "Untitled session". An instruction from another agent
   * never stands in for a title.
   */
  label: string;
  /** On a list over an activity window: when the session first sent anything in the window; null when nothing it sent is dated in it. */
  activeFrom?: number | null;
}

/** Counts of a session's child projections, for a detail view that shows what it holds before fetching any of it. */
interface sessions_SessionCounts {
  prompts: number;
  toolCalls: number;
  responses: number;
  plans: number;
  attachments: number;
}

/** What an untitled session's label falls back on besides its first prompt, as `labelFallbackSql` reads it from the row. */
interface sessions_LabelFallback {
  /** Whether the session's own row records a launch parent. */
  launched: boolean;
  /** That launcher's title, when it is titled and told to the viewer. */
  by: string | null;
  /** Whether that launcher is not told to the viewer: the label then names the marker. */
  outside: boolean;
  /** The stored origin of the session's opening turn. */
  origin: string | null;
}

/** The fallback a read's `label_fallback` column holds, with the launcher found in another Project where its own holds none; null for a titled session or a read without the column. */
function sessions_labelFallback(stored: unknown, launcher?: SessionElsewhere): sessions_LabelFallback | null {
  if (typeof stored !== 'string') return null;
  const parsed = JSON.parse(stored) as { launched: number | boolean; by: string | null; outside: number | boolean; origin: string | null };
  return { launched: parsed.launched === 1 || parsed.launched === true, by: parsed.by ?? launcher?.title ?? null, outside: launcher === undefined && (parsed.outside === 1 || parsed.outside === true), origin: parsed.origin ?? null };
}

/** The longest label the fallback rule produces. */
const sessions_LABEL_MAX_CHARS = 80;

/** The one label rule for a session's words: a stored title as is; else the first prompt's first line, whitespace collapsed, cut at `LABEL_MAX_CHARS` on a word boundary; else the agent; else null. */
function sessions_namedLabel(title: string | null, firstPrompt: string | null, agent: string | null): string | null {
  if (title !== null && title.trim() !== '') return title.trim();
  const line = firstPrompt === null ? '' : (firstPrompt.split(/\r?\n/).find((l) => l.trim() !== '') ?? '').replace(/\s+/g, ' ').trim();
  if (line !== '') {
    if (line.length <= sessions_LABEL_MAX_CHARS) return line;
    const cut = line.slice(0, sessions_LABEL_MAX_CHARS);
    const boundary = line[sessions_LABEL_MAX_CHARS] === ' ' ? sessions_LABEL_MAX_CHARS : cut.lastIndexOf(' ');
    return `${(boundary > sessions_LABEL_MAX_CHARS / 2 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
  }
  if (agent !== null && agent.trim() !== '') return agent.trim();
  return null;
}

/**
 * The shared label for lists, detail, lineage, activity and related sessions. An untitled session whose row records a
 * launch parent reads "Launched by <launcher's title>", "Launched by another agent" when that launcher is untitled, or
 * "Launched by" the marker's words when it is not told to the viewer. Another agent's instruction is never a fallback title: an opening turn of origin
 * `agent_dispatch` is passed over, and a person's first prompt still stands in.
 */
function sessions_sessionLabel(title: string | null, firstPrompt: string | null, agent: string | null, fallback: sessions_LabelFallback | null = null): string {
  if ((title === null || title.trim() === '') && fallback?.launched === true) return `Launched by ${fallback.by ?? (fallback.outside ? OUTSIDE_SESSION_WORDS : 'another agent')}`;
  return sessions_namedLabel(title, fallback?.origin === 'agent_dispatch' ? null : firstPrompt, agent) ?? UNTITLED_SESSION_LABEL;
}

const sessions_WORKING_CAP_MS = sessions_import_WORKING_CAP_MS;

const sessions_text = (value: unknown): string | null => (value as string | null) ?? null;

const sessions_num = (value: unknown): number | null => (value as number | null) ?? null;

/** An untitled session's opening turn, as the read's `opening_turn` column holds it. */
type sessions_OpeningTurn = { id: string; origin: string | null; claim: string | null; preview: string | null; facts: string | null; launched: number; openedByAnother: number };

/** The lead of an untitled session's opening turn when it is an instruction no person typed; null otherwise. */
function sessions_openingLead(row: Record<string, unknown>): string | null {
  if (typeof row.opening_turn !== 'string') return null;
  const turn = JSON.parse(row.opening_turn) as sessions_OpeningTurn;
  const origin = turn.origin ?? 'user';
  if (turn.claim === 'context' || !isInstructionOrigin(origin)) return null;
  return turnLead({ promptId: turn.id, origin, preview: turn.preview, leadFacts: turn.facts },
    { agent: sessions_text(row.agent), launched: turn.launched === 1, openedByAnother: turn.openedByAnother === 1, openingTurn: turn.id });
}

function sessions_toSession(row: Record<string, unknown>, projectId: string, nowMs?: number, quietBefore?: number): sessions_SessionRow {
  const open = sessions_num(row.working_since);
  const live = Number(row.live) === 1 && nowMs !== undefined && quietBefore !== undefined;
  const workingSince = open !== null && (row.ended_at == null || open > (row.ended_at as number)) ? open : null;
  const lead = sessions_openingLead(row);
  const opening = typeof row.opening_turn === 'string' ? JSON.parse(row.opening_turn) as sessions_OpeningTurn : null;
  const relations = relationsOf(row, projectId, row.elsewhere as Elsewhere | undefined);
  const fallback: sessions_LabelFallback = { launched: relations.startedBy !== null, by: sessions_text(row.launcher_title), outside: relations.startedBy?.outside === true, origin: opening?.origin ?? null };
  return {
    sessionId: row.session_id as string,
    machineId: sessions_text(row.machine_id),
    createdByTokenId: row.created_by_token_id as string,
    firstReceivedAt: row.first_received_at as number,
    lastReceivedAt: row.last_received_at as number,
    lastActiveAt: row.activity_at as number,
    agent: sessions_text(row.agent),
    branch: row.branch === 'HEAD' ? null : sessions_text(row.branch),
    startedAt: sessions_num(row.started_at),
    endedAt: sessions_num(row.ended_at),
    endedBy: sessions_text(row.ended_by),
    endedByLabel: sessions_text(row.ended_by_label),
    originPath: sessions_text(row.origin_path),
    ...relations,
    parentReason: relations.continues === null || relations.continues.outside ? null : sessions_text(row.parent_reason),
    memberId: sessions_text(row.member_id),
    memberLabel: sessions_text(row.member_label),
    runtimeLabel: null,
    workingSince,
    working: nowMs !== undefined && workingSince !== null && workingSince > nowMs - sessions_WORKING_CAP_MS,
    live,
    liveUntil: live ? (row.activity_at as number) + nowMs! - quietBefore! : null,
    runtimeKind: sessions_text(row.runtime_kind),
    title: sessions_text(row.title),
    summary: sessions_text(row.summary),
    titledAt: sessions_num(row.titled_at),
    titleCoverage: { throughTurnKey: sessions_text(row.title_through_turn_key), throughTurnCount: sessions_num(row.title_through_turn_count),
      lastTurnKey: sessions_text(row.last_turn_key), throughTurnRevision: sessions_num(row.title_through_turn_revision), lastTurnRevision: sessions_num(row.last_turn_revision),
      current: row.title != null && row.title_through_turn_key != null && row.title_through_turn_key === row.last_turn_key && row.title_through_turn_revision === row.last_turn_revision },
    lead,
    // Another agent's hand-over is not the lead's to describe the work by either.
    label: (fallback.launched || fallback.origin === 'agent_dispatch' ? null : lead)
      ?? sessions_sessionLabel(sessions_text(row.title), sessions_text(row.first_prompt), sessions_text(row.agent), fallback),
    ...('active_from' in row ? { activeFrom: sessions_num(row.active_from) } : {}),
  };
}

/** The admitted Projects, each with its live session count and most recent live receipt, most recently active first; a project with no live session still lists with a count of zero. */
async function sessions_listProjects(db: sessions_import_RelationalStore, admitted: AdmittedProjects, { includeArchived = false, archivedBy = false }: { includeArchived?: boolean; archivedBy?: boolean } = {}): Promise<sessions_ProjectRow[]> {
  return (await projectListRows(db, admitted, includeArchived)).map((row) => ({
    projectId: row.project_id,
    name: row.name,
    createdAt: row.created_at,
    sessionCount: row.session_count,
    lastActivityAt: row.last_activity_at ?? null,
    archivedAt: row.archived_at ?? null,
    ...(archivedBy ? { archivedBy: row.archived_by ?? null } : {}),
  }));
}

/** Sessions ordered by presented start and session ID. Refinement can move rows between keyset pages. */
interface sessions_SessionFilters {
  /** The Projects a related session may be told from, as the access decision admitted them; the list's own when absent. */
  readable?: AdmittedProjects;
  branch?: string;
  /** Sessions started at or after this instant (ms); under an activity window, sessions active at or after it. */
  since?: number;
  /** Sessions started before this instant (ms); a session started exactly at it is not listed. */
  until?: number;
  /**
   * What the window's two instants bound. `start` (the default) is when the session started. `activity` is the span
   * of its activity: a session is listed when it started before the window's end and its activity reaches the
   * window's start — its last event received then or later, and no end recorded before it. A session that started yesterday and is
   * live now is in today's window and in yesterday's. An activity window needs its start instant.
   */
  window?: 'start' | 'activity';
  /** `open` is a live session and `ended` one that is not, given `quietBefore`; without it, `open` is a session with no end recorded and `ended` one with an end. */
  state?: 'open' | 'ended';
  /**
   * The instant `sessionQuietBefore` answers for `now`. A read given both marks each session live or not, and an activity
   * window over open sessions needs no start instant: it opens at this one.
   */
  quietBefore?: number;
  /**
   * The instant working is judged against. A read given it marks each session working or not, and under an activity
   * window also lists every session working now, whatever its last receipt: a long turn sends nothing until it ends.
   */
  now?: number;
  /** The label of the member whose credential captured the session. */
  member?: string;
  /** The agent that captured the session, as the session records it. */
  agent?: string;
  /** One session, by its exact id. */
  sessionId?: string;
  /**
   * Which sessions this read admits by the fidelity of the transcripts behind
   * them. `full` admits only sessions every transcript of which the parser
   * could read completely; `any` admits all.
   *
   * `listSessions` defaults to `full` and `listSessionSummaries` to `any`, and
   * the difference is deliberate. Everything that assembles extraction material
   * reads the former; a person or an agent browsing history reads the latter.
   * The default fails closed on the expensive side: a session hidden from a
   * page is an absence someone can see, while knowledge extracted from a
   * transcript known to be incomplete reads exactly like knowledge that is not.
   */
  fidelity?: 'full' | 'any';
}

/**
 * When a session happened, for ordering: its own start where it has one, and
 * the receipt where it does not.
 *
 * The receipt records when the Deployment learned of a session, which is a
 * different instant from when the session ran. The two coincide for live
 * capture and diverge everywhere else — a month-old transcript imported today,
 * a spool drained days after an outage — and ordering on the receipt puts both
 * at the top of a list of recent work.
 *
 * The keyset predicate, the sort and the page cursor all derive from this one
 * expression. A sort changed without the other two leaves the cursor comparing
 * a column the rows are no longer ordered by, which drops and repeats rows
 * across pages rather than failing.
 */
/** The instant a session is ordered by: `PRESENTED_STARTED_AT` falling through to the first receipt, spelled flat to match the list indexes. */
const sessions_SESSION_OCCURRED_AT = sessions_import_SESSION_OCCURRED_AT;

async function sessions_listSessions(db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, opts: { limit?: number; cursor?: string } & sessions_SessionFilters = {}): Promise<sessions_import_Page<sessions_SessionRow>> {
  const listed = await sessions_selectSessions(db, { projectId: scope.projectId }, opts);
  return { cursor: listed.cursor, rows: listed.rows.map(({ projectId: _projectId, ...row }) => row) };
}

/**
 * Sessions of every admitted Project, newest first, one keyset page at a time: each Project seeks its own next sessions
 * and the page merges them. A session is keyed by its Project and its id, so the page orders by the instant, the
 * Project and then the id, and the cursor carries all three.
 */
async function sessions_listSessionsAcross(db: sessions_import_RelationalStore, set: AdmittedProjects, opts: { limit?: number; cursor?: string } & sessions_SessionFilters = {}): Promise<sessions_import_Page<sessions_SessionRow & { projectId: string }>> {
  return sessions_selectSessions(db, set, opts);
}

/** Whether the read bounds sessions by the span they were active. An activity window with no start instant bounds nothing it can seek. */
function sessions_activityWindow(opts: sessions_SessionFilters): boolean {
  if (opts.window !== 'activity') return false;
  if (opts.since === undefined) throw new RangeError('an activity window needs since');
  return true;
}

/**
 * Open sessions are read through their receipts: a live session was heard from after the quiet instant, so an activity
 * window opening there, or later, lists exactly the open sessions however much history the Project holds. A window of
 * starts with its own start instant keeps that meaning.
 */
function sessions_openWindow<T extends sessions_SessionFilters>(opts: T): T {
  if (opts.state !== 'open' || opts.quietBefore === undefined || (opts.window !== 'activity' && opts.since !== undefined)) return opts;
  return { ...opts, window: 'activity', since: Math.max(opts.since ?? opts.quietBefore + 1, opts.quietBefore + 1) };
}

/**
 * The one session page: the stored rows `readSessionPage` answers for the scope and filters, merged and presented, and
 * the cursor of the next page. A cursor this list did not issue reads nothing.
 */
async function sessions_selectSessions(
  db: sessions_import_RelationalStore,
  scope: { projectId: string } | AdmittedProjects,
  requested: { limit?: number; cursor?: string } & sessions_SessionFilters,
): Promise<sessions_import_Page<sessions_SessionRow & { projectId: string }>> {
  const opts = sessions_openWindow(requested);
  const active = sessions_activityWindow(opts);
  const across = !('projectId' in scope);
  const limit = sessions_import_clampLimit(opts.limit);
  const after = opts.cursor === undefined ? null : across ? sessions_import_decodeAcrossCursor(opts.cursor) : sessions_import_decodeCursor(opts.cursor);
  if (opts.cursor !== undefined && after === null) return { rows: [], cursor: null };
  const { received, working } = await sessions_import_readSessionPage(db, { scope, filters: opts, active, after, limit });
  const merged = await sessions_withRelated(db, opts.readable ?? (across ? scope : ownProject(scope)), sessions_mergeSessionPages(received, working), (row) => row.project_id as string);
  const rows = merged.map((row) => ({ ...sessions_toSession(row, row.project_id as string, opts.now, opts.quietBefore), projectId: row.project_id as string }));
  // The cursor carries the same value the sort ordered by. Both columns are
  // already on the row, so this is the SQL COALESCE read back rather than a
  // second definition of it.
  return across
    ? sessions_import_acrossPage(rows, limit, (r) => ({ createdAt: r.startedAt ?? r.firstReceivedAt, projectId: r.projectId, id: r.sessionId }))
    : sessions_import_page(rows, limit, (r) => ({ createdAt: r.startedAt ?? r.firstReceivedAt, id: r.sessionId }));
}

/**
 * A page of session rows with what each needs of the sessions it is related to: what the viewer's other Projects answer
 * as `elsewhere`, and an untitled launched session's launcher title as `launcher_title`. Both are read after the page,
 * in one statement each keyed by id, so the page's own read never looks past its rows.
 */
async function sessions_withRelated<T extends Record<string, unknown>>(db: sessions_import_RelationalStore, readable: AdmittedProjects, page: T[], projectOf: (row: T) => string): Promise<T[]> {
  const elsewhere = await elsewhereFor(db, readable, page, projectOf);
  const rows = page.map((row) => { const found = elsewhere(row); return { ...row, elsewhere: found, launcher_title: found.started_by?.title ?? null }; });
  // Only a launcher the projection resolved in the row's own Project is looked up.
  const launched = rows.filter((row) => typeof row.started_by_session === 'string' && (row.title == null || String(row.title).trim() === ''));
  if (launched.length === 0) return rows;
  const titles = await launcherTitles(db, launched.map((row) => [projectOf(row), row.started_by_session as string] as const));
  return rows.map((row) => launched.includes(row) ? { ...row, launcher_title: titles.get(JSON.stringify([projectOf(row), row.started_by_session])) ?? null } : row);
}

const descending = (x: string, y: string): number => (x < y ? 1 : x === y ? 0 : -1);

/** Two pages of session rows as one, each session once, in the order a page reads: newest occurrence first, then Project, then id. */
function sessions_mergeSessionPages(a: Record<string, unknown>[], b: Record<string, unknown>[]): Record<string, unknown>[] {
  if (b.length === 0) return a;
  const key = (row: Record<string, unknown>) => `${row.project_id as string}\u0000${row.session_id as string}`;
  const occurred = (row: Record<string, unknown>) => (row.started_at as number | null) ?? (row.first_received_at as number);
  const seen = new Set(a.map(key));
  return [...a, ...b.filter((row) => !seen.has(key(row)))].sort((x, y) =>
    occurred(y) - occurred(x) || descending(x.project_id as string, y.project_id as string) || descending(x.session_id as string, y.session_id as string));
}

/**
 * Elapsed source time, or observed time when a recorded endpoint anchors it. Synthetic transcript bounds establish
 * neither. A session shown open, one resumed after its recorded end included, is measured to its last receipt; the
 * recorded end stays as it is.
 */
async function sessions_sessionDurationMs(db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, sessionId: string): Promise<number | null> {
  const row = await sessionDurationRow(db, scope.projectId, sessionId);
  if (row === null) return null;
  const recorded = sessions_import_sourceTimestampsRecorded(sessions_import_CAPTURE_RULE_BUNDLES, row.agent);
  const start = recorded ? row.occurred_started_at ?? row.started_at : row.occurred_started_at === null ? row.started_at : null;
  const end = Number(row.open) === 1 ? null : recorded ? row.occurred_ended_at ?? row.ended_at : row.occurred_ended_at === null || row.ended_by !== null ? row.ended_at : null;
  if (start === null && end === null) return null;
  return Math.max(0, (end ?? row.last_received_at) - (start ?? row.first_received_at));
}

/**
 * A session's lifecycle columns, with no presented date over them. Admission,
 * reopening, ending and titling read these: a session presented as finished is
 * still open to the lifecycle until an end lands. A deleted session answers null.
 */
interface sessions_SessionLifecycle {
  machineId: string | null;
  createdByTokenId: string;
  startedAt: number | null;
  endedAt: number | null;
  firstReceivedAt: number;
}

async function sessions_sessionLifecycle(db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, sessionId: string): Promise<sessions_SessionLifecycle | null> {
  const row = await sessionLifecycleRow(db, scope.projectId, sessionId);
  return row === null ? null : {
    machineId: row.machine_id,
    createdByTokenId: row.created_by_token_id,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    firstReceivedAt: row.first_received_at,
  };
}

/** The counts a list shows beside each session: the counters its document's catalog row keeps. */
type sessions_ListCounts = Omit<sessions_SessionCounts, 'attachments'> & { turns: number };

/** The catalog counters of every named session; a session with no live document counts zero. */
async function sessions_sessionCountsFor(db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, sessionIds: readonly string[]): Promise<Map<string, sessions_ListCounts>> {
  const [rows] = await documentCountRows(db, [{ project: scope.projectId, sessions: sessionIds }]);
  return sessions_countsOf(sessionIds, rows ?? []);
}

/** The counters of the sessions whose documents the rows describe; every other named session counts zero. */
function sessions_countsOf(sessionIds: readonly string[], rows: readonly { session_id: string; turns: number; prompts: number; tool_calls: number; replies: number; plans: number }[]): Map<string, sessions_ListCounts> {
  const out = new Map<string, sessions_ListCounts>(sessionIds.map(id => [id, { turns: 0, prompts: 0, toolCalls: 0, responses: 0, plans: 0 }]));
  for (const row of rows) out.set(String(row.session_id), { turns: Number(row.turns), prompts: Number(row.prompts), toolCalls: Number(row.tool_calls), responses: Number(row.replies), plans: Number(row.plans) });
  return out;
}

/** A session row with the counts the rail shows beside it. */
interface sessions_SessionSummaryRow extends sessions_SessionRow {
  turnCount: number;
  promptCount: number;
  toolCallCount: number;
}

/** The session list with its rail facts: the catalog counters of the page's sessions only. The dashboard and the MCP tool both read the list through this. */
const sessions_listSessionSummaries = sessions_listSessionSummariesImpl;

async function sessions_listSessionSummariesImpl(db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, opts: { limit?: number; cursor?: string } & sessions_SessionFilters, nowMs: number): Promise<sessions_import_Page<sessions_SessionSummaryRow>> {
  // A person and an agent browsing history see every session, labelled by what
  // its transcript could carry; the caller may still narrow.
  const listed = await sessions_listSessions(db, scope, { fidelity: 'any', now: nowMs, ...opts });
  const ids = listed.rows.map((r) => r.sessionId);
  const counts = await sessions_sessionCountsFor(db, scope, ids);
  return {
    cursor: listed.cursor,
    rows: listed.rows.map((row) => {
      const c = counts.get(row.sessionId);
      return { ...row, turnCount: c?.turns ?? 0, promptCount: c?.prompts ?? 0, toolCallCount: c?.toolCalls ?? 0 };
    }),
  };
}

/** A session of a read across Projects, with the rail facts the per-Project list carries and the Project it belongs to. */
type sessions_SessionAcrossRow = sessions_SessionSummaryRow & { projectId: string };

/**
 * The session list across a set of Projects with the per-Project list's rail facts. Each child table is keyed by
 * Project first, so the facts are read per Project over that Project's ids on the page, every statement in one batch.
 */
const sessions_listSessionSummariesAcross = sessions_listSessionSummariesAcrossImpl;

async function sessions_listSessionSummariesAcrossImpl(db: sessions_import_RelationalStore, set: AdmittedProjects, opts: { limit?: number; cursor?: string } & sessions_SessionFilters, nowMs: number): Promise<sessions_import_Page<sessions_SessionAcrossRow>> {
  const listed = await sessions_listSessionsAcross(db, set, { fidelity: 'any', now: nowMs, ...opts });
  const byProject = new Map<string, string[]>();
  for (const row of listed.rows) byProject.set(row.projectId, [...(byProject.get(row.projectId) ?? []), row.sessionId]);
  const projects = [...byProject];
  const found = await documentCountRows(db, projects.map(([project, sessions]) => ({ project, sessions })));
  const counts = new Map<string, Map<string, sessions_ListCounts>>(projects.map(([projectId, ids], at) => [projectId, sessions_countsOf(ids, found[at]!)]));
  return {
    cursor: listed.cursor,
    rows: listed.rows.map((row) => {
      const c = counts.get(row.projectId)?.get(row.sessionId);
      return { ...row, turnCount: c?.turns ?? 0, promptCount: c?.prompts ?? 0, toolCallCount: c?.toolCalls ?? 0 };
    }),
  };
}

/** True when the project exists. The core answers what is there; a facade decides whether its caller may see it. */
const sessions_projectExists = projectExists;

/** True when the session exists inside the scope. `sessions` is keyed `(project_id, session_id)`, so containment is the only safe question to ask of a session id. */
async function sessions_sessionInScope(db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, sessionId: string): Promise<boolean> {
  return sessionInProject(db, scope.projectId, sessionId);
}

/**
 * True when the session sits inside the scope and the named machine holds it.
 *
 * One question, one answer: a session another machine captured reads the same
 * as one the Project never held, so a caller naming an id it does not own
 * learns nothing about whether that id exists.
 */
async function sessions_sessionHeldByMachine(db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, sessionId: string, machineId: string): Promise<boolean> {
  return sessionOnMachine(db, scope.projectId, sessionId, machineId);
}

/** True when the Project holds this session, whichever machine captured it: what a run's dispatch-named session is checked against before a write names it. */
const sessions_projectHoldsSession = async (db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, sessionId: string): Promise<boolean> => sessionInProject(db, scope.projectId, sessionId);

/** Whether a session inside the scope carries a title. The row a titling run owed, as the store holds it. */
async function sessions_sessionCarriesTitle(db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, sessionId: string): Promise<boolean> {
  return sessionHasTitle(db, scope.projectId, sessionId);
}

/** Which of these sessions the Project holds a row for, whatever their state. */
async function sessions_heldSessionIds(db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, sessionIds: readonly string[]): Promise<Set<string>> {
  return new Set(await heldSessionRows(db, scope.projectId, sessionIds));
}

/** Sessions whose original facts were recorded by a named importer. */
async function sessions_sessionsOwnedByImporter(db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, sessionIds: readonly string[], producer: string): Promise<Set<string>> {
  return new Set(await importerOwnedSessions(db, scope.projectId, sessionIds, producer));
}

/** How many of the Project's listed sessions the member uploaded with their own credentials, at most `max`. */
const sessions_ownSessionCount = (db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, memberId: string, max: number): Promise<number | null> =>
  ownSessionCountRow(db, scope.projectId, memberId, max);

/** Which of these sessions hold a prompt `producer` sent on the import channel. */
async function sessions_sessionsWithImportedPrompts(db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, sessionIds: readonly string[], producer: string): Promise<Set<string>> {
  return new Set(await sessionsHoldingImportedPrompts(db, scope.projectId, sessionIds, producer));
}

/** One session inside the scope, or null — including when the session exists under another project. */
/** One session; given `nowMs`, marked working or not, and given its quiet instant too, live or not. */
 async function sessions_getSession(db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, sessionId: string, nowMs?: number, quietBefore?: number, readable: AdmittedProjects = ownProject(scope)): Promise<(sessions_SessionRow & { publishedRevision: number; replyUnfinished: boolean }) | null> {
  const stored = await readSessionDetail(db, scope.projectId, sessionId, quietBefore ?? null);
  if (stored === null) return null;
  const [row] = await sessions_withRelated(db, readable, [stored], () => scope.projectId);
  return { ...sessions_toSession(row, scope.projectId, nowMs, quietBefore), publishedRevision: stored.published_revision, replyUnfinished: stored.reply_unfinished === 1 };
}

/** How many of each child a session holds. One statement per table rather than a join: the projections have no common key and a five-way LEFT JOIN would multiply rows. */
 async function sessions_sessionCounts(db: sessions_import_RelationalStore, scope: sessions_import_ReadScope, sessionId: string): Promise<sessions_SessionCounts> {
  return await sessionCountsRow(db, scope.projectId, sessionId) ?? { prompts: 0, toolCalls: 0, responses: 0, plans: 0, attachments: 0 };
}

export {
  type sessions_ProjectRow,
  type sessions_SessionRow,
  sessions_sessionLabel,
  type sessions_LabelFallback,
  sessions_labelFallback,
  sessions_WORKING_CAP_MS,
  sessions_listProjects,
  type sessions_SessionFilters,
  sessions_SESSION_OCCURRED_AT,
  sessions_listSessions,
  sessions_listSessionsAcross,
  sessions_getSession,
  sessions_sessionDurationMs,
  sessions_sessionLifecycle,
  sessions_sessionCounts,
  sessions_listSessionSummaries,
  type sessions_SessionAcrossRow,
  sessions_listSessionSummariesAcross,
  sessions_projectExists,
  sessions_sessionInScope,
  sessions_sessionHeldByMachine,
  sessions_projectHoldsSession,
  sessions_sessionCarriesTitle,
  sessions_heldSessionIds,
  sessions_sessionsOwnedByImporter,
  sessions_ownSessionCount,
  sessions_sessionsWithImportedPrompts,
};
