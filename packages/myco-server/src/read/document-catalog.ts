/**
 * Session reads served by the document catalog alone: the turn list, prompt membership and a session's counters. No
 * statement here reads a record body or scans a table that grows with content; each is bounded by its page or point key.
 */
import type { CardMarks } from '../core/turn-cards.js';
import type { ToolRollup } from '../content/tool-rollup.js';
import { PROMPT_ORIGINS } from '../ingest/kinds.js';
import type { RelationalStore } from '../core/adapters.js';
import { clampLimit, decodeCursor, page, type Page, type ProjectKey } from './scope.js';
import { documentCountersRow, liveDocumentHasInstruction, turnAnchor } from '../db/documents/catalog-reads.js';
import { promptLocator } from '../db/documents/prompt-locator.js';
import { turnPageRows, type OriginScope, type OriginView, type TurnPageKey } from '../db/documents/turn-pages.js';
import { turnLeadSession } from '../db/documents/turn-lead-session.js';
import { storedFacts, turnLead, type LeadFacts } from './turn-lead.js';

export interface CatalogTurnRow {
  promptId: string;
  origin: string;
  promptKind: string | null;
  threadLabel: string | null;
  preview: string | null;
  textChars: number | null;
  blobKey: string | null;
  createdAt: number;
  toolCallCount: number;
  responseCount: number;
  childCount: number;
  planCount: number;
  attachmentCount: number;
  cardCoverage: { sourceHash: string | null; current: boolean; writtenAt: number | null };
  headline: string | null;
  signal: 'high' | 'low' | 'none' | null;
  marks: CardMarks | null;
  failedTools: number;
  mycoCalls: number;
  /** How often the turn used each declared tool, by the tool's id. */
  toolsUsed: Record<string, number>;
  toolRollup: ToolRollup | null;
  /** What a turn no person typed was, in plain words, then its substance; null for a person's turn. */
  lead: string | null;
  /** The tool that brought the turn's prompt, and who wrote it there; null for the session's own person. */
  through: LeadFacts['through'] | null;
}

/**
 * A session's turns of the named origins in turn order, read from its top-level prompt rows; `promptId` names any
 * prompt of the turn to return. At most one page of prompt rows is read.
 */
interface TurnOptions {
  origins: readonly string[]; limit?: number; cursor?: string; order?: 'ASC' | 'DESC'; promptId?: string;
  filter?: 'key' | 'failed'; around?: string;
  /** Only the turns that used this declared tool. */
  tool?: string;
}

/** How often a turn or a session used each declared tool: the calls of Myco's own tools beside every other action. */
function toolsUsed(mycoCalls: number, used: string | null): Record<string, number> {
  const tools = used === null ? {} : JSON.parse(used) as Record<string, number>;
  const myco = mycoCalls + (tools.myco ?? 0);
  return myco > 0 ? { ...tools, myco } : tools;
}

const TURN_TIME_CURSOR = 'turn-time:';

export function decodeTurnCursor(cursor: string, filter?: TurnOptions['filter']): TurnPageKey | null {
  if (filter === 'key') {
    const key = decodeCursor(cursor);
    return key === null ? null : { ...key, ord: null };
  }
  if (!cursor.startsWith(TURN_TIME_CURSOR)) return null;
  const time = decodeCursor(cursor.slice(TURN_TIME_CURSOR.length));
  if (time === null) return null;
  const ordinal = decodeCursor(time.id);
  return ordinal === null || ordinal.createdAt < 0 ? null : { createdAt: time.createdAt, ord: ordinal.createdAt, id: ordinal.id };
}

export async function listCatalogTurns(db: RelationalStore, scope: ProjectKey, sessionId: string,
  opts: TurnOptions, originView: OriginView = 'captured'): Promise<Page<CatalogTurnRow>> {
  const limit = clampLimit(opts.limit);
  const direction = opts.order ?? 'ASC';
  if (opts.origins.length === 0) return { rows: [], cursor: null };
  const key = opts.filter === 'key';
  const userOnly = opts.origins.length === 1 && opts.origins[0] === 'user';
  const allOrigins = PROMPT_ORIGINS.every(origin => opts.origins.includes(origin));
  const origins: OriginScope = userOnly ? 'user' : allOrigins ? 'all' : opts.origins;
  const cursor = opts.cursor === undefined ? null : decodeTurnCursor(opts.cursor, opts.filter);
  if (opts.cursor !== undefined && cursor === null) return { rows: [], cursor: null };
  const exact = opts.promptId === undefined ? undefined : await promptLocator(db, scope.projectId, sessionId, opts.promptId);
  if (exact === null || (exact !== undefined && exact.turn === null)) return { rows: [], cursor: null };
  const exactTurn = exact?.turn ?? undefined;
  let session: ReturnType<typeof turnLeadSession> | undefined;
  const leadSession = () => (session ??= turnLeadSession(db, scope.projectId, sessionId));
  const read = async (take: number, order: 'ASC' | 'DESC', boundary: TurnPageKey | null, inclusive = false, exact = false) => {
    const results = await turnPageRows(db, { project: scope.projectId, session: sessionId, filter: opts.tool === undefined ? opts.filter : 'tool', tool: opts.tool, origins, originView, turn: exactTurn, order,
      boundary: boundary === null ? null : { ...boundary, inclusive }, limit: take + (exact ? 0 : 1) });
    const context = results.length === 0 ? null : await leadSession();
    return results.map(r => ({
      promptId: String(r.prompt_id), origin: String(r.origin ?? 'user'), promptKind: (r.prompt_kind as string | null) ?? null,
      threadLabel: (r.thread_label as string | null) ?? null, preview: (r.preview as string | null) ?? null,
      textChars: (r.text_chars as number | null) ?? null, blobKey: null, createdAt: Number(r.created_at),
      toolCallCount: Number(r.tools), responseCount: Number(r.replies), childCount: Number(r.children), planCount: Number(r.plans),
      attachmentCount: Number(r.attachments), position: Number(r.position), ord: Number(r.ord), headline: (r.headline as string | null) ?? null,
      cardCoverage: { sourceHash: r.card_input_hash, current: r.card_state === 'carded' && r.card_input_hash !== null && r.card_input_hash === r.live_input_hash, writtenAt: r.carded_at },
      signal: (r.signal as CatalogTurnRow['signal']) ?? null, marks: r.marks == null ? null : JSON.parse(String(r.marks)) as CardMarks,
      failedTools: Number(r.failed_tools), mycoCalls: Number(r.myco_calls), toolsUsed: toolsUsed(Number(r.myco_calls), r.tools_used),
      toolRollup: r.tool_rollup == null ? null : JSON.parse(String(r.tool_rollup)) as ToolRollup,
      through: storedFacts(r.lead_facts).through ?? null,
      lead: turnLead({ promptId: String(r.prompt_id), origin: String(r.origin ?? 'user'), preview: r.preview, leadFacts: r.lead_facts }, context!),
    }));
  };
  let rows;
  if (opts.around !== undefined) {
    const target = (await promptLocator(db, scope.projectId, sessionId, opts.around))?.turn;
    if (target == null) return { rows: [], cursor: null };
    const anchor = await turnAnchor(db, scope.projectId, sessionId, target);
    if (anchor === null) return { rows: [], cursor: null };
    const createdAt = key ? anchor.card_created_at : anchor.created_at;
    if (createdAt === null) return { rows: [], cursor: null };
    const at = { createdAt, ord: key ? null : anchor.ord, id: anchor.prompt_id };
    const before = await read(Math.floor(limit / 2), direction === 'ASC' ? 'DESC' : 'ASC', at, false, true);
    const after = await read(limit - before.length, direction, at, true);
    rows = [...before.reverse(), ...after];
  } else rows = await read(limit, direction, cursor);
  const paged = page(rows, limit, r => ({ createdAt: r.position, id: key ? r.promptId : `${r.ord}:${r.promptId}` }));
  return { cursor: paged.cursor === null || key ? paged.cursor : TURN_TIME_CURSOR + paged.cursor,
    rows: paged.rows.map(({ position: _position, ord: _ord, ...row }) => row) };
}

/** Session display turns apply captured launch lineage. */
export const listSessionTurns = (db: RelationalStore, scope: ProjectKey, sessionId: string, opts: TurnOptions): Promise<Page<CatalogTurnRow>> =>
  listCatalogTurns(db, scope, sessionId, opts, 'launch');

interface DocumentCounters {
  toolEvidenceReady: boolean;
  scriptCalls?: number;
  unplacedToolCalls?: number;
  toolsByName?: { toolName: string; count: number }[];
  nestedToolCalls: number;
  turns: number;
  userTurns: number;
  prompts: number;
  instructionPrompts: number;
  userPrompts: number;
  replies: number;
  toolCalls: number;
  failedTools: number;
  filesEdited: number;
  mycoCalls: number;
  /** How often the session used each declared tool, by the tool's id. */
  toolsUsed: Record<string, number>;
  /** The tools that have a turn here, by a call or by a message one brought: what the turns can be filtered by. */
  toolsWithTurns: string[];
  plans: number;
  attachments: number;
  lastRecordAt: number | null;
  firstPrompt: string | null;
}

/** A session's document counters and attachment count, or null while it has no live document. */
export async function documentCounters(db: RelationalStore, scope: ProjectKey, sessionId: string): Promise<DocumentCounters | null> {
  const row = await documentCountersRow(db, scope.projectId, sessionId);
  return row === null ? null : {
    toolEvidenceReady: Number(row.tool_evidence_ready) === 1, nestedToolCalls: Number(row.nested_tools), turns: Number(row.turns), userTurns: Number(row.user_turns),
    scriptCalls: Number(row.script_calls), unplacedToolCalls: Number(row.unplaced_tool_calls), toolsByName: JSON.parse(row.tools_by_name) as DocumentCounters['toolsByName'],
    prompts: Number(row.prompts), instructionPrompts: Number(row.instruction_prompts), userPrompts: Number(row.person_entries), replies: Number(row.replies), toolCalls: Number(row.tool_calls),
    failedTools: Number(row.failed_tools), filesEdited: Number(row.files_edited), mycoCalls: Number(row.myco_calls), toolsUsed: toolsUsed(Number(row.myco_calls), row.tools_used), toolsWithTurns: JSON.parse(row.tools_with_turns) as string[], plans: Number(row.plans), attachments: Number(row.attachments), lastRecordAt: (row.last_record_at as number | null) ?? null,
    firstPrompt: (row.first_prompt as string | null) ?? null,
  };
}

/** True when the session's live document holds an instruction. */
export const sessionHasInstruction = (db: RelationalStore, projectId: string, sessionId: string): Promise<boolean> => liveDocumentHasInstruction(db, projectId, sessionId);
