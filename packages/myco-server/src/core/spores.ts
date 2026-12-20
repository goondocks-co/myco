/**
 * Spores and their supersession lineage, server-side.
 *
 * Three properties the 1.4 vault encodes and a translation drops silently:
 *
 * **The terminal-session gate.** An intelligence task must not read a spore
 * from a session still in flight — the session's own conclusions are not
 * settled yet. 1.4 expresses this as `sessions.status != 'active'`; here the
 * session facts carry `ended_at`, so a session is terminal once it has one.
 * Callers that are not intelligence tasks leave the gate off and see
 * everything, and a direct `sessionId` lookup always bypasses it.
 *
 * **Supersession lineage reads resolution events alone.** 1.4 also reads
 * `graph_edges` of type `SUPERSEDED_BY`, but that table retires with the
 * semantic graph, and the supersede path writes both inside one transaction
 * (`packages/myco/src/spores/write.ts`) — every edge has a resolution event
 * committed beside it, so the events are the complete record.
 *
 * **A status change and its resolution event are one write.** A status moved
 * without its event leaves a spore superseded by nothing, which no reader can
 * repair; a batch is atomic by contract, so the pair commits or neither does.
 */
import type { RelationalStore } from './adapters.js';
import { decodeCursor, encodeCursor, MAX_PAGE, type AdmittedProjects, type ProjectKey } from '../read/scope.js';
import { decodeProjectCursor, encodeProjectCursor } from '../read/project-cursor.js';
import { countEmbeddedCurrentSpores, readSporePage, type SporeBrowseFilters, type SporePageKey } from '../db/spores/browse.js';
import { SPORE_MIN_CALIBRATION } from '@goondocks/myco-shared/relevance';
import { SPORE_DAY_MS, sporeTotal, sporeTotalAndFacets, utcDays, type SporeCountFilters, type SporeFacetCounts } from '../db/spores/counts.js';
import { readOriginPage, type OriginFilter } from '../db/spores/origins.js';
import { listSupersedingSporeIdsOf } from '../db/spores/edges.js';

export const SPORE_STATUSES = ['active', 'superseded', 'consolidated', 'obsolete'] as const;
export type SporeStatus = (typeof SPORE_STATUSES)[number];

export const RESOLUTION_ACTIONS = ['supersede', 'consolidate', 'obsolete'] as const;
export type ResolutionAction = (typeof RESOLUTION_ACTIONS)[number];

/** The largest spore body any writer accepts, bounding one row against a caller that would grow it without limit. */
export const MAX_SPORE_CONTENT_BYTES = 256 * 1024;

export const DEFAULT_SPORE_LIMIT = 50;
export const MAX_SPORE_LIMIT = 200;

/** How much of a body an inventory listing carries, so a sweep can survey a whole vault without pulling it into a model's context. */
export const SPORE_PREVIEW_CHARS = 200;

/** How many spores one run may read in full, past which the surface answers that the budget is spent; a sweep judges by previews and spends its reads on the clusters it means to resolve. */
export const SPORE_FULL_READ_BUDGET = 12;

/** The largest body one full read carries, so a single spore cannot flood a model's context; a body longer than this arrives cut, and the answer says so. */
export const SPORE_BODY_CHARS = SPORE_PREVIEW_CHARS * 40;

/** A pull request or a commit a write cites in place of a session. A kind without a ref is unrepresentable. */
export interface SporeProvenance {
  kind: 'pr' | 'commit';
  ref: string;
}

export interface SporeInsert {
  channel?: 'import';
  id: string;
  agentId: string;
  sessionId: string | null;
  observationType: string;
  status?: SporeStatus;
  content: string;
  context: string | null;
  importance?: number;
  filePath: string | null;
  tags: string | null;
  contentHash: string | null;
  properties: string | null;
  /** The principal instance that wrote it: a member id, a run id; null on rows written before the column existed. */
  author: string | null;
  /** What the write cites when it names no session; absent on a write that names one. */
  provenance?: SporeProvenance | null;
  /**
   * The ≈40-token projection injection and search previews render, or null
   * until a run derives one.
   *
   * Optional so a write site that has no line omits it rather than spelling a
   * null; every line is null until an extraction run derives one.
   */
  agentLine?: string | null;
  createdAt: number;
  observedAt?: number;
  updatedAt?: number;
}

export interface SporeRow {
  id: string;
  agentId: string;
  sessionId: string | null;
  observationType: string;
  status: string;
  revision: number;
  content: string;
  context: string | null;
  importance: number;
  filePath: string | null;
  tags: string | null;
  contentHash: string | null;
  properties: string | null;
  author: string | null;
  provenanceKind: string | null;
  provenanceRef: string | null;
  agentLine: string | null;
  /**
   * Who `author` is: a run, a member or an External Agent grant; null where the row names no author. Served on reads;
   * the row a write answers with omits it.
   */
  authorKind?: 'run' | 'member' | 'imported' | 'grant' | null;
  createdAt: number;
  observedAt?: number | null;
  updatedAt: number | null;
  /** When its text was erased, and the member who erased it; null on a spore that keeps its text. */
  erasedAt: number | null;
  erasedBy: string | null;
  /** 1 when its current revision holds a ready vector under an active embedding model, else 0. Served on reads. */
  embedded?: number;
  /** How many spores the curation or consolidation that wrote it wrote it from; 0 for a saved spore. Served on reads. */
  sources?: number;
  /** `curated` when a curation or consolidation wrote it, `saved` otherwise. Served on reads. */
  origin?: SporeOrigin;
  /** The spores recorded as replacing it, newest first; empty for a current spore. Served on list pages. */
  supersededBy?: string[];
}

export const SPORE_ORIGINS = ['saved', 'curated'] as const;
export type SporeOrigin = (typeof SPORE_ORIGINS)[number];

/**
 * A spore list's structured filters, its page size and the cursor the previous page answered. A time bound is widened to
 * whole UTC days: a start instant to the first instant of its day, `createdTo` to the end of the day before it, unless it
 * is a day's first instant. The page and its total read the same widened window.
 */
export interface ListSporesOptions extends SporeBrowseFilters {
  /** Spores written in the UTC day of this instant (ms) and after. */
  since?: number;
  limit?: number;
  cursor?: string;
}

/**
 * One page of a spore list. `hasMore` says whether another page follows and `cursor` continues after this page's last
 * row. `total` is how many spores the filters admit, read from the maintained counters, and is absent with `counting:
 * 'building'` while existing spores are still being counted. A list narrowed by agent or author, or by
 * `includeActive: false`, carries no total, whatever else it names. `window` is the widened time range the page and its
 * total read, when the list names one.
 */
interface SporeListPage<T> {
  rows: T[];
  cursor: string | null;
  hasMore: boolean;
  total?: number;
  counting?: 'building';
  window?: { from?: number; to?: number };
}

/** A spore of a read across Projects, with the Project it belongs to. */
export type SporeAcrossRow = SporeRow & { projectId: string };

/** How the spores a read across Projects admits divide by type and by Project. */
export type SporeFacets = SporeFacetCounts;

/** The list's time bound widened to whole UTC days, as epoch days and as the instants they start at. */
function windowOf(o: ListSporesOptions): { days: { fromDay?: number; toDay?: number }; window?: { from?: number; to?: number } } {
  const from = o.since === undefined ? o.createdFrom : o.createdFrom === undefined ? o.since : Math.max(o.since, o.createdFrom);
  const days = utcDays(from, o.createdTo);
  if (days.fromDay === undefined && days.toDay === undefined) return { days };
  return { days, window: {
    ...(days.fromDay === undefined ? {} : { from: days.fromDay * SPORE_DAY_MS }),
    ...(days.toDay === undefined ? {} : { to: days.toDay * SPORE_DAY_MS }),
  } };
}

/** The counter filters a list's filters are, or null for a list by agent, author or `includeActive: false`. */
function counted(o: ListSporesOptions): SporeCountFilters | null {
  if (o.agentId !== undefined || o.author !== undefined || o.includeActive === false) return null;
  return { status: o.status, observationType: o.observationType, sessionId: o.sessionId, ...windowOf(o).days };
}

const limitOf = (limit: number | undefined) => Math.min(Math.max(limit ?? DEFAULT_SPORE_LIMIT, 1), Math.min(MAX_SPORE_LIMIT, MAX_PAGE));
const filtersOf = (o: ListSporesOptions): SporeBrowseFilters => {
  const { window } = windowOf(o);
  return { agentId: o.agentId, author: o.author, observationType: o.observationType, status: o.status, sessionId: o.sessionId,
    createdFrom: window?.from, createdTo: window?.to, includeActive: o.includeActive };
};
const totalOf = (answer: { state: 'ready'; value: number } | { state: 'building' } | null): Pick<SporeListPage<unknown>, 'total' | 'counting'> =>
  answer === null ? {} : answer.state === 'ready' ? { total: answer.value } : { counting: 'building' };
const windowField = (o: ListSporesOptions) => { const { window } = windowOf(o); return window === undefined ? {} : { window }; };

/** A listed row with its successors read off the JSON array the page carries them as. */
/**
 * Listed rows, each naming what replaced it: one successor read per Project on the page, from the maintained edges, for
 * the rows no longer current; a current row names none.
 */
async function listed<T extends Record<string, unknown>>(db: RelationalStore, rows: readonly T[], projectOf: (row: T) => string): Promise<(T & { supersededBy: string[] })[]> {
  const retired = new Map<string, string[]>();
  for (const row of rows) if (row.status !== 'active') retired.set(projectOf(row), [...(retired.get(projectOf(row)) ?? []), String(row.id)]);
  const successors = new Map(await Promise.all([...retired].map(async ([projectId, ids]) =>
    [projectId, await listSupersedingSporeIdsOf(db, { projectId }, ids)] as const)));
  return rows.map(row => ({ ...row, supersededBy: successors.get(projectOf(row))?.get(String(row.id)) ?? [] }));
}

/** The window a list's time bounds widen to, in ms (from inclusive, to exclusive), as its page and total read it. */
export const sporeListWindow = (o: Pick<ListSporesOptions, 'since' | 'createdFrom' | 'createdTo'>): { from?: number; to?: number } => windowOf(o).window ?? {};

/**
 * One page of a Project's spores, newest first with the id breaking a tie, and the cursor after its last row: a cursor
 * continues from that row whatever is written after it, so no row repeats and none is skipped. Null for a cursor this
 * list did not issue.
 */
export async function listSporePage(db: RelationalStore, scope: ProjectKey, o: ListSporesOptions = {}): Promise<SporeListPage<SporeRow> | null> {
  const after: SporePageKey | null = o.cursor === undefined ? null : decodeCursor(o.cursor);
  if (o.cursor !== undefined && after === null) return null;
  const limit = limitOf(o.limit);
  const count = counted(o);
  const [rows, total] = await Promise.all([
    readSporePage(db, { scope, filters: filtersOf(o), after, limit }),
    count === null ? null : sporeTotal(db, scope, count),
  ]);
  const shown = (await listed(db, rows.slice(0, limit).map(({ projectId: _projectId, ...row }) => row), () => scope.projectId)) as unknown as SporeRow[];
  const hasMore = rows.length > limit;
  const last = shown.at(-1);
  return { rows: shown, cursor: hasMore && last !== undefined ? encodeCursor(last.createdAt, last.id) : null, hasMore, ...totalOf(total), ...windowField(o) };
}

/**
 * One page of a Project's spores narrowed by how they came to be, newest first with the id breaking a tie, with the total
 * the filter admits from the maintained origin counts; `building` while existing spores' origins are still being
 * derived. Null for a cursor this list did not issue.
 */
export async function listSporeOriginPage(db: RelationalStore, scope: ProjectKey, o: OriginFilter & { limit?: number; cursor?: string }):
  Promise<SporeListPage<SporeRow> | { building: true } | null> {
  const after: SporePageKey | null = o.cursor === undefined ? null : decodeCursor(o.cursor);
  if (o.cursor !== undefined && after === null) return null;
  const limit = limitOf(o.limit);
  const page = await readOriginPage(db, { projectId: scope.projectId, filter: o, after, limit });
  if (page.state === 'building') return { building: true };
  const shown = (await listed(db, page.rows.slice(0, limit).map(({ projectId: _projectId, ...row }) => row), () => scope.projectId)) as unknown as SporeRow[];
  const hasMore = page.rows.length > limit;
  const last = shown.at(-1);
  return { rows: shown, cursor: hasMore && last !== undefined ? encodeCursor(last.createdAt, last.id) : null, hasMore, total: page.total };
}

/**
 * One page of the spores of every Project in the set, newest first, then by id and Project, with the cursor after its
 * last row. The first page also carries `facets` where a counter answers the filters: each type's count over the named
 * Projects whatever type is chosen, and each `readable` Project's count whatever Projects are named. The first page of one
 * Project also carries `promptMemory`: how many of its current spores hold a vector, counted up to the minimum prompt-time
 * memory needs before it attaches any, and that minimum. Null for a cursor this list did not issue.
 */
export async function listSporePageAcross(db: RelationalStore, admitted: AdmittedProjects, readable: AdmittedProjects, o: ListSporesOptions = {}):
  Promise<(SporeListPage<SporeAcrossRow> & { facets?: SporeFacets; promptMemory?: PromptMemoryReadiness }) | null> {
  const after = o.cursor === undefined ? null : decodeProjectCursor(o.cursor);
  if (o.cursor !== undefined && after === null) return null;
  const limit = limitOf(o.limit);
  const count = counted(o);
  const asked = admitted.kind === 'named' ? admitted.projectIds : admitted.kind === 'mine' && admitted.restriction ? [admitted.restriction] : [];
  const only = after === null && asked.length === 1 ? asked[0]! : null;
  const [rows, first, later, embedded] = await Promise.all([
    readSporePage(db, { scope: admitted, filters: filtersOf(o), after, limit }),
    count === null || after !== null ? null : sporeTotalAndFacets(db, admitted, readable, count),
    count === null || after === null ? null : sporeTotal(db, admitted, count),
    only === null ? null : countEmbeddedCurrentSpores(db, only, SPORE_MIN_CALIBRATION),
  ]);
  const promptMemory = embedded === null ? null : { spores: embedded, minimum: SPORE_MIN_CALIBRATION };
  const shown = (await listed(db, rows.slice(0, limit), row => String(row.projectId))) as unknown as SporeAcrossRow[];
  const hasMore = rows.length > limit;
  const last = shown.at(-1);
  const totals = first === null ? totalOf(later) : first.state === 'building' ? { counting: 'building' as const }
    : { total: first.value.total, facets: first.value.facets };
  return {
    rows: shown, hasMore,
    cursor: hasMore && last !== undefined ? encodeProjectCursor({ createdAt: last.createdAt, projectId: last.projectId, id: last.id }) : null,
    ...totals, ...windowField(o), ...(promptMemory === null ? {} : { promptMemory }),
  };
}

/** A Project's current spores that hold a vector, counted no further than `minimum`, the count prompt-time memory needs before it attaches any. */
export interface PromptMemoryReadiness { spores: number; minimum: number }
