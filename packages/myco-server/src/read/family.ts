/**
 * A session's family, the one read every page and tool that names a related session goes through.
 *
 * `relatedSession` is the projection: a relation the session's own start recorded is either a live session of the same
 * Project, named by its id, or the one marker that carries nothing else. A lead in another Project, on another server,
 * deleted, or never captured answers that same marker to every reader, so no response or cursor can tell them apart.
 * Launchers' telemetry reports are not read here: they decide no link.
 */
import type { RelationalStore } from '../core/adapters.js';
import { fromBase64, toBase64Url } from '../base64.js';
import { binaryOrder, type ReadScope } from './scope.js';
import {
  familyChain, familyChildren, familyThreads,
  type FamilyChainRow, type FamilyChildRow, type FamilyRelationKind, type FamilySessionRow, type RelationColumns,
} from '../db/sessions/family.js';
import { sessions_labelFallback, sessions_sessionLabel } from './catalog/sessions.js';

export { FAMILY_CHAIN_DEPTH } from '../db/sessions/family.js';
export type { FamilyRelationKind } from '../db/sessions/family.js';

/** The one answer for a related session that is not a live session of this Project. It carries nothing else. */
export interface OutsideSession { outside: true }
/** A related session as the projection answers it: a live session of the Project, or the marker. */
export type RelatedSession = { outside: false; sessionId: string } | OutsideSession;

export const OUTSIDE_SESSION: OutsideSession = Object.freeze({ outside: true });

/**
 * The projection. `recorded` says whether the session's own start named a session by this relation; `resolved` is that
 * session's id only when it is live in the same Project, as `relatedSessionColumns` reads it. Null when nothing was
 * recorded; the marker when it did not resolve.
 */
export function relatedSession(recorded: unknown, resolved: unknown): RelatedSession | null {
  if (Number(recorded) !== 1 && recorded !== true) return null;
  return typeof resolved === 'string' && resolved.length > 0 ? { outside: false, sessionId: resolved } : OUTSIDE_SESSION;
}

/** Both relations of a row read with `familyRelationColumns`. */
export function relationsOf(row: RelationColumns | Record<string, unknown>): { startedBy: RelatedSession | null; continues: RelatedSession | null } {
  const r = row as Record<string, unknown>;
  return { startedBy: relatedSession(r.started_by_recorded, r.started_by_session), continues: relatedSession(r.continues_recorded, r.continues_session) };
}

/** A live session of the family, with the facts a page or tool names it by. */
export interface FamilySession {
  sessionId: string;
  label: string;
  /** Its own title; null when untitled, whatever its label falls back to. */
  title: string | null;
  agent: string | null;
  startedAt: number | null;
  endedAt: number | null;
  lastActiveAt: number;
}

/** How a session above the anchor stands to the one below it. */
export interface FamilyStep { relation: FamilyRelationKind; session: FamilySession }

/** Why the chain above the anchor ends where it does. */
export type FamilyChainEnd =
  /** The top session's start named no lead. */
  | 'root'
  /** The top session's lead is not a live session of this Project: the marker stands above it. */
  | 'outside'
  /** The top session's lead is already on the chain, which is shown once. */
  | 'loop'
  /** The chain reached `FAMILY_CHAIN_DEPTH` sessions with a lead still above. */
  | 'depth';

/** A child of the listed parent: a session whose own start names it, "started by" or "continues". */
export interface FamilyChild { relation: FamilyRelationKind; session: FamilySession }

/** A thread inside the anchor, recorded by its harness: listed in its family, never a session and never counted as one. */
export interface FamilyThread { id: string; source: 'transcript' | 'hook'; label: string | null; at: number }

export interface SessionFamily {
  /** The session read. */
  session: FamilySession;
  /** Its own relations, projected. */
  startedBy: RelatedSession | null;
  continues: RelatedSession | null;
  /** The live sessions above it, nearest first, each reached by the relation its lower neighbour's start recorded. */
  chain: FamilyStep[];
  /** Why the chain stops; with `outside`, the top session's lead is the marker. */
  chainEnd: FamilyChainEnd;
  /** The relation the top session's start recorded to the lead the chain stops before; null at a root. */
  chainEndRelation: FamilyRelationKind | null;
  /** The session whose direct children `children` lists: the anchor, or one on its chain. */
  of: string;
  /** One page of `of`'s direct children, by start then id. A session already shown above is not listed again. */
  children: FamilyChild[];
  /** The next page of `of`'s children, bound to this Project, anchor and parent; null on the last page. */
  cursor: string | null;
  /** The threads inside the anchor, on the first page only; `more` when the bound stopped the list. */
  threads: { rows: FamilyThread[]; more: boolean } | null;
}

/** The `myco_sessions` collection that answers this read. */
export const FAMILY_COLLECTION = 'family';

/** The most children one page lists, and the default. */
export const FAMILY_PAGE_MAX = 100;
export const FAMILY_PAGE_DEFAULT = 50;
/** The most threads the first page lists. */
export const FAMILY_THREADS_SHOWN = 20;

export interface FamilyRequest {
  /** Whose children to list: the anchor (default) or a session on its chain. */
  of?: string;
  limit?: number;
  cursor?: string;
  quietBefore: number | null;
  /** Whether the first page lists the anchor's threads (default true). */
  threads?: boolean;
}

/** The read's refusals, each a reason a caller can act on. */
export type FamilyRefusal = 'not_found' | 'of_not_in_family' | 'invalid_cursor';

/** What a refusal says, the same on the page's route and the tool: what was wrong and the call to make instead. */
export const FAMILY_REFUSALS: Readonly<Record<FamilyRefusal, string>> = {
  not_found: 'Session not found in this Project.',
  of_not_in_family: 'of must name the session read or a session above it in its family; read the family without of to see its chain.',
  invalid_cursor: 'The family cursor is invalid or was made for another session, parent or Project; read the family again without cursor.',
};

function familySessionOf(row: FamilySessionRow): FamilySession {
  return {
    sessionId: row.session_id,
    label: sessions_sessionLabel(row.title, row.first_prompt, row.agent, sessions_labelFallback(row.label_fallback)),
    title: row.title?.trim() || null,
    agent: row.agent, startedAt: row.started_at, endedAt: row.ended_at, lastActiveAt: row.activity_at,
  };
}

interface CursorKey { at: number; sessionId: string }

const encodeText = (text: string): string => toBase64Url(new TextEncoder().encode(text));
function decodeText(text: string): string | null {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(fromBase64(text)); } catch { return null; }
}

/** A children cursor names the Project, the anchor and the parent it was made for, and the last child shown. */
function encodeFamilyCursor(projectId: string, anchor: string, of: string, key: CursorKey): string {
  return encodeText(JSON.stringify(['family', projectId, anchor, of, key.at, key.sessionId]));
}

/** The key a cursor continues after, or null when it is not one, or was made for another Project, anchor or parent. */
function decodeFamilyCursor(cursor: string, projectId: string, anchor: string, of: string): CursorKey | null {
  const text = decodeText(cursor);
  if (text === null) return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(value) || value.length !== 6) return null;
  const [tag, project, at0, parent, at, sessionId] = value as unknown[];
  if (tag !== 'family' || project !== projectId || at0 !== anchor || parent !== of) return null;
  return Number.isSafeInteger(at) && typeof sessionId === 'string' && sessionId.length > 0 ? { at: at as number, sessionId } : null;
}

/** Where the chain stops, from its top session's own followed relation. */
function chainEndOf(top: FamilyChainRow, held: ReadonlySet<string>): FamilyChainEnd {
  const { startedBy, continues } = relationsOf(top);
  const followed = startedBy ?? continues;
  if (followed === null) return 'root';
  if (followed.outside) return 'outside';
  // A live lead the walk did not take is either already on the chain or past the bound.
  return held.has(followed.sessionId) ? 'loop' : 'depth';
}

/** The relation a session's lead is followed by: "started by" when its start recorded one, else "continues"; null with neither. */
function followedRelation(row: FamilyChainRow): FamilyRelationKind | null {
  const { startedBy, continues } = relationsOf(row);
  return startedBy !== null ? 'started_by' : continues !== null ? 'continues' : null;
}

const byStart = (a: FamilyChildRow, b: FamilyChildRow): number => a.at - b.at || binaryOrder(a.session_id, b.session_id);

/**
 * The family of `sessionId` in its Project: the chain above it and one page of one parent's direct children. Reads one
 * statement for the chain and two bounded statements for the page, whatever the family's size.
 */
export async function sessionFamily(db: RelationalStore, scope: ReadScope, sessionId: string, request: FamilyRequest): Promise<SessionFamily | FamilyRefusal> {
  const rows = await familyChain(db, scope.projectId, sessionId, request.quietBefore);
  const anchor = rows.find((row) => row.depth === 0);
  if (anchor === undefined) return 'not_found';
  const above = rows.filter((row) => row.depth > 0);
  const held = new Set(rows.map((row) => row.session_id));
  const of = request.of ?? sessionId;
  if (!held.has(of)) return 'of_not_in_family';
  const from = request.cursor === undefined ? null : decodeFamilyCursor(request.cursor, scope.projectId, sessionId, of);
  if (request.cursor !== undefined && from === null) return 'invalid_cursor';
  const limit = Math.min(Math.max(1, Number.isSafeInteger(request.limit) ? request.limit! : FAMILY_PAGE_DEFAULT), FAMILY_PAGE_MAX);

  const read = await familyChildren(db, { project: scope.projectId, parent: of, quiet: request.quietBefore, limit: limit + 1, from });
  // One child named by both relations is listed once, as started.
  const distinct = new Map<string, FamilyChildRow>();
  for (const row of read.sort(byStart)) if (!distinct.has(row.session_id)) distinct.set(row.session_id, row);
  const ordered = [...distinct.values()];
  const window = ordered.slice(0, limit);
  const more = ordered.length > limit;
  const last = window.at(-1);
  const children = window.filter((row) => !held.has(row.session_id)).map((row): FamilyChild => ({ relation: row.relation, session: familySessionOf(row) }));

  const threads = request.cursor !== undefined || request.threads === false ? null : await familyThreads(db, scope.projectId, sessionId, FAMILY_THREADS_SHOWN + 1);
  const top = above.at(-1) ?? anchor;
  return {
    session: familySessionOf(anchor),
    ...relationsOf(anchor),
    chain: above.map((row) => ({ relation: row.relation as FamilyRelationKind, session: familySessionOf(row) })),
    chainEnd: chainEndOf(top, held),
    chainEndRelation: followedRelation(top),
    of,
    children,
    cursor: more && last !== undefined ? encodeFamilyCursor(scope.projectId, sessionId, of, { at: last.at, sessionId: last.session_id }) : null,
    threads: threads === null ? null : {
      rows: threads.slice(0, FAMILY_THREADS_SHOWN).map((row) => ({ id: row.thread_id, source: row.source, label: row.label, at: row.at })),
      more: threads.length > FAMILY_THREADS_SHOWN,
    },
  };
}
