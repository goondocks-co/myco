import type { RelationalStore } from '../core/adapters.js';
import type {
  FamilyChainEnd, FamilyChild, FamilyRelation, FamilySession, OutsideSession, RelatedSession, SessionFamily,
} from '@goondocks/myco-shared/session-family';
import { fromBase64, toBase64Url } from '../base64.js';
import { binaryOrder, type ReadScope } from './scope.js';
import {
  familyChain, familyChildren, familySession, familyThreads, newestFamilyChildren,
  type FamilyChainRow, type FamilyChildRow, type FamilySessionRow, type RelationColumns,
} from '../db/sessions/family.js';
import { sessions_labelFallback, sessions_sessionLabel } from './catalog/sessions.js';

export { FAMILY_CHAIN_DEPTH } from '../db/sessions/family.js';
export type * from '@goondocks/myco-shared/session-family';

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

/** The `myco_sessions` collection that answers this read. */
export const FAMILY_COLLECTION = 'family';

/** The most children one page lists, and the default. */
export const FAMILY_PAGE_MAX = 100;
export const FAMILY_PAGE_DEFAULT = 50;
/** The most threads the first page lists. */
export const FAMILY_THREADS_SHOWN = 20;

export interface FamilyRequest {
  /** Whose children to list: the anchor (default), a session on its chain, or the session it continues. */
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
  of_not_in_family: 'of must name the session read, a session above it in its family, or the session it continues; read the family without of to see them.',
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
function followedRelation(row: FamilyChainRow): FamilyRelation | null {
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
  // A session started by one and continuing another: the chain follows its launcher, and the session it continues is
  // read beside it, one row by key.
  const own = relationsOf(anchor);
  const continuedId = own.startedBy !== null && own.continues !== null && !own.continues.outside && !held.has(own.continues.sessionId) ? own.continues.sessionId : null;
  const continuedRow = continuedId === null ? null : await familySession(db, scope.projectId, continuedId, request.quietBefore);
  if (continuedRow !== null) held.add(continuedRow.session_id);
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
    ...own,
    continued: continuedRow === null ? null : familySessionOf(continuedRow),
    chain: above.map((row) => ({ relation: row.relation as FamilyRelation, session: familySessionOf(row) })),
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

/** A session related to another, as the family names it, newest first: what plan curation weighs a plan's state on. */
export interface RelatedNewest { sessionId: string; relation: 'continues' | 'started' | 'continued_by' }

/**
 * The `limit` newest sessions related to `sessionId` in its Project: the live session it continues, and the newest of
 * what it started and what continues it, ordered by start, newest first. Three statements, each reading its own rows.
 */
export async function newestRelatedSessions(db: RelationalStore, scope: ReadScope, sessionId: string, limit: number): Promise<RelatedNewest[]> {
  const anchor = await familySession(db, scope.projectId, sessionId, null);
  if (anchor === null) return [];
  const { continues } = relationsOf(anchor);
  const lead = continues === null || continues.outside ? null : await familySession(db, scope.projectId, continues.sessionId, null);
  const children = await newestFamilyChildren(db, { project: scope.projectId, parent: sessionId, limit });
  const rows: Array<RelatedNewest & { at: number }> = [
    ...(lead === null ? [] : [{ sessionId: lead.session_id, relation: 'continues' as const, at: lead.at }]),
    ...children.map((row) => ({ sessionId: row.session_id, relation: row.relation === 'started_by' ? 'started' as const : 'continued_by' as const, at: row.at })),
  ];
  const distinct = new Map<string, RelatedNewest & { at: number }>();
  for (const row of rows.sort((a, b) => b.at - a.at || binaryOrder(b.sessionId, a.sessionId))) if (!distinct.has(row.sessionId)) distinct.set(row.sessionId, row);
  return [...distinct.values()].slice(0, limit).map(({ sessionId: id, relation }) => ({ sessionId: id, relation }));
}
