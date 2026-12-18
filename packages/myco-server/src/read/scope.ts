import type { CaptureMask, RelationalStore } from '../core/adapters.js';

export type MachineScope = { all: true } | { all: false; memberId: string };

/** The Project key for an internal query. It carries no authority. */
export interface ProjectKey {
  readonly projectId: string;
}

/** The query filter covers the projects table or at most MAX_NAMED_PROJECTS explicit keys. */
export type ProjectFilter =
  | { readonly all: true }
  | { readonly all: false; readonly projectIds: readonly string[] };

/**
 * The Projects a list, count or summary may read, as the access decision admitted them: every Project, the caller's
 * own, or the Projects named (one for a read of one Project). It carries no authority; only the decision lowers to it,
 * and only `admittedProjectsSql` turns it into rows.
 */
export type AdmittedProjects = Readonly<
  | { kind: 'unrestricted' }
  | { kind: 'mine'; memberId: string }
  | { kind: 'named'; projectIds: readonly string[] }>;

/** The same Projects as the filter the reads that do not yet start from the relation take: totals, facets and maps. */
export function projectFilterOf(admitted: AdmittedProjects | ProjectKey): ProjectFilter {
  if ('projectId' in admitted) return { all: false, projectIds: [admitted.projectId] };
  return admitted.kind === 'named' ? { all: false, projectIds: admitted.projectIds } : { all: true };
}

/**
 * A LIKE pattern matching `text` anywhere, with the pattern's own metacharacters escaped; the statement names `\` as
 * its escape (`LIKE ? ESCAPE '\'`). SQLite's LIKE folds case for ASCII letters only.
 */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** A page of rows and the cursor that fetches the next one, or null at the end of the set. */
export interface Page<T> {
  readonly rows: readonly T[];
  readonly cursor: string | null;
}

export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 200;

/** A cursor is `<createdAt>:<id>` — the (created_at, id) key the projection indexes are ordered by. */
export function encodeCursor(createdAt: number, id: string): string {
  return `${createdAt}:${id}`;
}

/** The cursor's key, or null when the text is not one; a malformed cursor is refused rather than treated as absent, so a client never silently receives page one when it asked for page nine. */
export function decodeCursor(cursor: string): { createdAt: number; id: string } | null {
  const split = cursor.indexOf(':');
  if (split <= 0) return null;
  const createdAt = Number(cursor.slice(0, split));
  const id = cursor.slice(split + 1);
  return Number.isSafeInteger(createdAt) && id.length > 0 ? { createdAt, id } : null;
}

/** The caller's page size within bounds; anything absent, non-integer or below one takes the default. */
export function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isSafeInteger(limit) || limit < 1) return DEFAULT_PAGE;
  return Math.min(limit, MAX_PAGE);
}

/** The page size and the key the cursor names, or null for a malformed cursor — refused rather than treated as absent. `after` is null on page one. */
export function keysetPage(opts: { limit?: number; cursor?: string }): { limit: number; after: { createdAt: number; id: string } | null } | null {
  const limit = clampLimit(opts.limit);
  if (opts.cursor === undefined) return { limit, after: null };
  const after = decodeCursor(opts.cursor);
  return after === null ? null : { limit, after };
}

/** The most ids one statement names in an `IN (…)` list. The hosted store admits 100 bound parameters per statement; the scope's own binding takes one, and a margin keeps a statement that binds a few more still under the ceiling. */
const MAX_IN_LIST = 90;

/**
 * The most Projects a read across Projects may name. Its statements bind the list beside their own filters, a keyset
 * cursor and a limit, which come to at most 16 more values, and the whole stays under the store's 100.
 */
export const MAX_NAMED_PROJECTS = 64;

/** `ids` in runs no longer than `MAX_IN_LIST`, so every statement over one run stays under the store's parameter ceiling. */
export function inListChunks<T>(ids: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < ids.length; i += MAX_IN_LIST) out.push(ids.slice(i, i + MAX_IN_LIST));
  return out;
}

/** Trims an over-fetched row set to the page and emits a cursor only when the extra row proved another page exists. */
export function page<T>(rows: readonly T[], limit: number, key: (row: T) => { createdAt: number; id: string }): Page<T> {
  const more = rows.length > limit;
  const out = more ? rows.slice(0, limit) : rows;
  if (!more || out.length === 0) return { rows: out, cursor: null };
  const last = key(out[out.length - 1]);
  return { rows: out, cursor: encodeCursor(last.createdAt, last.id) };
}

/** A store, and the mask for the names agents gave: null while a stored key cannot be opened. The caller hands the mask in, because no read opens a stored key. */
export interface MaskedSource { db: RelationalStore; mask: () => Promise<CaptureMask | null> }

/** SQLite BINARY collation orders UTF-8 bytes. */
export function binaryOrder(a: string, b: string): number {
  const left = new TextEncoder().encode(a), right = new TextEncoder().encode(b);
  const at = left.findIndex((byte, index) => byte !== right[index]);
  return at < 0 ? left.length - right.length : left[at]! - (right[at] ?? -1);
}
