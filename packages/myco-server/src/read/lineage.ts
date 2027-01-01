import type { familyRefusal } from '@goondocks/myco-shared/vocabulary';
import type { RelationalStore } from '../core/adapters.js';
import type {
  FamilyChainEnd, FamilyChild, FamilyExchange, FamilyRelation, FamilySession, SessionFamily,
} from '@goondocks/myco-shared/session-family';
import { fromBase64, toBase64Url } from '../base64.js';
import { binaryOrder, type AdmittedProjects, type MaskedSource, type ProjectKey } from './scope.js';
import {
  FAMILY_CHAIN_DEPTH, familyChain, familyChildren, familySession, familySessions, familyThreads, newestFamilyChildren,
  type ChildKey, type FamilyChainRow, type FamilyChildRow, type FamilySessionRow,
} from '../db/lineage/family.js';
import { sessions_labelFallback, sessions_sessionLabel } from './catalog/sessions.js';
import { relationsOf, type Elsewhere } from '../core/lineage/relations.js';
import { projectNames, rowKey } from '../db/lineage/elsewhere.js';
import { exchangesOf } from '../db/lineage/evidence.js';
import { elsewhereFor } from './related.js';

export { FAMILY_CHAIN_DEPTH };
export type * from '@goondocks/myco-shared/session-family';

/** The `myco_sessions` collection that answers this read. */
export const FAMILY_COLLECTION = 'family';

/** The most children one page lists, and the default. */
export const FAMILY_PAGE_MAX = 100;
export const FAMILY_PAGE_DEFAULT = 50;
/** The most threads the first page lists. */
export const FAMILY_THREADS_SHOWN = 20;
/** The most exchanges with other sessions the first page tells of. */
export const FAMILY_EXCHANGES_SHOWN = 50;

export interface FamilyRequest {
  /** Whose children to list: the anchor (default), a session on its chain, or the session it continues; the nearest by that id. */
  of?: string;
  limit?: number;
  cursor?: string;
  quietBefore: number | null;
  /** Whether the first page lists the anchor's threads (default true). */
  threads?: boolean;
}

/** The read's refusals, each a reason a caller can act on. */
export type FamilyRefusal = typeof familyRefusal.values[number];

/** What a refusal says, the same on the page's route and the tool: what was wrong and the call to make instead. */
export const FAMILY_REFUSALS: Readonly<Record<FamilyRefusal, string>> = {
  not_found: 'Session not found in this Project.',
  of_not_in_family: 'of must name the session read, a session above it in its family, or the session it continues; read the family without of to see them.',
  invalid_cursor: 'The family cursor is invalid or was made for another session, parent or Project; read the family again without cursor.',
};

function familySessionOf(row: FamilySessionRow, { starter, names }: { starter: (row: FamilySessionRow) => Elsewhere; names: ReadonlyMap<string, string> }): FamilySession {
  return {
    sessionId: row.session_id, projectId: row.project_id, projectName: names.get(row.project_id) ?? null,
    label: sessions_sessionLabel(row.title, row.first_prompt, row.agent, sessions_labelFallback(row.label_fallback, starter(row).started_by)),
    title: row.title?.trim() || null,
    agent: row.agent, startedAt: row.started_at, endedAt: row.ended_at, lastActiveAt: row.activity_at,
  };
}

const encodeText = (text: string): string => toBase64Url(new TextEncoder().encode(text));
function decodeText(text: string): string | null {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(fromBase64(text)); } catch { return null; }
}

/** A children cursor names the Project, the anchor and the parent it was made for, `of` as its row's key, and the last child shown. */
function encodeFamilyCursor(projectId: string, anchor: string, of: string, key: ChildKey): string {
  return encodeText(JSON.stringify(['family', projectId, anchor, of, key.at, key.sessionId, key.projectId]));
}

/** The key a cursor continues after, or null when it is not one, or was made for another Project, anchor or parent. */
function decodeFamilyCursor(cursor: string, projectId: string, anchor: string, of: string): ChildKey | null {
  const text = decodeText(cursor);
  if (text === null) return null;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!Array.isArray(value) || value.length !== 7) return null;
  const [tag, project, at0, parent, at, sessionId, childProject] = value as unknown[];
  if (tag !== 'family' || project !== projectId || at0 !== anchor || parent !== of) return null;
  return Number.isSafeInteger(at) && typeof sessionId === 'string' && sessionId.length > 0 && typeof childProject === 'string' ? { at: at as number, sessionId, projectId: childProject } : null;
}

/** The relation a session's lead is followed by: "started by" when its start recorded one, else "continues"; null with neither. */
const followedOf = (row: FamilySessionRow): FamilyRelation | null =>
  row.started_by_recorded === 1 ? 'started_by' : row.continues_recorded === 1 ? 'continues' : null;

const keyOf = (row: FamilySessionRow): string => rowKey(row.project_id, row.session_id);

/** The anchor and the sessions above it, nearest first, with what the viewer's other Projects answered for each on the way. */
interface Chain { rows: FamilyChainRow[]; starter: (row: FamilySessionRow) => Elsewhere; end: FamilyChainEnd; endRelation: FamilyRelation | null }

/**
 * Walks up from the anchor: inside a Project in one statement, and on in another where the lead is the one session by its
 * id there. A session stands once in a chain, so a lead already on it ends the walk; the same id in another Project is another session.
 */
async function chainOf(db: RelationalStore, viewer: AdmittedProjects, project: string, session: string, quiet: number | null): Promise<Chain | null> {
  const rows = await familyChain(db, project, session, quiet);
  if (rows.length === 0) return null;
  const held = new Set(rows.map(keyOf)), answers = new Map<FamilySessionRow, Elsewhere>();
  const starter = (row: FamilySessionRow) => answers.get(row) ?? {};
  for (;;) {
    const top = rows.at(-1)!, asked = rows.filter((row) => !answers.has(row));
    const found = await elsewhereFor(db, viewer, asked, (row) => row.project_id);
    for (const row of asked) answers.set(row, found(row));
    const endRelation = followedOf(top), { startedBy, continues } = relationsOf(top, top.project_id, starter(top)), lead = startedBy ?? continues;
    const end = (why: FamilyChainEnd): Chain => ({ rows, starter, end: why, endRelation });
    if (lead === null) return end('root');
    if (lead.outside) return end('outside');
    if (held.has(rowKey(lead.projectId, lead.sessionId))) return end('loop');
    // A live lead in the same Project that the walk did not take is past its bound.
    const room = FAMILY_CHAIN_DEPTH - (rows.length - 1);
    if (room <= 0 || lead.projectId === top.project_id) return end('depth');
    const above = await familyChain(db, lead.projectId, lead.sessionId, quiet);
    if (above.length === 0) { answers.set(top, { ...starter(top), [endRelation!]: undefined }); return end('outside'); }
    for (const row of above.slice(0, room)) {
      if (held.has(keyOf(row))) break;
      held.add(keyOf(row));
      rows.push({ ...row, depth: rows.length, relation: row.relation ?? endRelation });
    }
  }
}

const byStart = (a: FamilyChildRow, b: FamilyChildRow): number => a.at - b.at || binaryOrder(a.session_id, b.session_id) || binaryOrder(a.project_id, b.project_id);

/**
 * The family of `sessionId`, a session of `scope`'s Project, as `viewer` may see it: the chain above it and one page of
 * one parent's direct children, over every Project they may read. A page reads a fixed number of statements, and the
 * chain one more for each time it goes on in another Project.
 */
export async function sessionFamily({ db, mask: openMask }: MaskedSource, scope: ProjectKey, viewer: AdmittedProjects, sessionId: string, request: FamilyRequest): Promise<SessionFamily | FamilyRefusal> {
  const chain = await chainOf(db, viewer, scope.projectId, sessionId, request.quietBefore);
  if (chain === null) return 'not_found';
  const [anchor, ...above] = chain.rows as [FamilyChainRow, ...FamilyChainRow[]];
  const held = new Map<string, FamilySessionRow>(chain.rows.map((row) => [keyOf(row), row]));
  // A session started by one and continuing another: the chain follows its launcher, and the session it continues is
  // read beside it, one row by key.
  const own = relationsOf(anchor, scope.projectId, chain.starter(anchor)), { continues } = own;
  const beside = own.startedBy !== null && continues !== null && !continues.outside && !held.has(rowKey(continues.projectId, continues.sessionId)) ? continues : null;
  const continuedRow = beside === null ? null : await familySession(db, beside.projectId, beside.sessionId, request.quietBefore);
  if (continuedRow !== null) held.set(keyOf(continuedRow), continuedRow);
  // Two sessions of one family may share an id, each in its own Project: the nearest is meant.
  const of = request.of ?? sessionId, parent = [...held.values()].find((row) => row.session_id === of);
  if (parent === undefined) return 'of_not_in_family';
  const from = request.cursor === undefined ? null : decodeFamilyCursor(request.cursor, scope.projectId, sessionId, keyOf(parent));
  if (request.cursor !== undefined && from === null) return 'invalid_cursor';
  const limit = Math.min(Math.max(1, Number.isSafeInteger(request.limit) ? request.limit! : FAMILY_PAGE_DEFAULT), FAMILY_PAGE_MAX);

  const read = await familyChildren(db, viewer, { project: parent.project_id, parent: of, quiet: request.quietBefore, limit: limit + 1, from });
  // One child named by both relations is listed once, as started.
  const distinct = new Map<string, FamilyChildRow>();
  for (const row of read.sort(byStart)) { const key = keyOf(row); if (!distinct.has(key)) distinct.set(key, row); }
  const ordered = [...distinct.values()];
  const window = ordered.slice(0, limit);
  const more = ordered.length > limit;
  const last = window.at(-1);
  const exchanges = request.cursor !== undefined || parent !== anchor ? null : await exchangesOf(db, viewer, { project: scope.projectId, session: sessionId, limit: FAMILY_EXCHANGES_SHOWN + 1 });
  const met = new Map<string, { session: FamilySessionRow; exchanges: FamilyExchange[] }>();
  const others = new Map((exchanges ?? []).map((row) => [rowKey(row.project_id, row.session_id), [row.project_id, row.session_id] as const]));
  for (const session of await familySessions(db, [...others.values()], request.quietBefore)) met.set(keyOf(session), { session, exchanges: [] });
  for (const row of exchanges?.slice(0, FAMILY_EXCHANGES_SHOWN) ?? []) {
    met.get(rowKey(row.project_id, row.session_id))?.exchanges.push({ kind: 'handed_work', given: row.given === 1, title: row.title, through: row.source, at: row.at });
  }
  const shown = window.filter((row) => !held.has(keyOf(row)));
  const unasked: FamilySessionRow[] = [...shown, ...(continuedRow === null ? [] : [continuedRow]), ...[...met.values()].map(({ session }) => session)];
  const [found, names] = await Promise.all([
    elsewhereFor(db, viewer, unasked, (row) => row.project_id),
    projectNames(db, [...held.values(), ...unasked].map((row) => row.project_id).filter((project) => project !== scope.projectId)),
  ]);
  const sessionOf = (row: FamilySessionRow) => familySessionOf(row, { names, starter: unasked.includes(row) ? found : chain.starter });

  const threads = request.cursor !== undefined || request.threads === false ? null : await familyThreads(db, scope.projectId, sessionId, FAMILY_THREADS_SHOWN + 1);
  // A thread's label comes from its raw event, which only the uploader may read unmasked: it is withheld while it cannot be masked.
  const mask = threads?.some((row) => row.label !== null) ? await openMask() : null;
  return {
    session: sessionOf(anchor),
    ...own,
    continued: continuedRow === null ? null : sessionOf(continuedRow),
    chain: above.map((row) => ({ relation: row.relation as FamilyRelation, session: sessionOf(row) })),
    chainEnd: chain.end,
    chainEndRelation: chain.endRelation,
    of,
    children: shown.map((row): FamilyChild => ({ relation: row.relation, session: sessionOf(row) })),
    cursor: more && last !== undefined ? encodeFamilyCursor(scope.projectId, sessionId, keyOf(parent), { at: last.at, sessionId: last.session_id, projectId: last.project_id }) : null,
    workedWith: exchanges === null ? null : {
      // In the order of each one's newest exchange.
      rows: [...others.keys()].flatMap((key) => met.get(key) ?? []).filter((row) => row.exchanges.length > 0).map(({ session, exchanges: between }) => ({ session: sessionOf(session), exchanges: between })),
      more: exchanges.length > FAMILY_EXCHANGES_SHOWN,
    },
    threads: threads === null ? null : {
      rows: threads.slice(0, FAMILY_THREADS_SHOWN).map((row) => ({ id: row.thread_id, source: row.source, label: row.label === null || mask === null ? null : mask(row.label), at: row.at })),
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
export async function newestRelatedSessions(db: RelationalStore, scope: ProjectKey, sessionId: string, limit: number): Promise<RelatedNewest[]> {
  const anchor = await familySession(db, scope.projectId, sessionId, null);
  if (anchor === null) return [];
  const { continues } = relationsOf(anchor, scope.projectId);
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
