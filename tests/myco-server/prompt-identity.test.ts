import { PARSERS } from '@myco-server-worker/ingest/parsers/registry.js';
import { catchUpPhase } from '@myco-server-worker/db/projections/catchup.js';
import { sha256HexOf, utf8 } from '@myco-server-worker/hash.js';
import { OWNER_ENV, asOwner } from './helpers/owner.js';
/**
 * What the Deployment records of a prompt's identity: how an ask named its prompt, the rows it wrote and names back,
 * and where a delivery says the context reached the agent.
 */
import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';
import { ingestEvent } from './helpers/capture.js';
import { composePromptContext, composeSessionContext, PROMPT_ANSWER_RETENTION_DAYS, prunePromptAnswers, type RecallLeaves } from '@myco-server-worker/core/recall.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import {
  children_listContextInjections as listContextInjections,
} from '@myco-server-worker/read/catalog/children.js';
import { readKpis } from '@myco-server-worker/db/insights/kpis.js';
import { spyOn } from 'bun:test';
import { sessionWriteAdmission } from '@myco-server-worker/ingest/projections.js';
import { tombstoneSession } from './helpers/session-deletion.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { RECEIPT_COLLISIONS_META_KEY } from '@myco-server-worker/db/schema.js';
import { failingStatement } from './helpers/store-faults.js';
import { applySchemaSteps } from './helpers/migrate.js';
import { sqliteD1, unmasked } from './helpers/d1.js';
import { blobPost, envelope, memberHeaders, publishFixtureDocuments, sqliteEnv, uuid } from './helpers/fixtures.js';
import { semanticRecall } from './helpers/semantic-recall.js';
import { schemaSqlite } from './helpers/schema-template.js';

const NOW = Date.now();
const SESSION = 'sess-identity';
const REBUILD_VERSION = 6;
const ON: RecallLeaves = { injection: { enabled: true, maxPerPrompt: 3 }, planNudge: false, instructionsAtSessionStart: true, instructionsAtSubagentStart: true, instructionsTemplate: '' };
const PROMPT = 'what did we settle on for the selector';

async function member() {
  const e = sqliteEnv();
  const issued = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, NOW);
  e.sqlite.run(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'proj_1', ?)`, [NOW]);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_1', 'a', 'built-in', 1, 0)`);
  e.sqlite.run(`INSERT OR REPLACE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', 'cortex', 1, 0, 'test')`);
  const ctx = { projectId: 'proj_1', machineId: 'machine_1', tokenId: issued.tokenId, bodyBytes: 10, now: NOW };
  return { e, token: issued.token, ctx };
}
const ask = (token: string, body: unknown) => new Request('https://s/context/prompt', { method: 'POST', headers: memberHeaders(token), body: JSON.stringify(body) });
const rows = (sqlite: Database, sql: string, ...params: unknown[]) => sqlite.query(sql).all(...(params as never[])) as Record<string, unknown>[];

describe('a context ask names its prompt', () => {
  it('records an older member\'s ask as legacy under the id it sent, and a v1 ask under its id or its reason', async () => {
    const { e, token } = await member();
    const legacy = await (await worker.fetch(ask(token, { sessionId: SESSION, promptId: uuid(1), text: PROMPT }), e.env)).json() as Record<string, unknown>;
    const named = await (await worker.fetch(ask(token, { sessionId: SESSION, promptId: uuid(2), identity: 1, at: NOW - 5, text: PROMPT }), e.env)).json() as Record<string, unknown>;
    const unnamed = await (await worker.fetch(ask(token, { sessionId: SESSION, scopeReason: 'absent_key', identity: 1, at: NOW - 3, text: PROMPT }), e.env)).json() as Record<string, unknown>;
    for (const answer of [legacy, named, unnamed]) expect(answer).toMatchObject({ persisted: true, answerId: expect.any(String) });
    expect(rows(e.sqlite, `SELECT id, prompt_id, scope_reason, ask_protocol, asked_at FROM prompt_context_answers ORDER BY created_at, rowid`)).toEqual([
      { id: legacy.answerId, prompt_id: uuid(1), scope_reason: null, ask_protocol: 'legacy', asked_at: null },
      { id: named.answerId, prompt_id: uuid(2), scope_reason: null, ask_protocol: 'v1', asked_at: NOW - 5 },
      { id: unnamed.answerId, prompt_id: null, scope_reason: 'absent_key', ask_protocol: 'v1', asked_at: NOW - 3 },
    ]);
  });

  it('refuses a v1 ask that names both a prompt and a reason, neither, no instant, or a reason it does not record', async () => {
    const { e, token } = await member();
    for (const body of [
      { sessionId: SESSION, promptId: uuid(1), scopeReason: 'absent_key', identity: 1, at: NOW, text: PROMPT },
      { sessionId: SESSION, identity: 1, at: NOW, text: PROMPT },
      { sessionId: SESSION, promptId: uuid(1), identity: 1, text: PROMPT },
      { sessionId: SESSION, scopeReason: 'legacy_member', identity: 1, at: NOW, text: PROMPT },
      { sessionId: SESSION, promptId: uuid(1), identity: 2, at: NOW, text: PROMPT },
    ]) {
      const answer = await (await worker.fetch(ask(token, body), e.env)).json() as Record<string, unknown>;
      expect({ body, code: answer.code }).toEqual({ body, code: 'parse' });
    }
    expect(rows(e.sqlite, `SELECT 1 FROM prompt_context_answers`)).toEqual([]);
  });

  it('writes nothing naming a session another machine holds', async () => {
    const { e, token } = await member();
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1', ?, 'machine_2', 'other', 1, 1)`, [SESSION]);
    const answer = await (await worker.fetch(ask(token, { sessionId: SESSION, promptId: uuid(1), identity: 1, at: NOW, text: PROMPT }), e.env)).json() as Record<string, unknown>;
    expect(answer).toMatchObject({ persisted: false, code: 'identity_mismatch' });
    expect(rows(e.sqlite, `SELECT 1 FROM prompt_context_answers`)).toEqual([]);
  });
});

describe('a session block for a session this machine may not write', () => {
  const start = (token: string) => new Request('https://s/context/session', { method: 'POST', headers: memberHeaders(token), body: JSON.stringify({ sessionId: SESSION, kind: 'start' }) });

  it('answers a deleted session\'s start with the refusal, and records no block', async () => {
    const { e, token, ctx } = await member();
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1', ?, 'machine_1', ?, 1, 1)`, [SESSION, ctx.tokenId]);
    await tombstoneSession(e.serverEnv, { projectId: 'proj_1' }, SESSION, 'mem_machine_1', NOW);
    const answer = await (await worker.fetch(start(token), e.env)).json() as Record<string, unknown>;
    expect(answer).toMatchObject({ persisted: false, code: 'session_tombstoned' });
    expect(rows(e.sqlite, `SELECT 1 FROM session_injections`)).toEqual([]);
  });

  it('answers a start for a session another machine holds with the refusal', async () => {
    const { e, token } = await member();
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1', ?, 'machine_2', 'other', 1, 1)`, [SESSION]);
    const answer = await (await worker.fetch(start(token), e.env)).json() as Record<string, unknown>;
    expect(answer).toMatchObject({ persisted: false, code: 'identity_mismatch' });
    expect(rows(e.sqlite, `SELECT 1 FROM session_injections`)).toEqual([]);
  });

  it('answers the refusal over the route when the session is deleted after the route admitted it', async () => {
    const { e, token, ctx } = await member();
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1', ?, 'machine_1', ?, 1, 1)`, [SESSION, ctx.tokenId]);
    // The repository binding is the route's first write after its read; the session is deleted the moment it lands.
    e.sqlite.run(`CREATE TRIGGER deleted_after_admission AFTER INSERT ON project_remotes BEGIN
      INSERT INTO session_tombstones (project_id, session_id, created_at, created_by) VALUES ('proj_1', '${SESSION}', 1, 'm'); END`);
    const res = await worker.fetch(new Request('https://s/context/session', { method: 'POST', headers: memberHeaders(token),
      body: JSON.stringify({ sessionId: SESSION, kind: 'start', remote: 'https://github.com/example/repo.git' }) }), e.env);
    expect(await res.json()).toMatchObject({ persisted: false, code: 'session_tombstoned' });
    expect(rows(e.sqlite, `SELECT 1 FROM session_injections`)).toEqual([]);
  });

  it('names the refusal, not a repeat, when the record\'s own write is held back', async () => {
    const { e, ctx } = await member();
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1', ?, 'machine_1', ?, 1, 1)`, [SESSION, ctx.tokenId]);
    const admission = sessionWriteAdmission({ projectId: 'proj_1', machineId: 'machine_1' }, SESSION);
    await tombstoneSession(e.serverEnv, { projectId: 'proj_1' }, SESSION, 'mem_machine_1', NOW);
    const block = await composeSessionContext(e.db, { projectId: 'proj_1' }, ON, true, { sessionId: SESSION, kind: 'start', now: NOW }, { admission });
    expect(block).toMatchObject({ context: '', parts: [], refusal: { classifier: 'session_tombstoned' } });
    expect(block.skipped).not.toContain('repeat');
  });
});

describe('the rows an answer names', () => {
  it('names the receipt it wrote and the answer it wrote, and no receipt when the selection wrote none', async () => {
    const { e } = await member();
    const db = e.db;
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) e.sqlite.run(`INSERT INTO spores (project_id, id, agent_id, observation_type, status, content, importance, created_at, embedded) VALUES ('proj_1', ?, 'agent_1', 'decision', 'active', ?, 5, 1, 0)`, [id, `selector fact ${id}`]);
    const compose = (promptId: string, text: string) => composePromptContext(db, { projectId: 'proj_1' }, ON, true,
      { sessionId: SESSION, admission: sessionWriteAdmission({ projectId: 'proj_1', machineId: 'machine_1' }, SESSION), text, now: NOW, promptId, scopeReason: null, askProtocol: 'v1', askedAt: NOW }, semanticRecall(db, { projectId: 'proj_1' }));
    const first = await compose(uuid(1), PROMPT);
    expect(rows(e.sqlite, `SELECT id, prompt_id FROM spore_injections`)).toEqual([{ id: first.receiptId, prompt_id: uuid(1) }]);
    expect(rows(e.sqlite, `SELECT id FROM prompt_context_answers`)).toEqual([{ id: first.answerId }]);
    // More spores than one prompt takes, so a later ask still selects some and reaches the receipt's rules.
    const repeat = await compose(uuid(2), PROMPT);
    expect({ receipt: repeat.receiptId, repeat: repeat.skipped.includes('spores:repeat') }).toEqual({ receipt: undefined, repeat: true });
    const reused = await compose(uuid(1), `${PROMPT} again`);
    expect({ receipt: reused.receiptId, duplicate: reused.skipped.includes('spores:duplicate_prompt') }).toEqual({ receipt: undefined, duplicate: true });
    expect(rows(e.sqlite, `SELECT COUNT(*) AS n FROM prompt_context_answers`)).toEqual([{ n: 3 }]);
  });
});

describe('a session that becomes unwritable while its answer is composed', () => {
  async function composeWhile(change: (m: Awaited<ReturnType<typeof member>>) => Promise<void>) {
    const m = await member();
    m.e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1', ?, 'machine_1', ?, 1, 1)`, [SESSION, m.ctx.tokenId]);
    for (const id of ['a', 'b', 'c']) m.e.sqlite.run(`INSERT INTO spores (project_id, id, agent_id, observation_type, status, content, importance, created_at, embedded) VALUES ('proj_1', ?, 'agent_1', 'decision', 'active', ?, 5, 1, 0)`, [id, `selector fact ${id}`]);
    const admission = sessionWriteAdmission({ projectId: 'proj_1', machineId: 'machine_1' }, SESSION);
    expect(await admission.refusal(m.e.db)).toBeNull();
    const semantic = await semanticRecall(m.e.db, { projectId: 'proj_1' })();
    const embedding = { ...semantic, provider: { ...semantic.provider, embed: async (text: string) => { const values = await semantic.provider.embed(text); await change(m); return values; } } };
    const answer = await composePromptContext(m.e.db, { projectId: 'proj_1' }, { ...ON, planNudge: true }, true,
      { sessionId: SESSION, admission, text: `${PROMPT}, and plan the next step`, now: NOW, promptId: uuid(1), scopeReason: null, askProtocol: 'v1', askedAt: NOW }, async () => embedding);
    const written = Object.fromEntries(['spore_injections', 'prompt_context_answers', 'session_injections'].map((table) => [table, rows(m.e.sqlite, `SELECT 1 FROM ${table} WHERE session_id = ?`, SESSION).length]));
    return { answer, written };
  }

  it('writes no receipt and no answer for a session deleted during the embedding, and names why', async () => {
    const { answer, written } = await composeWhile(async (m) => {
      await tombstoneSession(m.e.serverEnv, { projectId: 'proj_1' }, SESSION, 'mem_machine_1', NOW);
    });
    expect(written).toEqual({ spore_injections: 0, prompt_context_answers: 0, session_injections: 0 });
    expect(answer).toMatchObject({ context: '', parts: [], refusal: { classifier: 'session_tombstoned' } });
    expect(answer.skipped).toContain('spores:unwritable');
    expect({ receiptId: answer.receiptId, answerId: answer.answerId }).toEqual({ receiptId: undefined, answerId: undefined });
  });

  it('writes no receipt and no answer for a session another machine claimed during the embedding', async () => {
    const { answer, written } = await composeWhile(async (m) => {
      m.e.sqlite.run(`UPDATE sessions SET machine_id = 'machine_2' WHERE project_id = 'proj_1' AND session_id = ?`, [SESSION]);
    });
    expect(written).toEqual({ spore_injections: 0, prompt_context_answers: 0, session_injections: 0 });
    expect(answer).toMatchObject({ context: '', refusal: { classifier: 'identity_mismatch' } });
    expect(answer.skipped).toContain('spores:unwritable');
  });

  it('answers the refusal over the route when the session is deleted after the route admitted it', async () => {
    const { e, token, ctx } = await member();
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1', ?, 'machine_1', ?, 1, 1)`, [SESSION, ctx.tokenId]);
    // The plan nudge's record is the compose's first write; the session is deleted the moment it lands.
    e.sqlite.run(`CREATE TRIGGER deleted_mid_compose AFTER INSERT ON session_injections BEGIN
      INSERT INTO session_tombstones (project_id, session_id, created_at, created_by) VALUES (NEW.project_id, NEW.session_id, 1, 'm'); END`);
    const answer = await (await worker.fetch(ask(token, { sessionId: SESSION, promptId: uuid(1), identity: 1, at: NOW, text: 'let us write the implementation plan for the selector' }), e.env)).json() as Record<string, unknown>;
    expect(answer).toMatchObject({ persisted: false, code: 'session_tombstoned' });
    expect(rows(e.sqlite, `SELECT 1 FROM prompt_context_answers`)).toEqual([]);
  });

  it('writes the receipt, the answer and the session record for a session that stays writable', async () => {
    const { answer, written } = await composeWhile(async () => {});
    expect(written).toEqual({ spore_injections: 1, prompt_context_answers: 1, session_injections: 1 });
    expect(answer).toMatchObject({ receiptId: expect.any(String), answerId: expect.any(String) });
    expect(answer.refusal).toBeUndefined();
  });
});

describe('a delivery', () => {
  async function delivering() {
    const m = await member();
    m.e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1', ?, 'machine_1', ?, 1, 1)`, [SESSION, m.ctx.tokenId]);
    m.e.sqlite.run(`INSERT INTO spore_injections (project_id, session_id, id, prompt_id, ask_protocol, asked_at, prompt_hash, spore_ids, created_at) VALUES ('proj_1', ?, ?, ?, 'v1', 1, 'h', '[]', 1)`, [SESSION, uuid(10), uuid(1)]);
    m.e.sqlite.run(`INSERT INTO prompt_context_answers (project_id, session_id, id, prompt_id, ask_protocol, outcome, context_chars, parts, skipped, failures, selection, created_at) VALUES ('proj_1', ?, ?, ?, 'v1', 'served', 1, '[]', '[]', '[]', '{}', 1)`, [SESSION, uuid(11), uuid(1)]);
    const deliver = (n: number, payload: Record<string, unknown>, at = NOW - 10, sessionId = SESSION) =>
      ingestEvent(m.e.db, m.ctx, envelope({ eventId: uuid(100 + n), sessionId, kind: 'context.delivered', createdAt: at, payload }));
    const delivery = (table: string) => rows(m.e.sqlite, `SELECT delivered_at, delivered_prompt_id, delivered_scope_reason FROM ${table}`)[0];
    return { ...m, deliver, delivery };
  }

  it('marks the rows it names delivered to the prompt that carried them, at its own instant, once', async () => {
    const d = await delivering();
    expect(await d.deliver(1, { receiptId: uuid(10), answerId: uuid(11), renderedIn: uuid(2) })).toMatchObject({ persisted: true });
    expect(d.delivery('spore_injections')).toEqual({ delivered_at: NOW - 10, delivered_prompt_id: uuid(2), delivered_scope_reason: null });
    expect(d.delivery('prompt_context_answers')).toEqual({ delivered_at: NOW - 10, delivered_prompt_id: uuid(2), delivered_scope_reason: null });
    await d.deliver(2, { receiptId: uuid(10), renderedScopeReason: 'absent_key' }, NOW - 5);
    expect(d.delivery('spore_injections')).toEqual({ delivered_at: NOW - 10, delivered_prompt_id: uuid(2), delivered_scope_reason: null });
  });

  it('records a delivery to a prompt with no name as such, distinct from no delivery', async () => {
    const d = await delivering();
    await d.deliver(1, { answerId: uuid(11), renderedScopeReason: 'absent_key' });
    expect(d.delivery('prompt_context_answers')).toEqual({ delivered_at: NOW - 10, delivered_prompt_id: null, delivered_scope_reason: 'absent_key' });
    expect(d.delivery('spore_injections')).toEqual({ delivered_at: null, delivered_prompt_id: null, delivered_scope_reason: null });
  });

  it('names rows only in its own session, and is refused naming no row or both a prompt and a reason', async () => {
    const d = await delivering();
    await d.deliver(1, { receiptId: uuid(10), renderedIn: uuid(2) }, NOW - 10, 'another-session');
    expect(d.delivery('spore_injections')).toEqual({ delivered_at: null, delivered_prompt_id: null, delivered_scope_reason: null });
    expect(await d.deliver(2, { renderedIn: uuid(2) })).toMatchObject({ persisted: false, code: 'invalid_field' });
    expect(await d.deliver(3, { receiptId: uuid(10), renderedIn: uuid(2), renderedScopeReason: 'absent_key' })).toMatchObject({ persisted: false, code: 'invalid_field' });
  });
});

describe('what outlives the answers', () => {
  const DAY = 86_400_000;
  async function served(opts: { db?: (db: RelationalStore) => RelationalStore; text?: string; planNudge?: boolean; transcriptOnly?: boolean } = {}) {
    const m = await member();
    m.e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1', ?, 'machine_1', ?, 1, 1)`, [SESSION, m.ctx.tokenId]);
    for (const id of ['a', 'b', 'c']) m.e.sqlite.run(`INSERT INTO spores (project_id, id, agent_id, observation_type, status, content, importance, created_at, embedded) VALUES ('proj_1', ?, 'agent_1', 'decision', 'active', ?, 5, 1, 0)`, [id, `selector fact ${id}`]);
    const db = opts.db?.(m.e.db) ?? m.e.db;
    const answer = await composePromptContext(db, { projectId: 'proj_1' }, { ...ON, planNudge: opts.planNudge ?? false }, true,
      { sessionId: SESSION, admission: sessionWriteAdmission({ projectId: 'proj_1', machineId: 'machine_1' }, SESSION), text: opts.text ?? PROMPT, now: NOW, promptId: opts.transcriptOnly ? undefined : uuid(1), scopeReason: opts.transcriptOnly ? 'transcript_only' : null, askProtocol: 'v1', askedAt: NOW },
      semanticRecall(m.e.db, { projectId: 'proj_1' }));
    const deliver = (n: number, payload: Record<string, unknown>) =>
      ingestEvent(m.e.db, m.ctx, envelope({ eventId: uuid(300 + n), sessionId: SESSION, kind: 'context.delivered', createdAt: NOW, payload }));
    const sessionLevel = async () => (await listContextInjections(unmasked(m.e.db), { projectId: 'proj_1' }, SESSION)).rows
      .filter((row) => row.kind.startsWith('context:')).map(({ kind, delivery }) => ({ kind, delivery }));
    const prune = async () => {
      for (const table of ['prompt_context_answers', 'spore_injections', 'session_injections', 'session_prompts']) m.e.sqlite.run(`UPDATE ${table} SET created_at = created_at - ?`, [(PROMPT_ANSWER_RETENTION_DAYS + 1) * DAY]);
      return prunePromptAnswers(m.e.db, NOW - PROMPT_ANSWER_RETENTION_DAYS * DAY, 100);
    };
    // Prompts are measured from the session's live document catalog.
    const catalogPrompt = (promptId: string) => {
      m.e.sqlite.run(`INSERT INTO session_documents (project_id, session_id, state, generation, updated_at) VALUES ('proj_1', ?, 'live', 1, ?)
        ON CONFLICT (project_id, session_id) DO UPDATE SET state = 'live', generation = 1`, [SESSION, NOW]);
      m.e.sqlite.run(`INSERT INTO session_prompts (project_id, session_id, generation, prompt_id, turn_key, ord, origin, created_at) VALUES ('proj_1', ?, 1, ?, ?, 0, 'user', ?)`, [SESSION, promptId, promptId, NOW]);
    };
    return { ...m, answer, deliver, sessionLevel, prune, catalogPrompt };
  }

  async function nativeDelivery() {
    const s = await served({ transcriptOnly: true });
    const read = async (path: string) => {
      const response = await worker.fetch(await asOwner(s.e.db, path), { ...s.e.env, ...OWNER_ENV });
      expect(response.status).toBe(200);
      return response.json() as Promise<any>;
    };
    const path = `/api/projects/proj_1/sessions/${SESSION}`;
    const transcript = [
      ...['first', 'second'].map((messageId, i) => ({ type: 'user.message', timestamp: new Date(NOW - 1000 + i).toISOString(), data: { messageId, content: messageId } })),
      { type: 'assistant.message', data: { originatingMessageId: 'second', toolRequests: [{ toolCallId: 'native-call', name: 'view', arguments: {} }] } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n';
    const ship = async () => {
      const bytes = utf8(transcript), key = await sha256HexOf(bytes);
      expect(await (await worker.fetch(blobPost(s.token, key, bytes), s.e.env)).json()).toMatchObject({ stored: true });
      expect(await ingestEvent(s.e.db, s.ctx, envelope({ kind: 'transcript.segment', sessionId: SESSION,
        payload: { transcriptId: 'tx_' + '1'.repeat(32), baseOffset: 0, length: bytes.length, blob: key, agent: 'copilot' } }), s.e.serverEnv)).toMatchObject({ persisted: true });
    };
    const deliver = () => s.deliver(1, { receiptId: s.answer.receiptId, answerId: s.answer.answerId,
      renderedToolCallKey: 'native-call', renderedScopeReason: 'transcript_only' });
    const turns = async () => (await read(path + '/turns?origins=user&order=asc')).rows as { promptId: string }[];
    return { ...s, ship, deliver, turns, turn: (id: string) => read(path + '/turns/' + id),
      mark: async () => (await read('/api/work/now')).marks.sessions,
      kpis: async () => { const k = await readKpis(s.e.db, { window: null, now: NOW }); if (k.state !== 'ready') throw new Error('KPIs building'); return k.deliveries; } };
  }

  it('places rendered spores by their tool after transcript publication and moves the session heartbeat mark', async () => {
    const s = await nativeDelivery();
    await s.deliver();
    expect(await s.kpis()).toEqual({ placed: 0, unplaced: 1 });
    await s.ship();
    const mark = await s.mark();
    await publishFixtureDocuments(s.e.serverEnv, NOW);
    expect(await s.mark()).not.toBe(mark);
    const turns = await s.turns();
    expect((await s.turn(turns[1]!.promptId)).injection.sporeIds.sort()).toEqual(['a', 'b', 'c']);
    expect(await s.kpis()).toEqual({ placed: 1, unplaced: 0 });
  });

  it('updates a tool link when a rebuilt parser changes attribution and keeps an already resolved delivery', async () => {
    const s = await nativeDelivery();
    await s.deliver(); await s.ship();
    const parse = PARSERS.copilot.parse.bind(PARSERS.copilot);
    const prior = spyOn(PARSERS.copilot, 'parse').mockImplementation(input => parse({ ...input, lines: input.lines.map(line =>
      line.value.type === 'assistant.message' ? { ...line, value: { ...line.value, data: { originatingMessageId: 'first',
        toolRequests: [{ toolCallId: 'native-call', name: 'view', arguments: {} }] } } } : line) }));
    try { await publishFixtureDocuments(s.e.serverEnv, NOW); } finally { prior.mockRestore(); }
    const turns = await s.turns();
    s.e.sqlite.run('UPDATE transcript_publication SET parser_version=?', [REBUILD_VERSION - 1]);
    s.e.sqlite.run("UPDATE projection_catchup SET done=0,after_key='[]',frontier=NULL WHERE phase='publicationRebuildV6'");
    await catchUpPhase(s.e.db, 'publicationRebuildV6');
    await publishFixtureDocuments(s.e.serverEnv, NOW);
    const link = s.e.sqlite.query('SELECT prompt_id FROM tool_prompt_links').get();
    expect(link).toEqual({ prompt_id: turns[1]!.promptId });
    expect((await s.turn(turns[0]!.promptId)).injection.sporeIds.sort()).toEqual(['a', 'b', 'c']);
    expect(await s.kpis()).toEqual({ placed: 1, unplaced: 0 });
  });

  it('credits a prompt delivered only the plan nudge after its answer is pruned, from a member that names only the answer', async () => {
    const s = await served({ text: 'let us write the implementation plan for the selector', planNudge: true });
    expect(s.answer.parts.map((p) => p.kind)).toContain('plan-nudge');
    s.catalogPrompt(uuid(2));
    // The nudge alone: the receipt this answer carried is set aside, so only the nudge can credit the prompt.
    s.e.sqlite.run(`DELETE FROM spore_injections`);
    expect(await s.deliver(1, { answerId: s.answer.answerId, renderedIn: uuid(2) })).toMatchObject({ persisted: true });
    const present = async () => {
      const report = await readKpis(s.e.db, { window: null, now: NOW });
      if (report.state !== 'ready') throw new Error('KPI projection is building');
      return report.servedShare;
    };
    expect(await present()).toEqual({ value: 1, sampleSize: 1 });
    expect(await s.prune()).toBe(1);
    expect(rows(s.e.sqlite, `SELECT 1 FROM prompt_context_answers`)).toEqual([]);
    expect(await present()).toEqual({ value: 1, sampleSize: 1 });
  });

  it('credits a prompt the plan nudge was delivered to when the delivery arrives after its answer was pruned', async () => {
    const s = await served({ text: 'let us write the implementation plan for the selector', planNudge: true });
    expect(s.answer.sessionRecord).toBe('plan-nudge');
    s.catalogPrompt(uuid(2));
    s.e.sqlite.run(`DELETE FROM spore_injections`);
    expect(await s.prune()).toBe(1);
    // The member renders the cached answer long after: it reports the answer and the record it carried.
    expect(await s.deliver(1, { answerId: s.answer.answerId, sessionRecord: s.answer.sessionRecord, renderedIn: uuid(2) })).toMatchObject({ persisted: true });
    expect(rows(s.e.sqlite, `SELECT delivered_prompt_id, delivered_at IS NOT NULL AS delivered FROM session_injections WHERE kind = 'plan-nudge'`)).toEqual([{ delivered_prompt_id: uuid(2), delivered: 1 }]);
    const report = await readKpis(s.e.db, { window: null, now: NOW });
    if (report.state !== 'ready') throw new Error('KPI projection is building');
    expect(report.servedShare).toEqual({ value: 1, sampleSize: 1 });
  });

  it('lists one row for an answer and the receipt it carried, and the receipt alone once the answer is pruned', async () => {
    const s = await served();
    expect({ receipt: typeof s.answer.receiptId, answer: typeof s.answer.answerId }).toEqual({ receipt: 'string', answer: 'string' });
    expect(await s.sessionLevel()).toEqual([{ kind: `context:${s.answer.answerId}`, delivery: 'not_delivered' }]);
    await s.prune();
    expect(await s.sessionLevel()).toEqual([{ kind: `context:${s.answer.receiptId}`, delivery: 'not_delivered' }]);
  });

  it('lists the receipt of an answer whose write failed, and its delivery to a prompt with no name', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const answerWrite = { failures: () => 0 };
      const s = await served({ db: (db) => {
        const failed = failingStatement(db, 'context.promptAnswer', { error: () => new Error('answer store unavailable') });
        answerWrite.failures = failed.failures;
        return failed.store;
      } });
      expect(answerWrite.failures()).toBeGreaterThan(0);
      expect({ receipt: typeof s.answer.receiptId, answer: typeof s.answer.answerId }).toEqual({ receipt: 'string', answer: 'undefined' });
      expect(await s.sessionLevel()).toEqual([{ kind: `context:${s.answer.receiptId}`, delivery: 'not_delivered' }]);
      await s.deliver(1, { receiptId: s.answer.receiptId, renderedScopeReason: 'absent_key' });
      expect(await s.sessionLevel()).toEqual([{ kind: `context:${s.answer.receiptId}`, delivery: 'unnamed_prompt' }]);
    } finally { log.mockRestore(); }
  });
});

describe('deleting a session', () => {
  it('removes what was served to it, and leaves its spores naming no prompt of it', async () => {
    const { e, ctx } = await member();
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1', ?, 'machine_1', ?, 1, 1)`, [SESSION, ctx.tokenId]);
    e.sqlite.run(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,? AS prompt_id,? AS session_id,'e1' AS event_id,'user' AS origin,'h' AS content_hash,1 AS created_at,1 AS updated_at,'t' AS token_id,1 AS received_at)`, [uuid(1), SESSION]);
    e.sqlite.run(`INSERT INTO spores (project_id, id, agent_id, session_id, prompt_id, observation_type, status, content, importance, created_at, embedded) VALUES ('proj_1', 'kept', 'agent_1', ?, ?, 'decision', 'active', 'c', 5, 1, 0)`, [SESSION, uuid(1)]);
    e.sqlite.run(`INSERT INTO spore_injections (project_id, session_id, prompt_id, prompt_hash, spore_ids, created_at) VALUES ('proj_1', ?, ?, 'h', '[]', 1)`, [SESSION, uuid(1)]);
    e.sqlite.run(`INSERT INTO prompt_context_answers (project_id, session_id, id, prompt_id, outcome, context_chars, parts, skipped, failures, selection, created_at) VALUES ('proj_1', ?, 'a', ?, 'empty', 0, '[]', '[]', '[]', '{}', 1)`, [SESSION, uuid(1)]);
    e.sqlite.run(`INSERT INTO session_injections (project_id, session_id, kind, created_at) VALUES ('proj_1', ?, 'cortex', 1)`, [SESSION]);
    await tombstoneSession(e.serverEnv, { projectId: 'proj_1' }, SESSION, 'mem_machine_1', NOW);
    for (const table of ['spore_injections', 'prompt_context_answers', 'session_injections']) expect({ table, rows: rows(e.sqlite, `SELECT 1 FROM ${table}`).length }).toEqual({ table, rows: 0 });
    expect(rows(e.sqlite, `SELECT id, prompt_id FROM spores`)).toEqual([{ id: 'kept', prompt_id: null }]);
  });
});

describe('schema step 89', () => {
  it('keeps every receipt and answer as legacy under its prompt id, gives each receipt an id, and counts receipts it could not keep', async () => {
    const sqlite = new Database(':memory:');
    const db = sqliteD1(sqlite);
    await applySchemaSteps(db, SCHEMA_STEPS.filter((s) => s.version <= 88));
    sqlite.run(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'p', 0)`);
    sqlite.run(`INSERT INTO spore_injections (project_id, session_id, prompt_id, prompt_hash, spore_ids, created_at)
      VALUES ('proj_1', 's', 'p1', 'h1', '["a"]', 1), ('proj_1', 's', 'p1', 'h2', '["b"]', 2), ('proj_1', 's', 'p2', 'h3', '[]', 3)`);
    sqlite.run(`INSERT INTO prompt_context_answers (project_id, session_id, prompt_id, id, outcome, context_chars, parts, skipped, failures, selection, created_at)
      VALUES ('proj_1', 's', 'p1', 'a1', 'served', 1, '[]', '[]', '[]', '{}', 1), ('proj_1', 's', 'p1', 'a2', 'empty', 0, '[]', '[]', '[]', '{}', 2)`);
    await applySchemaSteps(db, SCHEMA_STEPS.filter((s) => s.version === 89));
    const receipts = rows(sqlite, `SELECT id, prompt_id, prompt_hash, spore_ids, ask_protocol, scope_reason FROM spore_injections ORDER BY created_at`);
    expect(receipts.map(({ id: _id, ...r }) => r)).toEqual([
      { prompt_id: 'p1', prompt_hash: 'h1', spore_ids: '["a"]', ask_protocol: 'legacy', scope_reason: null },
      { prompt_id: 'p2', prompt_hash: 'h3', spore_ids: '[]', ask_protocol: 'legacy', scope_reason: null },
    ]);
    for (const r of receipts) expect(r.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(rows(sqlite, `SELECT value FROM schema_meta WHERE key = ?`, RECEIPT_COLLISIONS_META_KEY)).toEqual([{ value: '1' }]);
    expect(rows(sqlite, `SELECT id, prompt_id, ask_protocol FROM prompt_context_answers ORDER BY created_at`)).toEqual([
      { id: 'a1', prompt_id: 'p1', ask_protocol: 'legacy' }, { id: 'a2', prompt_id: 'p1', ask_protocol: 'legacy' },
    ]);
  });

  it('holds one encoding of a prompt that has no name: no prompt id exactly when a reason, on both tables', async () => {
    const sqlite = schemaSqlite({ foreignKeys: false });
    sqlite.run(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'p', 0)`);
    const receipt = (n: number, promptId: string | null, reason: string | null) => sqlite.run(`INSERT INTO spore_injections (project_id, session_id, prompt_id, scope_reason, prompt_hash, spore_ids, created_at)
      VALUES ('proj_1', 's', ?, ?, ?, '[]', 1)`, [promptId, reason, `h${n}`]);
    const answer = (n: number, promptId: string | null, reason: string | null) => sqlite.run(`INSERT INTO prompt_context_answers (project_id, session_id, id, prompt_id, scope_reason, outcome, context_chars, parts, skipped, failures, selection, created_at)
      VALUES ('proj_1', 's', ?, ?, ?, 'empty', 0, '[]', '[]', '[]', '{}', 1)`, [`a${n}`, promptId, reason]);
    for (const write of [receipt, answer]) {
      expect(() => write(1, null, null)).toThrow(/CHECK constraint failed/);
      expect(() => write(2, 'p', 'absent_key')).toThrow(/CHECK constraint failed/);
      write(3, null, 'absent_key');
      write(4, null, 'absent_key');
      write(5, 'p', null);
    }
    expect(() => receipt(6, 'p', null)).toThrow(/UNIQUE constraint failed/);
    answer(6, 'p', null);
  });
});
