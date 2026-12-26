import { planStatus } from '@goondocks/myco-shared/member-protocol';
import { heldToolCalls, readTurnMycoActivity } from '../db/documents/turn-statistics.js';
import type { TurnMycoActivity } from './turn-myco-activity.js';
import { turnPageRows } from '../db/documents/turn-pages.js';
/**
 * A turn as the session page reads it, from the turn's own pages of the live document: the prompt, its steering
 * prompts, replies, plan appearances and tool records. What hooks recorded beside the turn (attachments, context
 * answers and the context Myco served) is read from the catalog by the prompt ids the pages name. A turn read opens at
 * most `TURN_PAGES` pages; the rest are reached through the collection cursors.
 */
import type { ContentStore, RelationalStore } from '../core/adapters.js';
import { DocumentFailure } from '../core/document-errors.js';
import { oneLine, type PromptInjection } from '../core/injection.js';
import { MAX_SPORE_LIMIT } from '../core/spores.js';
import { listSporesByIds } from '../db/spores/records.js';
import { sourceTimestampsRecorded } from '@goondocks/myco-shared/capture-rules';
import { CAPTURE_RULE_BUNDLES } from '@goondocks/myco-shared/capture-rules-data';
import { encodeCursor, type Page, type ProjectKey } from '../read/scope.js';
import {
  plans_getPlan as getPlan,
  plans_progressOf as progressOf,
  type plans_ProjectPlanRow as ProjectPlanRow,
} from '../read/catalog/plans.js';
import { receiptPlans } from '../db/context/served-plans.js';
import { promptLocator } from '../db/documents/prompt-locator.js';
import { locatorRepairPending, TurnLocatorBuilding } from '../db/documents/locators.js';
import { TOOL_EVIDENCE_VERSION, type DocRecord } from './document.js';
import { SESSION_OWNER } from '../db/document-tables.js';
import { editedFiles, toolFiles, parseToolState, toolContribution, type ToolRollup, type ToolState } from './tool-rollup.js';
import { hookCollectionRows, hookRecordPages, HOOK_ROWS } from '../db/documents/turn-hooks.js';
import { promptCatalogRow, sessionAgent } from '../db/documents/turn-catalog.js';
import {
  pageCursor, promptRow, readPageCursor, responseRow, SessionDocument, toolCallRow, TURN_PAGES,
  skippedRecords, type SkippedRecords, type LocatedPage, type PageLocator, type PromptWireRow, type ResponseWireRow, type ToolCallWireRow,
} from './session-pages.js';

/** Failed calls and named files a turn's tool summary lists before it only counts. */
const SUMMARY_FAILURES = 20;
const SUMMARY_FILES = 50;

export const TURN_COLLECTIONS = ['responses', 'attachments', 'plans', 'children', 'answers'] as const;
export type TurnCollection = (typeof TURN_COLLECTIONS)[number];

interface Located { record: DocRecord; at: PageLocator }

interface ToolUsage { toolName: string; count: number }
/**
 * A prompt's tool calls in brief: counts by tool, every failure up to a bound, the files changed and the Myco calls.
 * `complete` is false when its lists cover only the opened pages; catalog rollups supply the full turn's counts.
 */
interface ToolSummary {
  evidenceReady: boolean;
  complete: boolean;
  total: number;
  nested: number;
  scripts: number;
  failed: number;
  byTool: ToolUsage[];
  failures: ToolCallWireRow[];
  files: string[];
  filesNamed: number;
  myco: { tool: string; op: string | null; count: number; failed: number }[];
  mycoActivity?: TurnMycoActivity;
}
interface PlanAppearanceRow {
  planKey: string; promptId: string | null; title: string | null; status: string; content: string | null; blobKey: string | null;
  originPath: string | null; progress: string | null; updatedBy: string | null; createdAt: number; updatedAt: number; orderedAt: number;
  locator: PageLocator;
}
interface AttachmentRow {
  attachmentId: string; promptId: string | null; blobKey: string; mediaType: string; byteSize: number; description: string | null;
  createdAt: number; orderedAt: number;
}
interface PromptAnswer {
  id: string; createdAt: number; outcome: string; contextChars: number; parts: unknown[]; skipped: string[]; failures: unknown[];
  selection: Record<string, number>;
}
export interface DocumentTurnDetail extends SkippedRecords {
  cardPartial?: boolean;
  cardCoverage?: { sourceHash: string | null; current: boolean; writtenAt: number | null };
  card: string | null;
  prompt: PromptWireRow;
  responses: ResponseWireRow[];
  attachments: AttachmentRow[];
  plans: PlanAppearanceRow[];
  injection: (PromptInjection & { planIds: string[]; plans: { planKey: string; title: string | null }[] }) | null;
  metrics: { tools: ToolUsage[]; durationMs: number | null; tokens: null };
  tools: ToolSummary;
  toolCounts: { total: number; shown: number };
  answers: PromptAnswer[];
  children: DocumentTurnChild[];
  cursors: Record<TurnCollection, string | null>;
}
interface DocumentTurnChild {
  prompt: PromptWireRow; responses: ResponseWireRow[]; toolCallCount: number; responsesCursor: string | null;
  body: DocumentTurnDetail; childCount: number;
}

const located = (pages: readonly LocatedPage[], generation: number): Located[] =>
  pages.flatMap((page) => page.records.map((record) => ({ record, at: { generation, owner: page.owner, page: page.page, revision: page.revision } })));

/** Summarizes the tool records of one prompt; `complete` says whether they are all of its calls. */
function toolSummary(tools: readonly Located[], complete: boolean, harness: string | null = null, calls: ToolState['calls'] = {}, prompt?: DocRecord): ToolSummary {
  const byTool = new Map<string, number>();
  const myco = new Map<string, { tool: string; op: string | null; count: number; failed: number }>();
  const files = new Set<string>();
  const named = new Set<string>();
  const failures: ToolCallWireRow[] = [];
  let failed = 0;
  let nested = 0;
  let scripts = 0;
  let total = 0;
  for (const { record, at } of tools) {
    const contribution = toolContribution(record);
    total += contribution.calls;
    nested += contribution.nested;
    scripts += contribution.scripts;
    failed += contribution.failed;
    if (!contribution.details) continue;
    const facts = Object.hasOwn(calls, record.id) ? calls[record.id] : undefined;
    for (const path of facts?.named ?? toolFiles(record, harness)) named.add(path);
    const row = toolCallRow(facts === undefined ? record : { ...record, tool_name: facts.name, myco_tool: facts.tool, myco_op: facts.op }, at);
    if (contribution.calls > 0) byTool.set(row.toolName, (byTool.get(row.toolName) ?? 0) + contribution.calls);
    if (contribution.failed > 0 && failures.length < SUMMARY_FAILURES) failures.push(row);
    if (row.mycoTool !== null) {
      const key = `${row.mycoTool}\u0000${row.mycoOp ?? ''}`;
      const held = myco.get(key) ?? { tool: row.mycoTool, op: row.mycoOp, count: 0, failed: 0 };
      held.count += 1;
      held.failed += contribution.failed;
      myco.set(key, held);
    }
    for (const path of facts?.files ?? editedFiles(record, harness)) {
      if (typeof path === 'string' && files.size < SUMMARY_FILES) files.add(path);
    }
  }
  return {
    evidenceReady: prompt?.tool_evidence_version === TOOL_EVIDENCE_VERSION && tools.every(({ record }) => record.tool_evidence_version === TOOL_EVIDENCE_VERSION), complete, total, nested, scripts, failed, failures, files: [...files], filesNamed: named.size, myco: [...myco.values()],
    byTool: [...byTool].map(([toolName, count]) => ({ toolName, count })).sort((a, b) => b.count - a.count || (a.toolName < b.toolName ? -1 : 1)),
  };
}

/** The first page of attachments and context answers recorded for each of these prompts, and the context last served for each. */
async function hookRecords(db: RelationalStore, scope: ProjectKey, sessionId: string, promptIds: readonly string[]) {
  const { attachments, answers, receipts } = await hookRecordPages(db, scope.projectId, sessionId, promptIds);
  const grouped = <T>(rows: readonly Record<string, unknown>[], map: (row: Record<string, unknown>) => T) => {
    const out = new Map<string, { rows: T[]; cursor: string | null; last: Record<string, unknown> | null }>(promptIds.map((id) => [id, { rows: [], cursor: null, last: null }]));
    for (const row of rows) {
      const held = out.get(String(row.prompt_id))!;
      if (held.rows.length < HOOK_ROWS) { held.rows.push(map(row)); held.last = row; }
      else if (held.cursor === null) held.cursor = encodeCursor(Number(held.last!.created_at), String(held.last!.attachment_id ?? held.last!.id));
    }
    return out;
  };
  const served = new Map<string, { receiptId: string; sporeIds: string[]; planIds: string[]; createdAt: number }>();
  for (const row of receipts) {
    const ids = (raw: unknown): string[] => {
      try { const parsed: unknown = JSON.parse(String(raw)); return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []; } catch { return []; }
    };
    served.set(String(row.prompt_id), { receiptId: String(row.id), sporeIds: ids(row.spore_ids), planIds: ids(row.plan_ids), createdAt: Number(row.created_at) });
  }
  const plansByReceipt = await receiptPlans(db, scope, [...served.values()].map((r) => ({ receiptId: r.receiptId, planIds: r.planIds })));
  const sporeIds = [...new Set([...served.values()].flatMap((r) => r.sporeIds))];
  const spores = [];
  for (let offset = 0; offset < sporeIds.length; offset += MAX_SPORE_LIMIT) spores.push(...await listSporesByIds(db, scope, sporeIds.slice(offset, offset + MAX_SPORE_LIMIT)));
  const sporeById = new Map(spores.map((spore) => [spore.id, spore]));
  const injection = (promptId: string): DocumentTurnDetail['injection'] => {
    const receipt = served.get(promptId);
    if (receipt === undefined) return null;
    const planById = new Map((plansByReceipt.get(receipt.receiptId) ?? []).map((plan) => [plan.planKey, { planKey: plan.planKey, title: plan.title }]));
    return {
      sporeIds: receipt.sporeIds, planIds: receipt.planIds, createdAt: receipt.createdAt,
      plans: receipt.planIds.flatMap((id) => { const plan = planById.get(id); return plan === undefined ? [] : [plan]; }),
      spores: receipt.sporeIds.flatMap((id) => {
        const spore = sporeById.get(id);
        return spore === undefined ? [] : [{ id, observationType: spore.observationType, preview: spore.erasedAt === null ? oneLine(spore.agentLine ?? spore.content) : 'An erased spore' }];
      }),
    };
  };
  return {
    attachments: grouped(attachments, (r): AttachmentRow => ({
      attachmentId: String(r.attachment_id), promptId: (r.prompt_id as string | null) ?? null, blobKey: String(r.blob_key),
      mediaType: String(r.media_type), byteSize: Number(r.byte_size), description: (r.description as string | null) ?? null,
      createdAt: Number(r.created_at), orderedAt: Number(r.created_at),
    })),
    answers: grouped(answers, (r): PromptAnswer => ({
      id: String(r.id), createdAt: Number(r.created_at), outcome: String(r.outcome), contextChars: Number(r.context_chars),
      parts: JSON.parse(String(r.parts)) as unknown[], skipped: JSON.parse(String(r.skipped)) as string[],
      failures: JSON.parse(String(r.failures)) as unknown[], selection: JSON.parse(String(r.selection)) as Record<string, number>,
    })),
    injection,
  };
}

/** The editorial fields of the canonical plans these appearances belong to. */
async function canonicalPlans(db: RelationalStore, scope: ProjectKey, keys: readonly string[]) {
  const out = new Map<string, ProjectPlanRow>();
  for (const key of keys) {
    const plan = await getPlan(db, scope, key);
    if (plan !== null && 'updatedAt' in plan) out.set(key, plan);
  }
  return out;
}

/** The plans a prompt's appearances name, as their canonical rows stand; a plan with no canonical row shows its latest appearance. */
function planRows(appearances: readonly Located[], canonical: Awaited<ReturnType<typeof canonicalPlans>>): PlanAppearanceRow[] {
  const latest = new Map<string, Located>();
  for (const held of appearances) {
    const key = String(held.record.plan_key ?? held.record.id);
    const prior = latest.get(key);
    if (prior === undefined || prior.record.created_at <= held.record.created_at) latest.set(key, held);
  }
  return [...latest].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([planKey, { record, at }]) => {
    const plan = canonical.get(planKey);
    if (plan !== undefined) return { ...plan, promptId: record.prompt_id, orderedAt: record.created_at, locator: at };
    const content = typeof record.content === 'string' ? record.content : null;
    return {
      planKey, promptId: record.prompt_id, title: typeof record.title === 'string' ? record.title : null,
      status: String(record.status ?? planStatus.key.active), content, blobKey: record.bodies?.content?.digest ?? null,
      originPath: typeof record.origin_path === 'string' ? record.origin_path : null, progress: progressOf(content),
      updatedBy: null, createdAt: record.created_at, updatedAt: record.created_at, orderedAt: record.created_at, locator: at,
    };
  });
}

/**
 * How long a turn ran: from its prompt to the latest of its records, where its harness records source times. Null when
 * the harness does not, or when no record follows the prompt.
 */
function elapsedMs(timed: boolean, prompt: DocRecord, records: readonly Located[]): number | null {
  if (!timed) return null;
  const last = records.reduce<number | null>((at, { record }) => (record.k === 'prompt' && record.id === prompt.id ? at : Math.max(at ?? record.created_at, record.created_at)), null);
  return last === null ? null : Math.max(0, last - prompt.created_at);
}

/** A run of a turn's pages as one read opened them: its records, and the page after them when the turn has more. */
interface TurnWindow { generation: number; records: Located[]; next: number | null }

/**
 * Builds the body of any prompt the window holds, its steering prompts nested within it, from the window's records and
 * the hook records of every prompt in it. Collections the window does not finish continue from the page after it.
 */
async function windowBodies(env: ContentStore, scope: ProjectKey, sessionId: string, window: TurnWindow) {
  const prompts = window.records.filter(({ record }) => record.k === 'prompt');
  const [hooks, agent, canonical] = await Promise.all([
    hookRecords(env.db, scope, sessionId, prompts.map(({ record }) => record.id)),
    sessionAgent(env.db, scope.projectId, sessionId),
    canonicalPlans(env.db, scope, [...new Set(window.records.filter(({ record }) => record.k === 'plan').map(({ record }) => String(record.plan_key ?? record.id)))]),
  ]);
  const timed = sourceTimestampsRecorded(CAPTURE_RULE_BUNDLES, agent?.agent ?? null);
  const more = window.next === null ? null : pageCursor(window.generation, window.next);
  const of = (kind: DocRecord['k'], prompt: string) => window.records.filter(({ record }) => record.k === kind && record.prompt_id === prompt);
  const body = (held: Located, depth: number): DocumentTurnDetail => {
    const id = held.record.id;
    const tools = of('tool', id);
    const replies = of('reply', id);
    const summary = toolSummary(tools, window.next === null, agent?.agent ?? null, {}, held.record);
    const children = depth > 8 ? [] : prompts.filter(({ record }) => record.parent_prompt_id === id).map((child) => turnChild(body(child, depth + 1)));
    const attachments = hooks.attachments.get(id) ?? { rows: [], cursor: null };
    const answers = hooks.answers.get(id) ?? { rows: [], cursor: null };
    return {
      card: null,
      prompt: promptRow(held.record, held.at), responses: replies.map(({ record, at }) => responseRow(record, at)),
      attachments: attachments.rows, plans: planRows(of('plan', id), canonical), injection: hooks.injection(id),
      metrics: { tools: summary.byTool, durationMs: elapsedMs(timed, held.record, [...tools, ...replies, ...of('plan', id)]), tokens: null },
      tools: summary, toolCounts: { total: summary.total, shown: summary.total }, answers: answers.rows, children,
      cursors: { responses: more, plans: more, children: more, attachments: attachments.cursor, answers: answers.cursor },
    };
  };
  return { prompts, body, timed };
}

const turnChild = (body: DocumentTurnDetail): DocumentTurnChild => ({
  prompt: body.prompt, responses: body.responses, toolCallCount: body.tools.total, responsesCursor: body.cursors.responses, body,
  childCount: body.children.length,
});

/**
 * One prompt's body, or null when no prompt of that id sits in the session's live document. The read opens at most
 * `TURN_PAGES` of its turn's pages: those from the page the catalog records for the prompt's record, or from the turn's
 * first page when it records none or found no page holding it, and the turn's last page for its closing replies and
 * plans. The pages between are reached through the collection cursors.
 */
export async function documentTurnDetail(env: ContentStore, scope: ProjectKey, sessionId: string, promptId: string): Promise<DocumentTurnDetail | null> {
  const first = await promptLocator(env.db, scope.projectId, sessionId, promptId);
  if (first === null) return null;
  const doc = await SessionDocument.open(env, scope.projectId, sessionId);
  if (doc === null) return null;
  const place = first.generation === doc.generation ? first : await promptLocator(env.db, scope.projectId, sessionId, promptId);
  if (place === null || place.generation !== doc.generation) return null;
  const from = place.page !== null && place.page >= 0 ? place.page : 0;
  const owner = place.owner;
  const head = await doc.ownerPages(owner, from, TURN_PAGES - 1);
  const last = head.more ? await doc.lastPage(owner) : null;
  const tailPages = last === null ? [] : (await doc.ownerPages(owner, last, 1)).pages;
  const tail = located(tailPages, doc.generation);
  const after = from + head.pages.length;
  const whole = !head.more || last === after;
  const records = [...located(head.pages, doc.generation), ...(whole ? tail : tail.filter(({ record }) => record.k === 'reply' || record.k === 'plan'))];
  const top = records.find(({ record }) => record.k === 'prompt' && record.id === promptId);
  if (top === undefined) {
    if ((place.page === null || place.page < 0) && await locatorRepairPending(env.db, scope.projectId, sessionId)) throw new TurnLocatorBuilding();
    return null;
  }
  const window = await windowBodies(env, scope, sessionId, { generation: doc.generation, records, next: whole ? null : after });
  const body = window.body(top, 0);
  if (place.turn === promptId) {
    // The turn's last record is on its last page, which the read opened whole.
    body.metrics.durationMs = elapsedMs(window.timed, top.record, [...located(head.pages, doc.generation), ...tail]);
    const [turn] = await turnPageRows(env.db, { project: scope.projectId, session: sessionId, origins: 'all', originView: 'launch', turn: promptId, order: 'ASC', boundary: null, limit: 1 });
    if (turn !== undefined) body.prompt.origin = turn.origin ?? body.prompt.origin;
    const catalog = await promptCatalogRow(env.db, scope.projectId, sessionId, promptId);
    const key = [scope.projectId, sessionId, doc.generation] as const;
    const [calls, mycoActivity] = await Promise.all([
      heldToolCalls(env.db, key, records.filter(({ record }) => record.k === 'tool' && record.bodies?.input !== undefined).map(({ record }) => ({ owner: promptId, id: record.id }))),
      readTurnMycoActivity(env.db, key, promptId),
    ]);
    const shown = toolSummary(records.filter(({ record }) => record.k === 'tool'), whole, catalog?.agent ?? null, calls, top.record);
    const state = catalog?.tool_state == null ? null : parseToolState(catalog.tool_state);
    const rollup = catalog?.tool_rollup == null ? null : JSON.parse(catalog.tool_rollup) as ToolRollup;
    body.toolCounts = { total: catalog?.tools ?? shown.total, shown: shown.total };
    if (catalog !== null) body.cardCoverage = { sourceHash: catalog.card_input_hash, current: catalog.card_state === 'carded' && catalog.card_input_hash !== null && catalog.card_input_hash === catalog.live_input_hash, writtenAt: catalog.carded_at };
    if (catalog?.partial_reason != null) body.cardPartial = true;
    body.card = catalog?.fields ?? catalog?.card ?? null;
    const summary = { ...shown, mycoActivity, failed: catalog?.failed_tools ?? shown.failed };
    body.tools = rollup === null ? summary : { ...summary, evidenceReady: state?.evidenceReady ?? shown.evidenceReady,
      nested: state?.nested ?? shown.nested, scripts: state?.scripts ?? shown.scripts, total: catalog!.tools,
      filesNamed: catalog!.files_named, byTool: rollup.tools.map(row => ({ toolName: row.name, count: row.count })) };
  }
  return { ...body, ...skippedRecords([...head.pages, ...tailPages]) };
}

/** One prompt's tool calls in source order, a turn's pages at a time; the cursor names the next page. */
export async function documentPromptTools(env: ContentStore, scope: ProjectKey, sessionId: string, promptId: string,
  cursor: string | undefined): Promise<(Page<ToolCallWireRow> & SkippedRecords) | 'stale' | null> {
  const turn = (await promptLocator(env.db, scope.projectId, sessionId, promptId))?.turn;
  if (turn === undefined) return null;
  const doc = await SessionDocument.open(env, scope.projectId, sessionId);
  if (doc === null) return null;
  const at = readPageCursor(cursor, doc.generation);
  if (at === null || at === 'stale') return at;
  const from = Math.max(0, at.at);
  const read = await doc.ownerPages(turn ?? SESSION_OWNER, from, TURN_PAGES);
  const rows = located(read.pages, doc.generation).filter(({ record }) => record.k === 'tool' && record.prompt_id === promptId)
    .map(({ record, at: where }) => toolCallRow(record, where));
  return { ...skippedRecords(read.pages), rows, cursor: read.more ? pageCursor(doc.generation, from + read.pages.length) : null };
}

/** A turn collection's continuation: later pages of the turn for its records, or the next hook rows. */
export async function documentTurnCollection(env: ContentStore, scope: ProjectKey, sessionId: string, promptId: string,
  collection: TurnCollection, cursor: string | undefined): Promise<(Page<unknown> & SkippedRecords) | 'stale' | null> {
  if (collection === 'attachments' || collection === 'answers') return hookCollection(env.db, scope, sessionId, promptId, collection, cursor);
  const turn = (await promptLocator(env.db, scope.projectId, sessionId, promptId))?.turn;
  if (turn === undefined) return null;
  const doc = await SessionDocument.open(env, scope.projectId, sessionId);
  if (doc === null) return null;
  const at = readPageCursor(cursor, doc.generation);
  if (at === null || at === 'stale') return at;
  const from = Math.max(0, at.at);
  const read = await doc.ownerPages(turn ?? SESSION_OWNER, from, TURN_PAGES);
  const records = located(read.pages, doc.generation);
  const page = { ...skippedRecords(read.pages), cursor: read.more ? pageCursor(doc.generation, from + read.pages.length) : null };
  if (collection === 'responses') {
    return { rows: records.filter(({ record }) => record.k === 'reply' && record.prompt_id === promptId).map(({ record, at: where }) => responseRow(record, where)), ...page };
  }
  if (collection === 'plans') {
    const appearances = records.filter(({ record }) => record.k === 'plan' && record.prompt_id === promptId);
    const canonical = await canonicalPlans(env.db, scope, [...new Set(appearances.map(({ record }) => String(record.plan_key ?? record.id)))]);
    return { rows: planRows(appearances, canonical), ...page };
  }
  const window = await windowBodies(env, scope, sessionId, { generation: doc.generation, records, next: read.more ? from + read.pages.length : null });
  return { rows: window.prompts.filter(({ record }) => record.parent_prompt_id === promptId).map((child) => turnChild(window.body(child, 1))), ...page };
}

async function hookCollection(db: RelationalStore, scope: ProjectKey, sessionId: string, promptId: string, collection: 'attachments' | 'answers',
  cursor: string | undefined): Promise<Page<unknown> | null> {
  const after = cursor === undefined ? null : /^(-?[0-9]+):(.+)$/.exec(cursor);
  if (cursor !== undefined && after === null) return null;
  const results = await hookCollectionRows(db, { project: scope.projectId, session: sessionId, prompt: promptId, collection,
    after: after === null ? null : { createdAt: Number(after[1]), id: after[2]! }, limit: HOOK_ROWS + 1 }) as Record<string, unknown>[];
  const shown = results.slice(0, HOOK_ROWS);
  const last = shown.at(-1);
  const next = results.length > HOOK_ROWS && last !== undefined ? encodeCursor(Number(last.created_at), String(last.attachment_id ?? last.id)) : null;
  const rows = collection === 'attachments'
    ? shown.map((r) => ({ attachmentId: String(r.attachment_id), promptId: (r.prompt_id as string | null) ?? null, blobKey: String(r.blob_key),
      mediaType: String(r.media_type), byteSize: Number(r.byte_size), description: (r.description as string | null) ?? null,
      createdAt: Number(r.created_at), orderedAt: Number(r.created_at) }))
    : shown.map((r) => ({ id: String(r.id), createdAt: Number(r.created_at), outcome: String(r.outcome), contextChars: Number(r.context_chars),
      parts: JSON.parse(String(r.parts)) as unknown[], skipped: JSON.parse(String(r.skipped)) as string[],
      failures: JSON.parse(String(r.failures)) as unknown[], selection: JSON.parse(String(r.selection)) as Record<string, number> }));
  return { rows, cursor: next };
}

/**
 * How many of the calls no turn holds failed, counted from the session's own pages by the rule a turn's calls are
 * counted by; 0 where those pages cannot be read, so the turns' own count still answers.
 */
export async function documentUnplacedFailures(env: ContentStore, scope: ProjectKey, sessionId: string): Promise<number> {
  try {
    const doc = await SessionDocument.open(env, scope.projectId, sessionId);
    let failed = 0;
    for (let from = 0, more = doc !== null; more; from += TURN_PAGES) {
      const read = await doc!.ownerPages(SESSION_OWNER, from, TURN_PAGES);
      for (const { record } of located(read.pages, doc!.generation)) failed += toolContribution(record).failed;
      more = read.more;
    }
    return failed;
  } catch (error) {
    if (error instanceof DocumentFailure) return 0;
    throw error;
  }
}

interface UnplacedDocumentRecord { key: string; kind: string; id: string; promptHint: string | null; label: string; createdAt: number; failed: boolean }

/** The records no turn holds, from the session's own pages in page order, a few pages a request; the cursor names the next page. */
export async function documentUnplacedRecords(env: ContentStore, scope: ProjectKey, sessionId: string,
  cursor: string | undefined): Promise<(Page<UnplacedDocumentRecord> & SkippedRecords) | 'stale' | null> {
  const doc = await SessionDocument.open(env, scope.projectId, sessionId);
  if (doc === null) return { rows: [], cursor: null };
  const at = readPageCursor(cursor, doc.generation);
  if (at === null || at === 'stale') return at;
  const from = Math.max(0, at.at);
  const read = await doc.ownerPages(SESSION_OWNER, from, TURN_PAGES);
  const rows = located(read.pages, doc.generation).map(({ record }): UnplacedDocumentRecord => {
    const hint = record.k === 'prompt' ? (typeof record.parent_prompt_id === 'string' ? record.parent_prompt_id : null) : record.prompt_id;
    const label = record.k === 'tool' ? String(record.tool_name ?? 'Tool call') : record.k === 'reply' ? 'Reply'
      : record.k === 'plan' ? (typeof record.title === 'string' ? record.title : 'Plan') : 'Prompt';
    return { key: `${record.k}:${record.id}`, kind: record.k, id: record.id, promptHint: hint, label, createdAt: record.created_at, failed: toolContribution(record).failed > 0 };
  });
  return { ...skippedRecords(read.pages), rows, cursor: read.more ? pageCursor(doc.generation, from + read.pages.length) : null };
}
