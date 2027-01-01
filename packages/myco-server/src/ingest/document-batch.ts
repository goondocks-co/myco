import type { PluginManifest } from '@goondocks/myco-shared/activity/contract';
import { planStatus } from '@goondocks/myco-shared/member-protocol';
import { ToolPromptLinks } from '@goondocks/myco-shared/record-identity';
import { isInstructionOrigin } from '../read/extraction-origins.js';
import { toolPromptLinkStatements } from '../db/capture/tool-delivery-links.js';
import { priorTurnFingerprints } from '../db/documents/turn-fingerprints.js';
import { contentContribution, contentFingerprint, sourceBytes } from '../content/turn-source.js';
import { commitSessionWrite, sessionGuard } from '../db/capture/event-write.js';
import type { DocumentRow } from '../db/documents/open.js';
import { publishedDocument } from '../db/documents/publication.js';
import { PublicationDirectory } from '../db/documents/directory.js';
import { jsonPages, STATEMENT_JSON_BYTES } from '../db/json-pages.js';
import { isThrough } from '../read/turn-lead.js';
import type { DocumentTurnEdges } from '../db/documents/turn-edges.js';
import { compareTurnOrder, type TurnOrderKey } from '../db/documents/turn-origin.js';
/**
 * One write to a session document: records placed by owner in memory, the turns they changed settled from their
 * pages, every new chunk version registered, and the catalog statements that describe them. The publisher and the
 * conversion each add their own guard and frontier statements and commit the whole as one batch.
 */
import type { RelationalStore, ServerEnv } from '../core/adapters.js';
import { commit, type Bound } from '../db/index.js';
import { prepareDerivedStream, type ContentPublicationGuard, type DerivedContentSource } from '../core/registered-content.js';
import { CONTENT_WAKE_JOB_RESERVE, remainingInvocationBudget } from '../core/content-budget.js';
import { DocumentFailure } from '../core/document-errors.js';
import { releaseBlobs } from '../core/object-release.js';
import { trimTurn } from '../core/turn-card-rules.js';
import { TURN_QUIET_MS } from '../db/schema-v110.js';
import { turnInput } from '../content/turn-material.js';
import { leadFactsChange } from '../content/lead-facts.js';
import { sha256Hex, sha256HexOf, utf8 } from '../hash.js';
import { DOCUMENT_PREVIEW_CHARS } from '../db/document-tables.js';
import { BODY_ENCODING, encodePageChunk, PAGE_ENCODING, type DocRecord, type Page } from '../content/document.js';
import { SESSION_OWNER } from '../db/document-tables.js';
import { readPageChunk, type ChunkRow } from '../content/document-reader.js';
import { DocumentWriter, type DocumentLayout, type SealedRecord, type WriterMark } from '../content/document-writer.js';
import { ensureSessionLifecycle, presentedDatesAfterPublication, settlePublishedTurn } from '../db/documents/lifecycle.js';
import { actionAdded, callActivity, recordMycoFields, toolContribution } from '../content/activity.js';
import { adjustToolState, editedFiles, emptyToolState, parseToolState, scalarToolState, sessionStatistics, toolFiles, type ToolState } from '../content/tool-rollup.js';
import { evidenceOfCalls, type EvidenceSaid } from '../db/lineage/evidence.js';
import { sessionEditPaths } from '../db/documents/edit-paths.js';
import { adoptVersionWrites, dropSealedRecordsWrite, holdVersionsWrite, releaseHolderWrites, savePagesWrite, saveSealedRecordsWrite, sealPagesWrite, versionsHeldGuard } from '../db/documents/chunk-versions.js';
import { cardWrites, heldTurnKeys, insertPromptsWrite, listBroughtTurnsWrite, placePromptsWrite, priorToolStates, sealedRecordPages, sessionAgentRow, settleTurnsWrite, turnRevisionsHeld } from '../db/documents/prompt-catalog.js';
import { growPathsWrite, saveMycoCallsWrite, shrinkPathWrites, transcriptPlanWrites } from '../db/documents/session-rows.js';
import { catalogAfterPublication, type CatalogDelta } from '../db/documents/catalog-row.js';
import type { Holder } from '../db/documents/retired-holders.js';
import { heldToolCalls, turnMycoActivityStatements, turnStatisticsStatements, type MycoActivityEntry, type StatisticsChange } from '../db/documents/turn-statistics.js';

export { SESSION_PATHS_LIMIT } from '../db/document-tables.js';
/** Statements and blob calls a pass keeps for its registration and commit, above the wake's reserve for later jobs. */
export const PASS_CLOSING_STATEMENTS = 64;
export const PASS_CLOSING_BLOB_CALLS = 12;

/** Sealed record rows one statement carries, and one commit: a bound JSON parameter stays well under a store's value limit. */
const SEALED_ROWS_PER_STATEMENT = 5_000;
const SEALED_ROWS_PER_COMMIT = 40_000;

/** Statements one chunk version's registration may spend, and its blob calls: a store or durability check, then its verifying read. */
export const VERSION_STATEMENTS = 12;
const VERSION_BLOB_CALLS = 2;

/** Whether the invocation can no longer pay for `statements` more without spending the wake's reserve. */
export function reserveReached(db: RelationalStore, statements: number, blobCalls: number): boolean {
  const remaining = remainingInvocationBudget(db);
  return remaining !== null && (remaining.statements < CONTENT_WAKE_JOB_RESERVE + statements || remaining.blobCalls < blobCalls);
}

/**
 * Whether the invocation can still commit `versions` chunk versions after spending `statements` and `blobCalls` more.
 * Closing metadata and the current chunk versions each reserve their registration calls.
 */
export function commitAdmitted(db: RelationalStore, versions: number, statements = 0, blobCalls = 0): boolean {
  return !reserveReached(db, PASS_CLOSING_STATEMENTS + versions * VERSION_STATEMENTS + statements, PASS_CLOSING_BLOB_CALLS + versions * VERSION_BLOB_CALLS + blobCalls);
}

/** A placement the batch refused: its commit could no longer be paid, and the batch holds what it held before it. */
export class DocumentPassFull extends DocumentFailure {
  constructor() { super('document_pass_full'); }
}

/**
 * Deletes the holders that still stand, each with the proofs registered under its own source unless a live chunk names
 * that source, then decides their objects.
 */
export async function releaseHolders(db: RelationalStore, rows: readonly Holder[], now: number): Promise<void> {
  await commit(db, ...releaseHolderWrites(rows, now));
  await releaseBlobs(db, rows.map((row) => ({ projectId: row.p, key: row.k })), now);
}

/** The catalog row a batch starts from. */
export interface BatchDocument extends DocumentTurnEdges, Partial<Pick<DocumentRow, 'dates_unchanged' | 'end_unchanged'>> {
  generation: number;
  next_chunk: number;
  prompts: number;
  first_prompt: string | null;
  open_turn_key: string | null;
  token_id: string;
}

/** The statements a caller runs before and after the shared catalog statements of a commit. */
interface Commit { before: Bound[]; after: Bound[] }

/** One chunk version a batch writes, with its source and the directory row it supersedes. */
export interface ChunkVersion { metadata?: number; chunkNo: number; key: string; bytes: number; kind: 'page' | 'body'; encoding: string; sourceId: string; previous?: ChunkRow }

const preview = (text: unknown): string | null =>
  typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, DOCUMENT_PREVIEW_CHARS) : null;

/** The canonical plan a plan appearance belongs to. */
const planKeyOf = (record: DocRecord): string => (typeof record.plan_key === 'string' ? record.plan_key : record.id);
/** Parent links `resolve` follows from a prompt to its turn. */
const ANCESTRY_DEPTH = 8;

/** A plan a transcript holds, as placed, with the digest of its whole body and whether the body moved to a body chunk. */
interface TranscriptPlan { record: DocRecord; hash: string; spilled: boolean }
const PLAN_STATEMENTS_PER_PAGE = transcriptPlanWrites('', '', '', 0, '[]').length;
/** Fixed guard, frontier and session-control statements reserved for a commit. */
const DOCUMENT_COMMIT_FIXED_STATEMENTS = 6;

const transcriptPlanRows = (plans: ReadonlyMap<string, TranscriptPlan>) => [...plans].map(([key, { record, hash, spilled }]) => ({
  key, id: record.id, title: record.title ?? null, content: spilled ? null : record.content, blob: spilled ? hash : null, hash,
  status: record.status ?? planStatus.key.active, path: record.origin_path ?? null, at: record.created_at, prompt: record.prompt_id ?? null, source: record.source ?? null,
}));

/**
 * What a live publication tells the session's canonical rows. A plan a transcript holds is inserted, or its title and
 * content follow a newer appearance while the row has no member edit and its last writer is a transcript (publication,
 * whose appearance id is the plan key, or the transcript parse); status and other editorial fields are never
 * overwritten. A body the document moved to a body chunk is stored as a spilled plan: no inline content, the chunk's
 * object as `blob_key` and its digest as `content_hash`, with the processed proof its readers require. A user prompt
 * newer than the session's end reopens it. A session an import alone accounts for is presented from its document: its
 * first turn's prompt and its latest record.
 */
function sessionRowStatements(projectId: string, sessionId: string, doc: BatchDocument,
  plans: ReadonlyMap<string, TranscriptPlan>, latestUserPrompt: number | null, lastRecordAt: number | null, now: number) {
  const common = [
    ...jsonPages(transcriptPlanRows(plans)).flatMap(page => transcriptPlanWrites(projectId, sessionId, doc.token_id, now, JSON.stringify(page))),
    ensureSessionLifecycle(projectId, sessionId),
  ];
  const turn = latestUserPrompt === null ? [] : [settlePublishedTurn(projectId, sessionId)];
  const dates = presentedDatesAfterPublication(projectId, sessionId, doc.generation, lastRecordAt);
  const omit = { turn: turn.length > 0 && doc.end_unchanged === 1, dates: doc.dates_unchanged === 1 };
  return {
    full: [...common, ...turn, dates],
    guarded: omit.turn || omit.dates ? {
      guard: sessionGuard(projectId, sessionId, omit),
      rows: [...common, ...(omit.turn ? [] : turn), ...(omit.dates ? [] : [dates])],
    } : undefined,
  };
}

interface TurnAdded { tools: number; replies: number; children: number; plans: number }
interface InstructionTurn extends TurnOrderKey { preview: string | null }

export class DocumentBatch {
  readonly writer: DocumentWriter;
  private readonly toolPrompts = new ToolPromptLinks();
  readonly counts = { prompts: 0, instruction_prompts: 0, replies: 0, tool_calls: 0, failed_tools: 0, plans: 0, myco_calls: 0 };
  records = 0;
  calls = 0;
  lastRecordAt: number | null = null;
  private latestTurn: TurnOrderKey | null;
  private firstInstruction: InstructionTurn | null;
  /** Records placed on the session's own pages, and those among them that name a prompt no turn holds. */
  unplaced = 0;
  unresolved = 0;
  /** The kind and id of every record this batch added. */
  readonly inserted: (readonly [string, string])[] = [];
  /** What this batch added to each turn, the summary of a turn whose pages are not all read. */
  private readonly added = new Map<string, TurnAdded>();
  /** The pages this batch's commit seals. */
  private sealed: { page: Page; chunk: number }[] = [];
  private readonly passId = crypto.randomUUID();
  private readonly db: RelationalStore;
  /** The document this batch writes: its project, session and generation. */
  private readonly key: readonly [string, string, number];
  /** Each prompt's turn key, null for a prompt no turn holds; absent when unknown. */
  private readonly turns = new Map<string, string | null>();
  private readonly resolved = new Set<string>();
  private readonly newPrompts: { record: DocRecord; turnKey: string | null; ord: number; preview: string | null }[] = [];
  private readonly paths = new Map<string, { n: number; edits: number; at: number; turn: string | null }>();
  private readonly toolChanges: { owner: string; record: DocRecord; held: DocRecord | null; harness: string | null }[] = [];
  private readonly mycoActivity: MycoActivityEntry[] = [];
  /** What the calls of this batch prove of work handed to or from another session. */
  private readonly handedWork: EvidenceSaid[] = [];
  private rewrittenBefore: number | null = null;
  private fallbackHarness: string | null | undefined;
  private readonly mycoCalls = new Map<string, DocRecord & { harness: string | null }>();
  /**
   * When set, every placement keeps the batch's commit payable: a chunk read or a placement whose commit the
   * invocation could no longer pay is undone and refused with `DocumentPassFull`.
   */
  admitted = false;
  /** The pending versions at the placement in progress, which every read keeps payable. */
  private floor = 0;
  /** The latest appearance this batch placed of each plan a transcript holds, with its content hash. */
  private readonly transcriptPlans = new Map<string, TranscriptPlan>();
  /** The latest top-level user prompt this batch added. */
  private latestUserPrompt: number | null = null;

  constructor(
    private readonly env: Pick<ServerEnv, 'db' | 'blobs'>,
    private readonly projectId: string,
    private readonly sessionId: string,
    readonly doc: BatchDocument,
    /** The server's plugins, beside Myco's own. */
    private readonly plugins: readonly PluginManifest[],
  ) {
    this.db = env.db;
    this.key = [projectId, sessionId, doc.generation];
    this.latestTurn = doc.latest_turn === null ? null : JSON.parse(doc.latest_turn) as TurnOrderKey;
    this.firstInstruction = doc.first_instruction_turn === null ? null : JSON.parse(doc.first_instruction_turn) as InstructionTurn;
    this.writer = new DocumentWriter(new PublicationDirectory(this.db, projectId, sessionId, doc.generation, (statements) => {
      if (this.admitted && !commitAdmitted(this.db, Math.max(this.floor, this.writer.versions), this.commitStatements + statements)) throw new DocumentPassFull();
      this.calls += statements;
    }), doc.next_chunk, async (row) => {
      if (this.admitted && !commitAdmitted(this.db, Math.max(this.floor, this.writer.versions), this.commitStatements, 1)) throw new DocumentPassFull();
      return readPageChunk(env, row);
    });
  }

  /** Each record this batch changed, by `kind:id`: the owner it was placed on, and the version it merged into, if any. */
  get placed(): ReadonlyMap<string, { owner: string; held: DocRecord | null }> {
    return new Map(this.toolChanges.map((change) => [`${change.record.k}:${change.record.id}`, { owner: change.owner, held: change.held }]));
  }

  /** Reads the last page chunk and its continuation. */
  async open(): Promise<void> {
    const reads = this.writer.reads;
    await this.writer.open();
    this.calls += this.writer.reads - reads;
  }

  /**
   * Prompts not yet placed, each with its parent or null for a turn's own prompt, among the given ids; an id it does not
   * return is not in the session.
   */
  ancestry: ((ids: readonly string[]) => Promise<ReadonlyMap<string, string | null>>) | null = null;

  /** Reads the turn keys `session_prompts` holds for these prompts. */
  private async held(ids: readonly string[]): Promise<void> {
    const held = await heldTurnKeys(this.db, this.key, ids);
    this.calls += 1;
    for (const row of held) this.turns.set(row.prompt_id, row.turn_key);
    for (const id of ids) this.resolved.add(id);
  }

  /**
   * Reads the turn of the prompt each record refers to and the stored owner of each context prompt. A prompt not
   * placed yet takes its turn through `ancestry`: its nearest placed ancestor, or the ancestor with no parent.
   */
  async resolve(records: readonly DocRecord[]): Promise<void> {
    const wanted = [...new Set(records.flatMap((record) => {
      const id = record.k === 'prompt' ? record.parent_prompt_id : record.prompt_id;
      const keys = record.k === 'prompt' && record.claim === 'context' ? [record.id, id] : [id];
      return keys.filter((key): key is string => typeof key === 'string' && !this.resolved.has(key) && !this.turns.has(key));
    }))];
    if (wanted.length === 0) return;
    await this.held(wanted);
    const parents = new Map<string, string | null>();
    let pending = wanted.filter((id) => !this.turns.has(id));
    for (let depth = 0; this.ancestry !== null && pending.length > 0 && depth < ANCESTRY_DEPTH; depth += 1) {
      const found = await this.ancestry(pending);
      this.calls += 1;
      const next = new Set<string>();
      for (const id of pending) {
        if (!found.has(id)) continue;
        const parent = found.get(id)!;
        parents.set(id, parent);
        if (parent !== null && !this.turns.has(parent) && !parents.has(parent)) next.add(parent);
      }
      if (next.size === 0) break;
      await this.held([...next]);
      pending = [...next].filter((id) => !this.turns.has(id));
    }
    const turnOf = (id: string, depth: number): string | null => {
      if (this.turns.has(id)) return this.turns.get(id)!;
      if (!parents.has(id) || depth > ANCESTRY_DEPTH) return null;
      const parent = parents.get(id)!;
      return parent === null ? id : turnOf(parent, depth + 1);
    };
    for (const id of parents.keys()) this.turns.set(id, turnOf(id, 0));
  }

  /** The owner of a record: its prompt's turn, or the session for a record no turn holds. */
  private ownerOf(record: DocRecord): string {
    if (record.k === 'prompt') {
      if (this.turns.has(record.id)) return this.turns.get(record.id) ?? SESSION_OWNER;
      const parent = typeof record.parent_prompt_id === 'string' ? record.parent_prompt_id : null;
      const turn = parent !== null ? this.turns.get(parent) ?? null : record.claim === 'context' ? null : record.id;
      this.turns.set(record.id, turn);
      return turn ?? SESSION_OWNER;
    }
    return (record.prompt_id === null ? null : this.turns.get(record.prompt_id)) ?? SESSION_OWNER;
  }

  /** Assigns each incoming prompt its turn, a parent among these records before its children. */
  private assignPrompts(records: readonly DocRecord[]): void {
    let pending = records.filter((record) => record.k === 'prompt' && !this.turns.has(record.id));
    const incoming = new Set(pending.map((record) => record.id));
    while (pending.length > 0) {
      const ready = pending.filter((record) => {
        const parent = record.parent_prompt_id;
        return typeof parent !== 'string' || !incoming.has(parent) || this.turns.has(parent);
      });
      for (const record of ready.length > 0 ? ready : pending) this.ownerOf(record);
      pending = pending.filter((record) => !this.turns.has(record.id));
    }
  }

  /**
   * Places records in order, counting what each adds to the session's catalog. Returns each record as placed, null when
   * unchanged. While `admitted`, a placement whose commit could no longer be paid leaves the batch unchanged and throws
   * `DocumentPassFull`.
   */
  async place(records: readonly DocRecord[], harness: string | null, toolPrompts?: ReadonlyMap<string, string>): Promise<(DocRecord | null)[]> {
    if (!this.admitted) return this.placeAll(records, harness, toolPrompts);
    const mark = this.mark();
    try {
      const placed = await this.placeAll(records, harness, toolPrompts);
      if (!commitAdmitted(this.db, this.writer.versions, this.commitStatements)) throw new DocumentPassFull();
      return placed;
    } catch (error) {
      if (error instanceof DocumentPassFull) this.undo(mark);
      throw error;
    } finally {
      this.floor = 0;
    }
  }

  /** Upper bound for summary reads and byte-split writes, above the fixed closing reserve. */
  get commitStatements(): number {
    const bytes = this.toolChanges.reduce((sum, change) => sum + 500 + new TextEncoder().encode(JSON.stringify({
      name: change.record.tool_name, myco: change.record.myco_tool, op: change.record.myco_op, files: change.record.files_affected,
    })).length * 8, 0) + this.writer.touched.size * 1_000;
    return toolPromptLinkStatements(this.projectId, this.sessionId, this.toolPrompts).length + DOCUMENT_COMMIT_FIXED_STATEMENTS + this.writer.metadataStatementCount + Math.ceil(bytes / STATEMENT_JSON_BYTES) * 5 + jsonPages(transcriptPlanRows(this.transcriptPlans)).length * PLAN_STATEMENTS_PER_PAGE + jsonPages(this.mycoActivity).length + jsonPages(this.handedWork).length;
  }

  private mark(): { writer: WriterMark; counts: DocumentBatch['counts']; records: number; lastRecordAt: number | null; latestTurn: TurnOrderKey | null;
    firstInstruction: InstructionTurn | null; unplaced: number; unresolved: number; inserted: number; newPrompts: number; turns: Map<string, string | null>;
    added: Map<string, TurnAdded>; toolPrompts: ToolPromptLinks;
    resolved: Set<string>; paths: Map<string, { n: number; edits: number; at: number; turn: string | null }>; toolChanges: number; mycoCalls: Map<string, DocRecord & { harness: string | null }>;
    transcriptPlans: Map<string, TranscriptPlan>; latestUserPrompt: number | null; mycoActivity: number; handedWork: number } {
    this.floor = this.writer.versions;
    return {
      writer: this.writer.mark(), toolPrompts: new ToolPromptLinks(this.toolPrompts), counts: { ...this.counts }, records: this.records, lastRecordAt: this.lastRecordAt, latestTurn: this.latestTurn,
      firstInstruction: this.firstInstruction, unplaced: this.unplaced, unresolved: this.unresolved, inserted: this.inserted.length,
      newPrompts: this.newPrompts.length, turns: new Map(this.turns), added: new Map([...this.added].map(([owner, held]) => [owner, { ...held }])), resolved: new Set(this.resolved), paths: new Map(this.paths),
      toolChanges: this.toolChanges.length, mycoCalls: new Map(this.mycoCalls), transcriptPlans: new Map(this.transcriptPlans), latestUserPrompt: this.latestUserPrompt, mycoActivity: this.mycoActivity.length, handedWork: this.handedWork.length,
    };
  }

  private undo(mark: ReturnType<DocumentBatch['mark']>): void {
    this.writer.undo(mark.writer);
    Object.assign(this.counts, mark.counts);
    Object.assign(this, { records: mark.records, lastRecordAt: mark.lastRecordAt, latestTurn: mark.latestTurn, firstInstruction: mark.firstInstruction,
      unplaced: mark.unplaced, unresolved: mark.unresolved, latestUserPrompt: mark.latestUserPrompt });
    this.inserted.splice(mark.inserted);
    this.newPrompts.splice(mark.newPrompts);
    this.toolChanges.splice(mark.toolChanges);
    this.mycoActivity.splice(mark.mycoActivity);
    this.handedWork.splice(mark.handedWork);
    for (const [into, from] of [[this.toolPrompts, mark.toolPrompts], [this.turns, mark.turns], [this.added, mark.added], [this.paths, mark.paths], [this.mycoCalls, mark.mycoCalls],
      [this.transcriptPlans, mark.transcriptPlans]] as const) {
      (into as Map<string, unknown>).clear();
      for (const [key, value] of from) (into as Map<string, unknown>).set(key, value);
    }
    this.resolved.clear();
    for (const id of mark.resolved) this.resolved.add(id);
  }

  /** Reads the sealed pages the catalog names for these records, for the owners that have any. */
  private async locateSealed(records: readonly DocRecord[]): Promise<void> {
    await this.writer.prepareOwners([SESSION_OWNER, ...records.map(record => this.ownerOf(record))]);
    const wanted: SealedRecord[] = [];
    for (const record of records) {
      const owner = this.ownerOf(record);
      for (const candidate of record.k === 'tool' && owner !== SESSION_OWNER ? [owner, SESSION_OWNER] : [owner]) {
        if (!await this.writer.hasSealed(candidate)) continue;
        wanted.push({ o: candidate, k: record.k, i: record.id });
        if (record.k === 'plan') wanted.push({ o: candidate, k: record.k, i: planKeyOf(record) });
      }
    }
    if (wanted.length === 0) return;
    const held = await sealedRecordPages(this.db, this.key, JSON.stringify(wanted));
    this.calls += 1;
    for (const row of held) this.writer.noteSealed(row.owner, row.k, row.record_id, row.page);
  }

  /** Whether this owner already holds an appearance of this plan, on a page read or a sealed page the catalog names. */
  private async planHeld(owner: string, key: string): Promise<boolean> {
    return this.writer.sealedHolds(owner, 'plan', key)
      || (await this.writer.pagesOf(owner)).some((page) => page.records.some((record) => record.k === 'plan' && planKeyOf(record) === key));
  }

  private addToTurn(owner: string, field: keyof TurnAdded, count = 1): void {
    const held = this.added.get(owner) ?? { tools: 0, replies: 0, children: 0, plans: 0 };
    held[field] += count;
    this.added.set(owner, held);
  }

  private async placeAll(records: readonly DocRecord[], harness: string | null, toolPrompts?: ReadonlyMap<string, string>): Promise<(DocRecord | null)[]> {
    if (harness === null) {
      if (this.fallbackHarness === undefined) {
        const session = await sessionAgentRow(this.db, this.projectId, this.sessionId);
        this.calls += 1;
        this.fallbackHarness = session?.agent ?? null;
      }
      harness = this.fallbackHarness;
    }
    for (const [id, prompt] of toolPrompts ?? []) this.toolPrompts.set(id, prompt);
    await this.resolve(records);
    this.assignPrompts(records);
    await this.writer.readPlanKeys(records.filter(record => record.k === 'plan').map(planKeyOf));
    await this.locateSealed(records);
    const reads = this.writer.reads;
    const out: (DocRecord | null)[] = [];
    for (const incoming of records) {
      const record = incoming.k === 'tool' ? { ...incoming, harness: incoming.harness ?? harness } : incoming;
      const activity = record.captured_myco_activity;
      delete record.captured_myco_activity;
      const handedWork = record.captured_handed_work ?? [];
      delete record.captured_handed_work;
      if (record.k === 'tool') {
        record.files_affected = toolFiles(record, harness);
        const myco = recordMycoFields(record);
        record.myco_tool = myco.tool;
        record.myco_op = myco.op;
        const did = callActivity(record, harness, this.plugins);
        if (did !== null) record.activity = did;
      }
      let owner = this.ownerOf(record);
      const activityEntry = { owner, id: record.id, activity };
      if (activity !== undefined && owner !== SESSION_OWNER && utf8(JSON.stringify(activityEntry)).length + 3 <= STATEMENT_JSON_BYTES) {
        record.myco_activity_counted = true;
      }
      const newPlan = record.k === 'plan' && !(await this.planHeld(owner, planKeyOf(record)));
      const placed = await this.writer.upsert(record, owner);
      // Another report of the call may have said already that it failed.
      const stands = placed.outcome === 'unchanged' ? placed.held : placed.record;
      if (stands.success === 1 && stands.reported_error !== true) for (const said of handedWork) this.handedWork.push({ ...said, at: record.created_at });
      if (placed.outcome !== 'unchanged') owner = placed.owner;
      out.push(placed.outcome === 'unchanged' ? null : placed.record);
      if (placed.outcome === 'unchanged') continue;
      if (activity !== undefined && owner !== SESSION_OWNER && placed.record.myco_activity_counted === true
        && (placed.outcome === 'inserted' || placed.held.myco_activity_counted !== true)) this.mycoActivity.push({ owner, id: record.id, activity });
      this.records += 1;
      this.lastRecordAt = Math.max(this.lastRecordAt ?? 0, record.created_at);
      if (record.k === 'plan' && typeof placed.record.ev !== 'string' && typeof placed.record.content === 'string'
        && record.created_at >= (this.transcriptPlans.get(planKeyOf(record))?.record.created_at ?? 0)) {
        const content = typeof record.content === 'string' ? record.content : placed.record.content;
        this.transcriptPlans.set(planKeyOf(record), {
          record: placed.record, hash: await sha256Hex(content), spilled: placed.record.bodies?.content !== undefined,
        });
      }
      this.toolChanges.push({ owner, record: placed.record, held: placed.outcome === 'merged' ? placed.held : null, harness });
      if (record.k === 'tool') {
        const prior = placed.outcome === 'merged' ? placed.held : null;
        const beforeContribution = toolContribution(prior);
        const afterContribution = toolContribution(placed.record);
        const calls = afterContribution.calls - beforeContribution.calls;
        this.counts.tool_calls += calls;
        this.counts.myco_calls += Number(actionAdded(placed.record) !== null) - Number(actionAdded(prior) !== null);
        if (afterContribution.details && typeof placed.record.myco_tool === 'string') this.mycoCalls.set(record.id, { ...placed.record, harness });
        if (owner !== SESSION_OWNER && calls !== 0) this.addToTurn(owner, 'tools', calls);
        const before = prior === null ? [] : toolFiles(prior);
        const after = toolFiles(placed.record);
        const beforeEdits = prior === null ? [] : editedFiles(prior, harness);
        const afterEdits = editedFiles(placed.record, harness);
        for (const path of new Set([...before, ...after])) {
          const held = this.paths.get(path);
          this.paths.set(path, {
            n: (held?.n ?? 0) + Number(after.includes(path)) - Number(before.includes(path)),
            edits: (held?.edits ?? 0) + Number(afterEdits.includes(path)) - Number(beforeEdits.includes(path)),
            at: Math.max(held?.at ?? 0, record.created_at), turn: held !== undefined && held.at > record.created_at ? held.turn : owner === SESSION_OWNER ? null : owner,
          });
        }
      }
      if (placed.outcome === 'merged') continue;
      this.inserted.push([record.k, record.k === 'plan' ? planKeyOf(record) : record.id]);
      if (owner !== SESSION_OWNER) {
        if (record.k === 'reply') this.addToTurn(owner, 'replies');
        else if (record.k === 'prompt' && record.id !== owner) this.addToTurn(owner, 'children');
        else if (newPlan) this.addToTurn(owner, 'plans');
      }
      if (owner === SESSION_OWNER) {
        this.unplaced += 1;
        if (record.k === 'prompt' ? record.parent_prompt_id != null : record.prompt_id !== null) this.unresolved += 1;
      }
      if (record.k === 'prompt') {
        this.counts.prompts += 1;
        const instruction = record.claim !== 'context' && isInstructionOrigin(record.origin);
        if (instruction) this.counts.instruction_prompts += 1;
        const turnKey = owner === SESSION_OWNER ? null : owner;
        const ord = this.doc.prompts + this.newPrompts.length;
        const textPreview = preview(turnKey === record.id ? placed.record.text : record.text);
        this.newPrompts.push({ record, turnKey, ord, preview: textPreview });
        if (turnKey === record.id) {
          const turn = { createdAt: record.created_at, ord, promptId: record.id };
          if (this.latestTurn === null || compareTurnOrder(turn, this.latestTurn) > 0) this.latestTurn = turn;
          if (instruction) this.latestUserPrompt = Math.max(this.latestUserPrompt ?? 0, record.created_at);
          if (instruction && (this.firstInstruction === null || compareTurnOrder(turn, this.firstInstruction) < 0)) {
            this.firstInstruction = { ...turn, preview: textPreview };
          }
        }
      } else if (record.k === 'reply') this.counts.replies += 1;
      else if (record.k === 'plan') {
        if (!this.writer.plans.has(planKeyOf(record))) this.counts.plans += 1;
        this.writer.plans.add(planKeyOf(record));
      }
    }
    for (const owner of this.writer.touched) if (owner !== SESSION_OWNER) await this.writer.readTurnHead(owner);
    this.calls += this.writer.reads - reads;
    return out;
  }

  /**
   * The summary and card input hash of every turn this batch changed. A turn with every page read is summarized from
   * its records. A wider turn's hash and preview come from its leading pages and its last, and its counts grow by what
   * this batch added.
   */
  async settledTurns(): Promise<Record<string, unknown>[]> {
    const settled: Record<string, unknown>[] = [];
    const owners = [...this.writer.touched].filter(owner => owner !== SESSION_OWNER);
    const priors = new Map<string, Awaited<ReturnType<typeof priorToolStates>>[number]>();
    for (const page of jsonPages(owners)) {
      const rows = await priorToolStates(this.db, this.key, JSON.stringify(page));
      for (const row of rows) priors.set(row.prompt_id, row);
      this.calls += 1;
    }
    const fingerprints = new Map((await priorTurnFingerprints(this.db, [this.projectId, this.sessionId, this.doc.generation], owners)).map(row => [row.turn, row]));
    this.calls += 1;
    const opaque = this.toolChanges.filter(change => change.record.k === 'tool' && change.record.bodies?.input !== undefined)
      .map(change => ({ owner: change.owner, id: change.record.id }));
    const calls = await heldToolCalls(this.db, [this.projectId, this.sessionId, this.doc.generation], opaque);
    for (const owner of owners) {
      const { pages, complete } = await this.writer.turnPages(owner);
      const records = pages.flatMap((page) => page.records);
      const prior = priors.get(owner);
      const toolChanges = this.toolChanges.filter(change => change.owner === owner);
      let state: ToolState | null = prior?.tool_state ? parseToolState(prior.tool_state) : null;
      const reset = state === null;
      if (state !== null) {
        state.failed = prior!.failed_tools;
        for (const change of toolChanges) {
          const held = calls[change.record.id];
          if (held !== undefined) Object.defineProperty(state.calls, change.record.id, { value: held, enumerable: true, configurable: true, writable: true });
          if (change.held !== null) adjustToolState(state, change.held, change.harness, -1);
          adjustToolState(state, change.record, change.harness, 1);
        }
        // A record stored before failures followed the tool's own report can be replaced without a held failure to
        // remove. The count stops at zero; capture never fails over it, and the session moves by what the turn stored.
        if (state.failed < 0) state.failed = 0;
      } else if (complete && records.every(record => record.k !== 'tool' || record.bodies?.input === undefined || Object.hasOwn(record, 'harness'))) {
        state = emptyToolState();
        const harness = toolChanges[0]?.harness ?? null;
        for (const record of records) adjustToolState(state, record, harness, 1);
      }
      const brought = [...new Set(records.flatMap(({ k, through }) => k === 'prompt' && isThrough(through) ? [through.plugin] : []))];
      const statistics = { expected_revision: prior?.tool_revision ?? 0, ...(brought.length === 0 ? {} : { brought }), ...(state === null ? {} : {
        failed_tools: state.failed, myco_calls: state.mycoCalls, tool_state: scalarToolState(state), statistics: { id: owner, state, reset },
      }) };
      const input = turnInput(owner, records);
      const added = this.added.get(owner) ?? { tools: 0, replies: 0, children: 0, plans: 0 };
      if (input === null) {
        if (!complete) settled.push({ id: owner, added, ...statistics });
        continue;
      }
      const fingerprint = fingerprints.get(owner);
      let bytes = records.reduce((sum, record) => sum + sourceBytes(record), 0);
      const changes: [string | null, string][] = [];
      let deltaBytes = 0;
      for (const change of toolChanges) {
        const before = change.held === null ? null : await contentContribution(change.held);
        const after = await contentContribution(change.record);
        if (before !== after) changes.push([before, after]);
        deltaBytes += sourceBytes(change.record) - (change.held === null ? 0 : sourceBytes(change.held));
      }
      let hash: string;
      if (fingerprint?.hash && fingerprint.bytes !== null && changes.length === 0) hash = fingerprint.hash;
      else if (complete) hash = await contentFingerprint(await Promise.all(records.map(contentContribution)));
      else if (fingerprint?.hash && fingerprint.bytes !== null) hash = await contentFingerprint({ previous: fingerprint.hash, changes });
      else {
        const seen = new Set(records.map(record => record.id));
        const material = [...records, ...toolChanges.filter(change => !seen.has(change.record.id)).map(change => change.record)];
        hash = await contentFingerprint(await Promise.all(material.map(contentContribution)));
      }
      if (!complete && fingerprint?.bytes != null) bytes = fingerprint.bytes + deltaBytes;
      const trimmed = trimTurn(input);
      const prompt = records.find((record) => record.k === 'prompt' && record.id === owner)!;
      settled.push({
        ...statistics, id: owner, at: prompt.created_at, last: Math.max(...records.map((record) => record.created_at)),
        preview: preview(prompt.text), text_chars: typeof prompt.text === 'string' ? prompt.text.length : 0, ...leadFactsChange(prompt, records, complete),
        ...(complete ? { tools: records.reduce((sum, record) => sum + toolContribution(record).calls, 0), replies: input.replies.length, children: records.filter(record => record.k === 'prompt' && record.id !== owner).length, plans: input.plans.length } : { added }),
        input_hash: hash, source_bytes: complete || fingerprint?.bytes != null ? bytes : null, input_chars: trimmed.text.length,
      });
    }
    this.counts.failed_tools = settled.reduce((delta, turn) => typeof turn.failed_tools === 'number'
      ? delta + turn.failed_tools - (priors.get(String(turn.id))?.failed_tools ?? 0) : delta, 0);
    return settled;
  }

  private source(sourceId: string): DerivedContentSource {
    return {
      projectId: this.projectId, sessionId: this.sessionId, eventId: sourceId, tokenId: this.doc.token_id, envelopeHash: sourceId,
      sourceKind: 'document', resourceId: sourceId,
    };
  }

  /** Every chunk version's stored bytes, bodies first so each page records its bodies' digests. */
  private async encode(layout: DocumentLayout): Promise<{ version: ChunkVersion; bytes: Uint8Array<ArrayBuffer> }[]> {
    const encoded: { version: ChunkVersion; bytes: Uint8Array<ArrayBuffer> }[] = [];
    const add = async (chunkNo: number, bytes: Uint8Array<ArrayBuffer>, kind: 'page' | 'body', encoding: string, previous?: ChunkRow, metadata = 0) => {
      const key = await sha256HexOf(bytes);
      const sourceId = `doc:${this.sessionId}:${this.doc.generation}:${chunkNo}:${this.passId}`;
      encoded.push({ version: { chunkNo, key, bytes: bytes.byteLength, kind, encoding, sourceId, metadata, ...(previous ? { previous } : {}) }, bytes });
      return key;
    };
    for (const body of layout.bodyChunks) body.ref.digest = await add(body.chunkNo, utf8(body.text), 'body', BODY_ENCODING);
    for (const write of layout.pageChunks) await add(write.chunkNo, await encodePageChunk(write.chunk) as Uint8Array<ArrayBuffer>, write.metadata === 1 ? 'body' : 'page', PAGE_ENCODING, write.previous, write.metadata);
    return encoded;
  }

  /** The chunk keys a commit expects to replace, for its guard: the previous key, or null for a new chunk. */
  expectedChunks(registered: readonly ChunkVersion[]): string {
    return JSON.stringify([
      ...this.writer.metadataSource,
      ...registered.map((row) => ({ n: row.chunkNo, k: row.previous?.blob_key ?? null })),
      ...[...new Set(this.sealed.map((held) => held.chunk))].map((n) => ({ n, k: this.writer.directory.chunks.get(n)?.blob_key ?? null })),
    ]);
  }

  /** The statements that record the record ids of the pages this commit seals, and drop those of records that left a sealed page. */
  private sealStatements(): Bound[] {
    const key = this.key;
    const statements: Bound[] = [];
    const rows = this.sealed.flatMap(({ page }) => page.records.flatMap((record) => [
      { o: page.owner, k: record.k, i: record.id, p: page.page },
      ...(record.k === 'plan' && planKeyOf(record) !== record.id ? [{ o: page.owner, k: record.k, i: planKeyOf(record), p: page.page }] : []),
    ]));
    for (let at = 0; at < rows.length; at += SEALED_ROWS_PER_STATEMENT) {
      statements.push(saveSealedRecordsWrite(key, JSON.stringify(rows.slice(at, at + SEALED_ROWS_PER_STATEMENT))));
    }
    if (this.sealed.length > 0) statements.push(sealPagesWrite(key, JSON.stringify(this.sealed.map(({ page }) => ({ o: page.owner, p: page.page })))));
    if (this.writer.moved.length > 0) statements.push(dropSealedRecordsWrite(key, JSON.stringify(this.writer.moved)));
    return statements;
  }

  /** The pages this commit seals, as many as its rows allow, oldest first. */
  private pagesToSeal(): { page: Page; chunk: number }[] {
    let rows = 0;
    const taken: { page: Page; chunk: number }[] = [];
    for (const held of this.writer.sealing()) {
      rows += held.page.records.length * 2;
      if (rows > SEALED_ROWS_PER_COMMIT) break;
      taken.push(held);
    }
    return taken;
  }

  /** The directory, prompt, turn, path and Myco-call statements of a commit. */
  private statements(layout: DocumentLayout | null, registered: readonly ChunkVersion[], allSettled: readonly Record<string, unknown>[], chunkState: 'building' | 'live', now: number) {
    const key = this.key;
    const [p, s, g] = key;
    const settled = allSettled.map(({ statistics: _statistics, ...turn }) => turn);
    const statistics = allSettled.flatMap(turn => turn.statistics === undefined ? [] : [turn.statistics as StatisticsChange]);
    const rows = JSON.stringify(registered.map((row) => ({ n: row.chunkNo, k: row.key, b: row.bytes, d: row.kind, e: row.encoding, i: row.sourceId, m: row.metadata ?? 0 })));
    const statements: Bound[] = [...versionsHeldGuard(rows, p, s, registered.length)];
    for (const page of jsonPages(settled)) statements.push(...turnRevisionsHeld(key, JSON.stringify(page)));
    if (registered.length > 0) statements.push(...adoptVersionWrites(key, registered.map((row) => ({ projectId: p, key: row.key })), rows, chunkState, now));
    if (layout !== null && layout.pages.length > 0) statements.push(savePagesWrite(key, JSON.stringify(layout.pages)));
    const prompts = this.newPrompts.map(({ record, turnKey, ord, preview }) => ({
      id: record.id, turn: turnKey, parent: record.parent_prompt_id ?? null, ord, origin: record.origin ?? null, kind: record.prompt_kind ?? null,
      label: record.thread_label ?? null, at: record.created_at, claim: record.claim ?? null, source: record.source_key ?? null,
      hash: record.prompt_key_hash ?? null, preview, chars: typeof record.text === 'string' ? record.text.length : 0,
    }));
    for (const page of jsonPages(prompts)) statements.push(insertPromptsWrite(key, JSON.stringify(page)));
    const placed = layout === null ? [] : layout.pageChunks.flatMap((write) => write.chunk.pages.flatMap((page) =>
      page.records.filter((record) => record.k === 'prompt').map((record) => ({ id: record.id, page: page.page }))));
    if (placed.length > 0) statements.push(placePromptsWrite(key, JSON.stringify(placed)));
    for (const page of jsonPages(settled)) statements.push(...this.cardStatements(page, chunkState === 'building', now));
    for (const page of jsonPages(settled)) statements.push(settleTurnsWrite(key, JSON.stringify(page)));
    const brought = settled.flatMap(({ id, brought }) => brought === undefined ? [] : [{ id, brought }]);
    for (const page of brought.length === 0 ? [] : jsonPages(brought)) statements.push(listBroughtTurnsWrite(key, JSON.stringify(page)));
    const sessionTools = sessionStatistics(this.toolChanges);
    const ofSession = sessionTools === null ? [] : [{ id: SESSION_OWNER, state: sessionTools, reset: false }];
    statements.push(...turnStatisticsStatements(key, [...statistics, ...ofSession], statistics.map(change => change.id)));
    statements.push(...turnMycoActivityStatements(key, this.mycoActivity));
    statements.push(...evidenceOfCalls(p, s, this.handedWork));
    const session = chunkState === 'live' && (this.writer.touched.size > 0 || this.transcriptPlans.size > 0)
      ? sessionRowStatements(p, s, this.doc, this.transcriptPlans, this.latestUserPrompt, this.lastRecordAt, now)
      : { full: [], guarded: undefined };
    const after: Bound[] = [];
    if (this.paths.size > 0) {
      after.push(...sessionEditPaths(p, s, g, [...this.paths].filter(([, held]) => held.edits > 0).map(([path]) => path)));
      for (const page of jsonPages([...this.paths].filter(([, held]) => held.n <= 0).map(([path, held]) => ({ path, ...held })))) after.push(...shrinkPathWrites(key, JSON.stringify(page)));
      for (const page of jsonPages([...this.paths].filter(([, held]) => held.n > 0).map(([path, held]) => ({ path, ...held })))) after.push(growPathsWrite(key, JSON.stringify(page)));
    }
    if (this.mycoCalls.size > 0) {
      for (const page of jsonPages([...this.mycoCalls.values()].map(record => ({ id: record.id, tool: record.myco_tool, op: record.myco_op ?? null, ok: record.success, at: record.created_at, harness: record.harness })))) {
        after.push(saveMycoCallsWrite(key, JSON.stringify(page)));
      }
    }
    after.push(...this.writer.metadataStatements(layout));
    after.push(...this.sealStatements());
    return { before: statements, session, after };
  }

  /**
   * The card state of the turns this batch settled, run before their new input hashes are stored. A turn whose input
   * hash changed, or that has no card, is pending and waits to be settled: at once when it is closed, and once quiet
   * when it is the open turn. A new open turn brings the pending turns before it forward. A turn whose prompt is on none
   * of the pages read has no hash, and its card stands. A building generation adds only the cards missing, so the cards of a converted session carry over by key.
   */
  private cardStatements(settled: readonly Record<string, unknown>[], building: boolean, now: number): Bound[] {
    const openTurn = this.latestTurn?.promptId ?? null;
    const turns = JSON.stringify(settled.filter((turn) => turn.input_hash !== undefined).map((turn) => ({
      id: turn.id, hash: turn.input_hash, at: turn.at, activity: turn.last, settle: turn.id === openTurn ? Number(turn.last) + TURN_QUIET_MS : now,
    })));
    return cardWrites(this.key, turns, { building, openTurnMoved: openTurn !== this.doc.open_turn_key, openTurn, now });
  }

  /** What this batch adds to the session's catalog row: its counters, chunk numbering and turn fields. */
  private catalogDelta(now: number): CatalogDelta {
    const c = this.counts;
    const firstPrompt = this.firstInstruction?.preview ?? null;
    const openTurn = this.latestTurn?.promptId ?? null;
    return { prompts: c.prompts, instructionPrompts: c.instruction_prompts, replies: c.replies, toolCalls: c.tool_calls, failedTools: c.failed_tools, plans: c.plans,
      mycoCalls: c.myco_calls,
      firstPrompt: firstPrompt === this.doc.first_prompt ? undefined : firstPrompt,
      openTurn: openTurn === this.doc.open_turn_key ? undefined : openTurn,
      lastRecordAt: this.lastRecordAt, nextChunk: this.writer.nextChunk,
      now, rewrittenBefore: this.rewrittenBefore };
  }

  /** The session's catalog row after a publication commit. */
  catalogStatement(now: number): Bound {
    return catalogAfterPublication(this.projectId, this.sessionId, this.catalogDelta(now));
  }

  /**
   * Holds, registers and adopts this batch's chunk versions. Each version is held by a `retired_objects` row from before
   * it is registered until the commit removes that row; its proof is registered only while `guard(version)` holds. The
   * commit runs the caller's statements around the shared catalog statements, and a failed pass releases its holders.
   */
  async commit(write: boolean, chunkState: 'building' | 'live', now: number, guard: (version: ChunkVersion) => ContentPublicationGuard,
    statements: (versions: readonly ChunkVersion[]) => Commit | Promise<Commit>): Promise<number> {
    this.sealed = this.pagesToSeal();
    const layout = write ? this.writer.layout() : null;
    const rewrites = layout?.pageChunks.filter(write => write.previous !== undefined && write.metadata !== 1).map(write => write.chunkNo) ?? [];
    this.rewrittenBefore = rewrites.length === 0 ? null : Math.min(...rewrites);
    const encoded = layout === null ? [] : await this.encode(layout);
    const settled = write ? await this.settledTurns() : [];
    const versions = encoded.map(({ version }) => version);
    const holders = versions.map((version): Holder => ({ p: this.projectId, s: this.sessionId, k: version.key, i: version.sourceId }));
    if (holders.length > 0) {
      await commit(this.db, holdVersionsWrite(now, holders));
      this.calls += 1;
    }
    try {
      for (const { version, bytes } of encoded) {
        await prepareDerivedStream(this.env, this.source(version.sourceId), {
          size: bytes.byteLength, digest: version.key, stream: () => new Blob([bytes]).stream(),
        }, now, guard(version));
        this.calls += 4;
      }
      const own = await statements(versions);
      const { before, session, after } = this.statements(layout, versions, settled, chunkState, now);
      const tail = [...after, ...own.after, ...toolPromptLinkStatements(this.projectId, this.sessionId, this.toolPrompts),
        ...(layout !== null && chunkState === 'live' ? [publishedDocument(this.projectId, this.sessionId, this.doc.generation)] : [])];
      const full: { guard?: Bound; rows: Bound[] } = { rows: session.full };
      await commitSessionWrite(full, session.guarded, candidate => {
        const transaction = [...(candidate.guard ? [candidate.guard] : []), ...own.before, ...before, ...candidate.rows, ...tail];
        if (this.admitted && reserveReached(this.db, transaction.length, 0)) throw new DocumentPassFull();
        return commit(this.db, ...transaction);
      });
    } catch (error) {
      if (holders.length > 0) await releaseHolders(this.db, holders, now);
      throw error;
    }
    return versions.length;
  }
}

export { publicationStatement } from '../db/documents/frontiers.js';
