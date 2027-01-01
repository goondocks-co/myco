import type { BlobStore, RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { ingestEvent } from './capture.js';
import { publishDocuments } from './capture.js';
import { PROMPT_ORIGINS } from '@myco-server-worker/ingest/kinds.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { documentTurnDetail } from '@myco-server-worker/content/session-turns.js';
import { listCatalogTurns } from '@myco-server-worker/read/document-catalog.js';
import { handleSessions } from '@myco-server-worker/mcp/tools/sessions.js';
import { ownProject } from '@myco-server-worker/read/related.js';
import { SessionDocument } from '@myco-server-worker/content/session-pages.js';
import { captureTranscriptIn } from './document-stores.js';
import { envelope, readFixtureRecords, recordingLimiter, uuid } from './fixtures.js';
import { issueMemberToken } from './member-token.js';

type Event = [kind: string, payload: Record<string, unknown>, createdAt?: number];

/** The hour before the wall clock: capture time for every fixture event, so a publication pass at the wall clock finds transcripts idle. */
const CAPTURED = Date.now() - 3_600_000;
const SPILLED = 'z'.repeat(261_850);
const prompt = (n: number, extra: Record<string, unknown> = {}): Event => ['prompt', { promptId: uuid(n), text: `turn ${n}`, origin: 'user', ...extra }];
const tool = (n: number, turn: number, toolName: string, input: unknown, extra: Record<string, unknown> = {}, at?: number): Event => ['tool.use', { toolCallId: uuid(n), promptId: uuid(turn), toolName, input, success: true, ...extra }, at];
const failure = (n: number, turn: number, toolName: string, input: unknown): Event => ['tool.failure', { toolCallId: uuid(n), promptId: uuid(turn), toolName, input, success: false, errorMessage: 'refused' }];
const answer = (result: unknown) => JSON.stringify({ result });
const search = (query: string) => ({ query, mode: 'semantic', type: 'spore', limit: 3 });
const hits = [{ id: 'spore-a', type: 'spore' }, { id: 'spore-b', type: 'spore' }];

/**
 * Each fixture session, as the publication passes it is captured in: every pass's events are ingested, then published
 * to quiescence before the next pass.
 */
const SESSIONS: Record<string, Event[][]> = {
  activity: [[prompt(100), tool(101, 100, 'mcp__myco__myco_search', search('captured'), { mycoResult: { modeAnswered: 'fts', fallbackReason: 'history', hits } }),
    tool(102, 100, 'mcp__myco__myco_search', search('output'), { output: answer({ mode: 'semantic', fallback_reason: null, hits }) }),
    tool(103, 100, 'mcp__myco__myco_spores', { op: 'get', id: 'spore-a' }, { mycoResult: { id: 'spore-a' } }),
    tool(104, 100, 'mcp__myco__myco_plans', { op: 'get', id: 'plan-a' }, { output: answer({ id: 'plan-a', content: 'held' }) }),
    tool(105, 100, 'Edit', { file_path: 'src/edited.ts', old_string: 'a', new_string: 'b' }), tool(106, 100, 'Read', { file_path: 'src/named.ts' }), failure(107, 100, 'Bash', { command: 'false' })]],
  overflow: [[prompt(200), ...Array.from({ length: 20 }, (_, i) => tool(201 + i, 200, 'mcp__myco__myco_search', search(`query ${i}`), { output: answer({ mode: 'fts', fallback_reason: null, hits }) }))]],
  'late-failure': [[prompt(300), tool(301, 300, 'Write', { file_path: 'src/late.ts', content: SPILLED })], [failure(301, 300, 'Write', { file_path: 'src/late.ts', content: 'q' })]],
  'early-failure': [[prompt(400), failure(401, 400, 'Write', { file_path: 'src/early.ts', content: 'q' })], [tool(401, 400, 'Write', { file_path: 'src/early.ts', content: SPILLED })]],
  owners: [[prompt(500), tool(501, 500, 'mcp__myco__myco_search', search('owner'), { mycoResult: { modeAnswered: 'fts', fallbackReason: null, hits } }),
    prompt(502, { parentPromptId: uuid(503) }), tool(504, 503, 'Edit', { file_path: 'src/owner.ts', old_string: 'a', new_string: 'b' })], [prompt(503)]],
  'outcome-first': [[prompt(600), ['tool.use', { toolCallId: uuid(601), promptId: uuid(600), toolName: 'unknown', input: {}, output: 'read', success: true }, 2_000]],
    [tool(601, 600, 'Read', { file_path: 'src/outcome.ts' }, {}, 1_500)]],
};

const transcript = (id: string, name: string, input: unknown, result: unknown) => [
  { type: 'assistant', uuid: id, message: { content: [{ type: 'tool_use', id, name, input }] } },
  { type: 'user', uuid: `result-${id}`, message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: answer(result) }] }] } },
];
const TRANSCRIPT = [{ type: 'user', uuid: 'person', promptId: 'transcript-turn', message: { content: 'Recall the memory' } },
  ...transcript('recall', 'mcp__myco__myco_search', search('transcript'), { mode: 'fts', fallback_reason: null, hits }),
  ...transcript('open', 'mcp__myco__myco_spores', { op: 'get', id: 'spore-a' }, { id: 'spore-a' }),
  { type: 'assistant', uuid: 'reply', message: { content: [{ type: 'text', text: 'Recalled' }] } },
].map(row => JSON.stringify({ ...row, timestamp: new Date(CAPTURED).toISOString() })).join('\n') + '\n';

const FIXTURE_SESSIONS = [...Object.keys(SESSIONS), 'transcript'];

/** A Deployment environment over one store and its objects. */
export const storeEnv = (db: RelationalStore, blobs: BlobStore): ServerEnv => ({ ...serverEnvFromBindings({ MYCO_DB: db, BUCKET: blobs, SOURCE_LIMIT: recordingLimiter(), TOKEN_LIMIT: recordingLimiter() } as never), blobs });

async function publishAll(env: ServerEnv): Promise<void> {
  for (let pass = 0; pass < 20; pass++) if (!(await publishDocuments(env, Date.now(), { calls: 500, deadline: Date.now() + 60_000, clock: Date.now })).more) return;
  throw new Error('fixture publication did not finish');
}

/** Captures every fixture session into `projectId` through the member ingest and transcript writers and publishes it. */
export async function publishTurnStatisticsFixtures(db: RelationalStore, blobs: BlobStore, projectId = 'project', wrappingKey?: ServerEnv['wrappingKey']): Promise<ServerEnv> {
  await ensureMember(db, 'member', CAPTURED, 'member');
  const issued = await issueMemberToken(db, { memberId: 'member', machineId: 'machine' }, CAPTURED);
  const ctx = { projectId, machineId: 'machine', tokenId: issued.tokenId, bodyBytes: 1, now: CAPTURED };
  const env = storeEnv(db, blobs);
  if (wrappingKey !== undefined) env.wrappingKey = wrappingKey;
  let event = 10_000, at = 0;
  const ingest = async (sessionId: string, [kind, payload, createdAt]: Event, at: number) => {
    const result = await ingestEvent(db, ctx, envelope({ eventId: uuid(event++), sessionId, kind, payload, createdAt: createdAt ?? at }), env);
    if (!result.persisted) throw new Error(`fixture capture refused: ${JSON.stringify(result)}`);
  };
  for (const sessionId of FIXTURE_SESSIONS) await ingest(sessionId, ['session.start', { agent: 'claude-code', startedAt: 900 }], 900);
  for (const [sessionId, passes] of Object.entries(SESSIONS)) for (const [index, events] of passes.entries()) {
    if (index === 0) at = 1_000;
    for (const one of events) await ingest(sessionId, one, at += 100);
    await publishAll(env);
  }
  await captureTranscriptIn(env, { projectId, session: 'transcript', transcript: `tx_${'7'.repeat(32)}`, text: TRANSCRIPT, now: CAPTURED, baseOffset: 0, agent: 'claude-code' });
  await publishAll(env);
  return env;
}

/** Each compared table and the columns naming one of its rows within a session. */
const COMPARED_ROWS: Record<string, string[]> = { session_turn_entries: ['owner', 'kind', 'name'], session_turn_totals: ['owner'], session_prompts: ['prompt_id'],
  session_pages: ['owner', 'page'], session_paths: ['path'], session_edit_paths: ['path'], session_path_build: ['path'], myco_tool_calls: ['tool_call_id'] };

type View = Record<string, Record<string, unknown>>;

/** A reader's answer with each page revision cut to its session, generation and chunk: the object holder a restore writes is its own. */
const readerAnswer = (answer: unknown): unknown => JSON.parse(JSON.stringify(answer, (key, value: unknown) =>
  key === 'revision' && typeof value === 'string' && value.startsWith('doc:') ? value.slice(0, value.lastIndexOf(':')) : value));

/**
 * Every compared row at each session's live generation, keyed `table` then `session|key`, without the generation; each spilled
 * tool input as its document reads it; and what the turn readers answer for each session: every prompt's turn detail,
 * the turn list with its rollups, and `myco_sessions` get. `now` is the read time the session tool judges activity by.
 */
export async function turnStatisticsView(env: ServerEnv, projectId: string, now: number): Promise<View> {
  const view: View = {};
  for (const [table, key] of Object.entries(COMPARED_ROWS)) {
    const { results } = await env.db.prepare(`SELECT t.* FROM ${table} t JOIN session_documents d USING (project_id, session_id, generation) WHERE t.project_id = ?`).bind(projectId).all<Record<string, unknown>>();
    view[table] = Object.fromEntries(results.map(({ project_id: _p, generation: _g, ...row }) => [[row.session_id, ...key.map(column => row[column])].join('|'), row]));
  }
  const scope = { projectId }, reader = { db: env.db, key: scope, readable: ownProject(scope), now, grant: false, content: env, family: async () => 'not_found' as const };
  view.turn_detail = {}; view.turn_list = {}; view.myco_sessions = {}; view.tool_inputs = {};
  for (const session of FIXTURE_SESSIONS) {
    const doc = await SessionDocument.open(env, projectId, session);
    for (const record of await readFixtureRecords(env, projectId, session)) if (record.k === 'tool' && record.bodies?.input !== undefined) view.tool_inputs[`${session}|${record.id}`] = await doc!.body(record, 'input');
    view.turn_list[session] = readerAnswer((await listCatalogTurns(env.db, scope, session, { origins: PROMPT_ORIGINS, limit: 100 })).rows);
    view.myco_sessions[session] = readerAnswer(await handleSessions({ op: 'get', id: session, limit: 100 }, reader));
  }
  for (const key of Object.keys(view.session_prompts!)) view.turn_detail[key] = readerAnswer(await documentTurnDetail(env, scope, ...key.split('|') as [string, string]));
  return view;
}

const decoded = (value: unknown): unknown => { try { return typeof value === 'string' && /^[[{]/.test(value) ? JSON.parse(value) as unknown : value; } catch { return value; } };

/**
 * Each place `restored` differs from `source`, by row and field: `path: lost` or `path: added` for a row or value one
 * side lacks, `path: n → m items` for a list of another length, and `path: source → restored` for any other value. A
 * column holding JSON is compared field by field.
 */
export function viewDifferences(source: unknown, restored: unknown, path = ''): string[] {
  const a = decoded(source), b = decoded(restored);
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (a === undefined || b === undefined) return [`${path}: ${a === undefined ? 'added' : 'lost'}`];
  if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) return [`${path}: ${a.length} → ${b.length} items`];
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return [`${path}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`];
  const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].flatMap(key => viewDifferences(x[key], y[key], path === '' ? key : `${path}.${key}`));
}
