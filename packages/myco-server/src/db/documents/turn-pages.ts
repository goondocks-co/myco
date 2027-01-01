import { turnOrderColumns, turnOriginSql } from './turn-origin.js';
import type { RelationalStore } from '../../core/adapters.js';
import { readSlotted, slottedRead, type SlottedRead } from '../slotted-read.js';
import { liveGenerationSql } from './live-generation.js';

/** The turns a read lists: a filter narrows them, `key` reads the cards marked high signal. */
/** `tool` holds the turns that used one declared tool, which the request names. */
export type TurnFilter = 'key' | 'failed' | 'tool';
/** Which prompt origins count: only a person's, every origin, or a named set. */
export type OriginScope = 'user' | 'all' | readonly string[];
export type OriginView = 'captured' | 'launch';
type Direction = 'ASC' | 'DESC';
type Boundary = 'none' | 'after' | 'from';

export interface TurnPageRow {
  prompt_id: string; origin: string | null; prompt_kind: string | null; thread_label: string | null; preview: string | null; text_chars: number | null;
  created_at: number; position: number; ord: number; tools: number; replies: number; children: number; plans: number; failed_tools: number; myco_calls: number;
  card_input_hash: string | null; live_input_hash: string | null; card_state: string | null; carded_at: number | null;
  tools_used: string | null; tool_rollup: string | null; lead_facts: string | null; headline: string | null; signal: 'high' | 'low' | 'none' | null; marks: string | null; attachments: number;
}

interface Shape { originView: OriginView; filter: TurnFilter | 'all'; origins: 'user' | 'all' | 'set'; exact: boolean; order: Direction; boundary: Boundary }

const flags = [false, true] as const;

function variantSql(shape: Shape): string {
  const key = shape.filter === 'key';
  const origin = shape.originView === 'launch' ? turnOriginSql('p') : 'p.origin';
  const used = shape.filter === 'tool' && !shape.exact;
  const columns = key ? ['c.created_at', 'c.turn_key'] as const : turnOrderColumns(used ? 'u' : 'p');
  const conditions = ['p.project_id = {project}', 'p.session_id = {session}', `p.generation = ${liveGenerationSql('{project}', '{session}')}`, 'p.turn_key = p.prompt_id'];
  if (shape.origins === 'user') conditions.push(`p.origin='user' AND ${origin}='user'`);
  else if (shape.origins === 'set') conditions.push(`${origin} IN (SELECT value FROM json_each({origins}))`);
  if (key) conditions.push('c.project_id = {project}', 'c.session_id = {session}', `c.signal = 'high'`);
  if (shape.filter === 'failed') conditions.push('p.failed_tools > 0');
  const usedIn = ['u.project_id = {project}', 'u.session_id = {session}', `u.generation = ${liveGenerationSql('{project}', '{session}')}`, 'u.tool = {tool}'];
  if (used) conditions.push(...usedIn);
  else if (shape.filter === 'tool') conditions.push(`EXISTS (SELECT 1 FROM session_tool_turns u WHERE ${usedIn.join(' AND ')}
        AND u.created_at=p.created_at AND u.ord=p.ord AND u.prompt_id=p.prompt_id)`);
  if (shape.exact) conditions.push('p.prompt_id={turn}');
  if (shape.boundary !== 'none') {
    const compare = (shape.order === 'ASC' ? '>' : '<') + (shape.boundary === 'from' ? '=' : '');
    const slots = key ? '{at},{afterId}' : '{at},{ord},{afterId}';
    conditions.push(`(${columns.join(',')}) ${compare} (${slots})`);
  }
  const promptIndex = shape.filter === 'failed' ? 'idx_session_prompts_failed'
    : shape.origins === 'user' ? 'idx_session_prompts_user_turns' : 'idx_session_prompts_turns';
  const source = key && !shape.exact
    ? `turn_cards c INDEXED BY idx_turn_cards_key CROSS JOIN session_prompts p
          ON p.project_id=c.project_id AND p.session_id=c.session_id AND p.prompt_id=c.turn_key`
    : used ? `session_tool_turns u CROSS JOIN session_prompts p
          ON p.project_id=u.project_id AND p.session_id=u.session_id AND p.generation=u.generation AND p.prompt_id=u.prompt_id
          LEFT JOIN turn_cards c ON c.project_id=p.project_id AND c.session_id=p.session_id AND c.turn_key=p.prompt_id`
    : `session_prompts p ${shape.exact ? '' : `INDEXED BY ${promptIndex}`}
          LEFT JOIN turn_cards c ON c.project_id=p.project_id AND c.session_id=p.session_id AND c.turn_key=p.prompt_id`;
  return `SELECT p.prompt_id,${origin} AS origin,p.prompt_kind,p.thread_label,p.preview,p.text_chars,p.created_at,
        ${columns[0]} AS position,p.ord,p.tools,p.replies,p.children,p.plans,p.failed_tools,p.myco_calls,json_extract(p.tool_state,'$.used') AS tools_used,p.tool_rollup,p.lead_facts,c.input_hash AS card_input_hash,p.input_hash AS live_input_hash,c.state AS card_state,c.carded_at,c.headline,c.signal,c.marks,
        (SELECT COUNT(*) FROM attachments a WHERE a.project_id=p.project_id AND a.session_id=p.session_id AND a.prompt_id=p.prompt_id) AS attachments
      FROM ${source} WHERE ${conditions.join(' AND ')}
      ORDER BY ${columns.map(column => `${column} ${shape.order}`).join(',')} LIMIT {limit}`;
}

const keyOf = (s: Shape) => `${s.originView}${s.filter}${s.origins[0]!.toUpperCase()}${s.origins.slice(1)}${s.exact ? 'Turn' : ''}${s.order === 'ASC' ? 'Asc' : 'Desc'}${s.boundary === 'none' ? '' : s.boundary === 'after' ? 'After' : 'From'}`;

/** Every variant of the turn page, defined once: the filter, the origin scope, a named turn, the direction and a boundary key. */
const VARIANTS = new Map<string, SlottedRead<TurnPageRow>>();
for (const originView of ['captured', 'launch'] as const) for (const filter of ['all', 'key', 'failed', 'tool'] as const) for (const origins of ['user', 'all', 'set'] as const)
  for (const exact of flags) for (const order of ['ASC', 'DESC'] as const) for (const boundary of ['none', 'after', 'from'] as const) {
    const shape: Shape = { originView, filter, origins, exact, order, boundary };
    VARIANTS.set(keyOf(shape), slottedRead<TurnPageRow>(`turnPages.${keyOf(shape)}`, variantSql(shape)));
  }

export interface TurnPageKey { createdAt: number; ord: number | null; id: string }

export interface TurnPageRequest {
  project: string;
  session: string;
  filter?: TurnFilter;
  /** The declared tool whose turns `filter: 'tool'` holds. */
  tool?: string;
  origins: OriginScope;
  originView?: OriginView;
  /** A turn to return alone. */
  turn?: string;
  order: Direction;
  /** The key a page starts after, or at when `inclusive`; null for the first page. */
  boundary: (TurnPageKey & { inclusive: boolean }) | null;
  limit: number;
}

/** One page of a session's top-level prompt rows in the live document, in turn order or by card time for the key turns. */
export async function turnPageRows(db: RelationalStore, request: TurnPageRequest): Promise<TurnPageRow[]> {
  const { origins, boundary } = request;
  const shape: Shape = { originView: request.originView ?? 'captured', filter: request.filter ?? 'all', origins: origins === 'user' || origins === 'all' ? origins : 'set', exact: request.turn !== undefined,
    order: request.order, boundary: boundary === null ? 'none' : boundary.inclusive ? 'from' : 'after' };
  const variant = VARIANTS.get(keyOf(shape));
  if (variant === undefined) throw new Error(`no turn page variant ${keyOf(shape)}`);
  return readSlotted(db, variant, {
    project: request.project, session: request.session, origins: typeof origins === 'string' ? null : JSON.stringify(origins),
    turn: request.turn ?? null, tool: request.tool ?? null, at: boundary?.createdAt ?? null, ord: boundary?.ord ?? null, afterId: boundary?.id ?? null, limit: request.limit,
  });
}
