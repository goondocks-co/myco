import { pruneExpiredReservations } from '@myco-server-worker/db/context/reservations.js';
import { discardContextReceipt } from '@myco-server-worker/db/context/discard.js';
import { CONTEXT_RESERVATION_MS } from '@myco-server-worker/db/context/served-items.js';
/**
 * Prompt injection: the gates in order, the pool, the two rules the record's
 * primary key holds, and the reads over it.
 */
import { describe, expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { seededSqlite } from './helpers/d1.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { estimateTokens, INJECTION_BUDGET_TOKENS, INJECTION_MIN_ITEMS, selectSporesForPrompt, type InjectionLeaves } from '@myco-server-worker/core/injection.js';
import { sessionWriteAdmission } from '@myco-server-worker/ingest/projections.js';
import { type SporeInsert } from '@myco-server-worker/core/spores.js';
import { insertSpore } from '@myco-server-worker/db/spores/records.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import type { ProjectKey } from '@myco-server-worker/read/scope.js';
import { semanticRecall } from './helpers/semantic-recall.js';
import { composePromptContext } from '@myco-server-worker/core/recall.js';
import { promptNotes } from '@myco-server-worker/core/prompt-notes.js';
import { readDecisionState, recordDecision } from '@myco-server-worker/core/decision/decisions.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { settingsOperations } from '@myco-server-worker/core/settings-operations.js';
import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { callTool } from '@myco-server-worker/mcp/server.js';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { asCaller } from './helpers/capture.js';
import { issueMemberToken } from './helpers/member-token.js';
import { byMeaning, searchFixture } from './helpers/search-fixture.js';
import { catchUpPhase } from '@myco-server-worker/db/projections/catchup.js';
/** The admission a write by this rig's machine carries; a session no machine holds yet is writable. */
const admit = (projectId: string, sessionId: string) => sessionWriteAdmission({ projectId, machineId: 'machine_1' }, sessionId);

const SCOPE: ProjectKey = { projectId: 'proj_one' };
const OTHER: ProjectKey = { projectId: 'proj_two' };
const AGENT = 'agent_1';
const NOW = 1_700_000_000_000;
const SESSION = 'sess_1';
const PROMPT = 'what did we decide about the selector';

const ON: InjectionLeaves = { enabled: true, maxPerPrompt: 3 };

function store(): { db: RelationalStore; sqlite: Database } {
  const sqlite = seededSqlite();
  for (const p of [SCOPE.projectId, OTHER.projectId]) {
    sqlite.query(`INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)`).run(p, p, NOW);
  }
  sqlite.query(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES (?, 'a', 'built-in', 1, ?)`).run(AGENT, NOW);
  return { db: sqliteRelationalStore(sqlite), sqlite };
}

const spore = (id: string, over: Partial<SporeInsert> = {}): SporeInsert => ({
  id, agentId: AGENT, sessionId: null, observationType: 'gotcha',
  content: `content of ${id}`, context: null, filePath: null, tags: null,
  contentHash: null, properties: null, author: null, createdAt: NOW, ...over,
});

const select = (db: RelationalStore, over: Partial<{ leaves: InjectionLeaves; capabilityOn: boolean; scope: ProjectKey; promptId: string; promptHash: string; prompt: string; sessionId: string; now: number }> = {}) =>
  selectSporesForPrompt(db, over.scope ?? SCOPE, over.leaves ?? ON, over.capabilityOn ?? true, {
    sessionId: over.sessionId ?? SESSION,
    admission: admit((over.scope ?? SCOPE).projectId, over.sessionId ?? SESSION),
    promptId: over.promptId ?? 'p1',
    promptHash: over.promptHash ?? 'hash_1',
    prompt: over.prompt ?? PROMPT,
    now: over.now ?? NOW,
  }, semanticRecall(db, over.scope ?? SCOPE));

const rows = (sqlite: Database) => sqlite.query(`SELECT project_id, session_id, prompt_id, prompt_hash, spore_ids, plan_ids, created_at FROM spore_injections`).all() as Record<string, string | number>[];

describe('the gates, in order', () => {
  it('answers the shut gate with no spores and no rendered context', async () => {
    const { db } = store();
    const shut = await select(db, { capabilityOn: false, leaves: { enabled: false, maxPerPrompt: 0 }, prompt: 'hi' });
    expect([shut.skipped, shut.items, shut.context]).toEqual(['capability', [], '']);
  });
});

describe('the pool', () => {
  it('serves eligible spores in semantic rank order and never a retired one', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('old', { createdAt: NOW - 3_000 }));
    await insertSpore(db, SCOPE, spore('gone', { createdAt: NOW - 1_000, status: 'superseded' }));
    await insertSpore(db, SCOPE, spore('newest', { createdAt: NOW - 500 }));
    await insertSpore(db, SCOPE, spore('dropped', { createdAt: NOW - 400, status: 'obsolete' }));
    await insertSpore(db, SCOPE, spore('merged', { createdAt: NOW - 300, status: 'consolidated' }));

    const served = await select(db);
    expect(served.items.map((s) => s.id)).toEqual(['newest', 'old']);
    expect(served.skipped).toBeNull();
  });

  it('keeps the exclusion set to its own session', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('only'));
    await select(db, { sessionId: 'sess_a' });
    const other = await select(db, { sessionId: 'sess_b' });
    expect(other.items.map((s) => s.id)).toEqual(['only']);
  });
});

describe('what a session was served', () => {
  it('reoffers an undelivered selection after its reservation, and excludes it permanently once delivered', async () => {
    const { db, sqlite } = store();
    await insertSpore(db, SCOPE, spore('retryable'));
    const first = await select(db);
    expect(first.items.map(item => item.id)).toEqual(['retryable']);
    const retry = await select(db, { promptId: 'later', now: NOW + CONTEXT_RESERVATION_MS + 1 });
    expect(retry.items.map(item => item.id)).toEqual(['retryable']);
    await discardContextReceipt(db, { project: SCOPE.projectId, session: SESSION, receipt: first.receiptId!, now: NOW + CONTEXT_RESERVATION_MS + 2, machine: 'machine_1' });
    expect((await select(db, { promptId: 'contender', promptHash: 'contender', now: NOW + CONTEXT_RESERVATION_MS + 3 })).items).toEqual([]);
    sqlite.query(`UPDATE spore_injections SET delivered_at=?,delivered_prompt_id=prompt_id WHERE id=?`).run(NOW + CONTEXT_RESERVATION_MS + 2, retry.receiptId!);
    await insertSpore(db, SCOPE, spore('expired-only'));
    await select(db, { promptId: 'pending-prune', promptHash: 'pending-prune', now: NOW + CONTEXT_RESERVATION_MS + 3 });
    expect(await pruneExpiredReservations(db, NOW + 3 * CONTEXT_RESERVATION_MS, 100)).toBeGreaterThan(0);
    const afterDelivery = await select(db, { promptId: 'delivered', promptHash: 'delivered', now: NOW + 3 * CONTEXT_RESERVATION_MS });
    expect(afterDelivery.items.map(item => item.id)).toEqual(['expired-only']);
  });

  it('reoffers a discarded selection immediately and leaves its replacement reserved', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('discardable'));
    const first = await select(db);
    const discard = (receipt: string) => discardContextReceipt(db, { project: SCOPE.projectId, session: SESSION, receipt, now: NOW, machine: 'machine_1' });
    await discard(first.receiptId!);
    const retry = await select(db, { promptId: 'retry-after-discard', now: NOW + 1 });
    expect(retry.items.map(item => item.id)).toEqual(['discardable']);
    await discard(first.receiptId!);
    expect((await select(db, { promptId: 'contender', promptHash: 'contender', now: NOW + 2 })).items).toEqual([]);
  });

  it('admits overlapping parallel selections only once', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('contended'));
    const selected = await Promise.all(['one', 'two'].map(promptId => select(db, { promptId, promptHash: promptId })));
    expect(selected.flatMap(result => result.items.map(item => item.id))).toEqual(['contended']);
  });

  it('holds receipts written before the membership out of the pool while it is built, and after', async () => {
    const { db, sqlite } = store();
    for (const [id, at] of [['a', NOW - 1], ['b', NOW - 2], ['c', NOW - 3]] as const) await insertSpore(db, SCOPE, spore(id, { createdAt: at }));
    // A store upgraded with a receipt already served `a`: the receipt is held, its membership not yet built.
    sqlite.query(`INSERT INTO spore_injections (project_id, session_id, id, prompt_id, prompt_hash, spore_ids, plan_ids, created_at)
      VALUES (?, ?, 'before-upgrade', 'p0', 'h0', '["a"]', '[]', ?)`).run(SCOPE.projectId, SESSION, NOW - 10);
    sqlite.query(`DELETE FROM session_served_items`).run();
    sqlite.query(`UPDATE projection_catchup SET done = 0, after_key = '[]', frontier = NULL WHERE projection = 'session_served_items'`).run();
    const one: InjectionLeaves = { enabled: true, maxPerPrompt: 1 };
    expect((await select(db, { leaves: one, promptId: 'p1', promptHash: 'h1' })).items.map((s) => s.id)).toEqual(['b']);
    while (await catchUpPhase(db, 'servedItems') > 0) { /* pages until the receipts are walked */ }
    expect((await select(db, { leaves: one, promptId: 'p2', promptHash: 'h2' })).items.map((s) => s.id)).toEqual(['c']);
    expect((await select(db, { leaves: one, promptId: 'p3', promptHash: 'h3' })).skipped).toBe('empty');
  });
});

describe('the record', () => {
  it('does not burn a prompt hash when calibration leaves the block empty', async () => {
    const { db, sqlite } = store();
    await insertSpore(db, SCOPE, spore('new'));
    const semantic = await semanticRecall(db, SCOPE)();
    sqlite.exec('UPDATE embedding_receipts SET neighbor_mean = NULL, neighbor_std = NULL');
    const ask = () => selectSporesForPrompt(db, SCOPE, ON, true, {
      sessionId: SESSION, admission: admit(SCOPE.projectId, SESSION), promptId: 'new-prompt', promptHash: 'same', prompt: PROMPT, now: NOW,
    }, async () => semantic);
    expect((await ask()).skipped).toBe('too_few_calibrated');
    expect(rows(sqlite)).toEqual([]);
    sqlite.exec('UPDATE embedding_receipts SET neighbor_mean = 0.5, neighbor_std = 0.1');
    expect((await ask()).items.map(i => i.id)).toEqual(['new']);
  });

  it('keeps every read inside its Project', async () => {
    const { db } = store();
    await insertSpore(db, SCOPE, spore('a'));
    await select(db, { promptId: 'p1', promptHash: 'h1' });
    // A record written for one Project does not narrow another Project's pool.
    await insertSpore(db, OTHER, spore('a'));
    const served = await select(db, { scope: OTHER, promptId: 'p1', promptHash: 'h1' });
    expect(served.items.map((s) => s.id)).toEqual(['a']);
    // A vector index that answers another Project's vectors attaches nothing of theirs.
    await insertSpore(db, OTHER, spore('theirs'));
    const { provider, vectors } = await semanticRecall(db, OTHER)();
    const leaking = async () => ({ provider, vectors: { ...vectors, query: (asked: Parameters<typeof vectors.query>[0], options: Parameters<typeof vectors.query>[1]) => vectors.query({ ...asked, projectId: OTHER.projectId }, options) } });
    expect(await selectSporesForPrompt(db, SCOPE, ON, true, { sessionId: 's2', admission: admit(SCOPE.projectId, 's2'), promptId: 'p2', promptHash: 'h2', prompt: PROMPT, now: NOW }, leaking)).toMatchObject({ items: [], context: '' });
  });
});

describe('plan selection', () => {
  it('keeps selected spores when plan-vector statistics fail and records the degradation', async () => {
    const { db, sqlite } = store();
    await insertSpore(db, SCOPE, spore('remember', { content: 'Keep pending transcript batches until their delivery receipt arrives' }));
    for (const key of ['capture', 'billing', 'design', 'release', 'logs']) {
      sqlite.query(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, title, content, content_hash, status, created_at, updated_at, token_id, received_at)
        VALUES (?, ?, 'history', ?, 'machine', ?, ?, ?, 'active', ?, ?, 'fixture', ?)`).run(SCOPE.projectId, key, key, key, key, key, NOW, NOW, NOW);
    }
    const semantic = await semanticRecall(db, SCOPE)();
    const receipts = new Map((sqlite.query("SELECT id, record_id FROM embedding_receipts WHERE type = 'plan'").all() as Array<{ id: string; record_id: string }>).map(r => [r.id, r.record_id]));
    const query = semantic.vectors.query;
    semantic.vectors.query = async (partition, options) => (await query(partition, options)).map(h =>
      receipts.has(h.id) ? { ...h, score: receipts.get(h.id) === 'capture' ? 0.85 : 0.1 } : h);
    const get = spyOn(semantic.vectors, 'get').mockRejectedValue(new Error('plan vector service unavailable'));
    try {
      const answer = await selectSporesForPrompt(db, SCOPE, ON, true, { sessionId: SESSION, admission: admit(SCOPE.projectId, SESSION), promptId: 'degraded', promptHash: 'degraded', prompt: PROMPT, now: NOW }, async () => semantic);
      expect(answer.items.map(i => i.id)).toEqual(['remember']);
      expect(answer.counts).toMatchObject({ sporeRelevant: 1, sporeHydrated: 1, planCalibrationFailed: 1, planCalibration: 'insufficient', planCalibrated: 0, planRelevant: 0, budgetKept: 1 });
      expect(JSON.parse(rows(sqlite)[0]!.spore_ids as string)).toEqual(['remember']);
      expect(JSON.parse(rows(sqlite)[0]!.plan_ids as string)).toEqual([]);
    } finally { get.mockRestore(); sqlite.close(); }
  });
});

describe('the rendered context', () => {
  /**
   * The record names what the block rendered, not what the selector picked.
   *
   * A record naming more than the agent saw counts an observation as served
   * that never reached it, and the session-wide exclusion set then withholds it
   * from every later prompt of the session.
   */
  it('stops at the budget, and records exactly the items it rendered', async () => {
    const { db, sqlite } = store();
    const long = 'x'.repeat(INJECTION_BUDGET_TOKENS * 4);
    for (let i = 0; i < 10; i += 1) await insertSpore(db, SCOPE, spore(`sp${i}`, { content: long, createdAt: NOW - i }));
    const served = await select(db, { leaves: { enabled: true, maxPerPrompt: 10 } });
    expect(served.items.length).toBeGreaterThanOrEqual(INJECTION_MIN_ITEMS);
    const lines = served.context.split('\n- ').length - 1;
    expect(lines).toBe(served.items.length);
    expect(estimateTokens(served.context)).toBeLessThanOrEqual(INJECTION_BUDGET_TOKENS);
    expect(JSON.parse(rows(sqlite)[0]!.spore_ids as string)).toEqual(served.items.map((i) => i.id));
  });
});

/** A server where search finds eight notes and a plan, today's rule takes the nearest, and Jev finds each as likely to help as `likely` says of its line. */
async function judging(likely: Record<string, number>, options: { key?: boolean; reply?: 'late' | 'refused' | 'late refusal'; slowServer?: boolean; clef?: boolean } = {}) {
  const f = searchFixture(), scope = { projectId: 'search-a' }, at = 4_000_000_000_000;
  const near = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`note-${i}`, 0.95 - i * 0.05]));
  for (const id of Object.keys(near)) f.spore(id, `The outbox lease, part ${id}`, { agent_line: id });
  await f.blob('b', 'Renew the outbox lease by hand');
  f.spilledPlan('the-plan', 'b', { over: { title: 'the-plan' } });
  await f.index();
  f.session('driven', { started_at: 1 });
  f.session('started', { started_at: 1, launch_parent_session_id: 'driven' });
  f.session('unknown', {});
  const answers = Promise.withResolvers<void>(), after: Promise<void>[] = [];
  const asked: string[][] = [], bodies = new Map<string, string>(), byClef: unknown[] = [];
  const env = { ...await byMeaning(f, near), wrappingKey: wrappingKeyFromText(async () => btoa('7'.repeat(32)), 'test'),
    ...(options.clef ? { includedDecisionModel: async (request: unknown) => { byClef.push(request); return {}; } } : {}),
    afterResponse: (work: () => Promise<void>) => { after.push(work()); },
    outbound: async (_url: unknown, init: RequestInit) => {
      const { state, questions } = JSON.parse(String(init.body)) as { state: { notes: { line: string; body: string }[] }; questions: object };
      asked.push(state.notes.map(({ line }) => line));
      for (const { line, body } of state.notes) bodies.set(line, body);
      if (options.slowServer) await Bun.sleep(1_600);
      if (options.reply?.startsWith('late')) await answers.promise;
      if (options.reply === 'refused' || options.reply === 'late refusal') return new Response('', { status: 500 });
      return Response.json({ model: 'jev-1.16.0', usage: { input_tokens: 1 }, answers: Object.fromEntries(Object.keys(questions).map((id, i) => [id, { type: 'noul', noul: likely[state.notes[i]!.line] ?? 0.1 }])) });
    } } as unknown as ServerEnv;
  if (options.slowServer) {
    // Only the choice by distance looks plans up without a least score, and here that takes longer than a prompt waits on a quick server.
    const { query } = env.vectors!;
    env.vectors!.query = async (partition, asked) => { if (asked.filters?.type === 'plan' && asked.minScore === undefined) await Bun.sleep(1_350); return query(partition, asked); };
  }
  if (options.key !== false) await deploymentSecretStore(f.db, env.wrappingKey).put('typesafe', 'typesafe-test-key-0123456789abcdefghijkl', 'test', at);
  const semantic = async () => ({ provider: (await env.embeddingProvider!())!, vectors: env.vectors! });
  let prompts = 0;
  /** What the hook gives one prompt of a session: the notes named in the block, in order. */
  const prompt = async (sessionId: string, text = `renew the outbox lease ${prompts + 1}`) => {
    prompts += 1;
    const kept: Promise<void>[] = [];
    const { parts, skipped } = await composePromptContext(f.db, scope, { injection: ON, planNudge: false } as Parameters<typeof composePromptContext>[2], true,
      { sessionId, text, promptId: `p${prompts}`, now: at, admission: sessionWriteAdmission({ ...scope, machineId: 'm' }, sessionId) }, semantic, undefined, undefined,
      promptNotes(env, scope, (record, now) => { kept.push(recordDecision(env, scope, record, now)); }));
    await Promise.all(kept);
    return { given: parts.flatMap((part) => part.kind === 'spores' ? [...part.sporeIds, ...part.planIds] : []), skipped };
  };
  const preview = async () => {
    const { tokenId } = await issueMemberToken(f.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, at);
    return (await callTool(asCaller(env, { kind: 'member', memberId: 'mem_machine_1', machineId: 'machine_1', tokenId }, { ...scope, now: at }), 'myco_cortex', { op: 'prompt_preview', prompt: 'renew the outbox lease' })).result as any;
  };
  /** Lets a late model answer, once the prompt has gone on without it. */
  const answerNow = async () => { answers.resolve(); await Promise.all(after); };
  return { ...f, env, at, asked, answerNow, bodies, byClef, prompt, preview, decisions: async () => (await settingsOperations.decisions({ env: { ...env, memberId: 'mem_machine_1' }, memberId: 'mem_machine_1', now: at } as Parameters<typeof settingsOperations.decisions>[0], { use: 'prompt_notes', before: null })).decisions };
}

describe('a decision model chooses where a person drives', () => {
  it('attaches the two likeliest and nothing else, never one the session was given, keeps what it judged, and previews the same', async () => {
    const s = await judging({ 'note-6': 0.9, 'the-plan': 0.8, 'note-4': 0.72, 'note-1': 0.69 });
    const preview = await s.preview();
    expect(await s.decisions()).toEqual([]);
    const first = await s.prompt('driven');
    expect(first.given).toEqual(['note-6', 'the-plan']);
    // A plan is judged by how its text opens, also where that text is stored apart.
    expect(s.bodies.get('the-plan')).toBe('Renew the outbox lease by hand');
    expect(preview).toMatchObject({ chosen_by: 'decision_model', attached: [{ id: 'note-6' }, { id: 'the-plan' }], judged: [{ id: 'note-6', likely: 0.9, attached: true }, { id: 'the-plan', attached: true }, { id: 'note-4', likely: 0.72, attached: false }, ...Array(6).fill({ attached: false })] });
    expect((await s.prompt('driven')).given).toEqual(['note-4']);
    expect(s.asked.at(-1)).not.toContain('note-6');
    expect(await s.prompt('driven')).toMatchObject({ given: [], skipped: expect.arrayContaining(['spores:none_likely']) });
    s.sqlite.run(`INSERT INTO session_documents(project_id,session_id,state,generation,updated_at) VALUES('search-a','driven','live',1,1)`);
    for (const id of ['p1', 'p2', 'p3']) s.sqlite.run(`INSERT INTO session_prompts(project_id,session_id,generation,prompt_id,turn_key,ord,origin,created_at,preview,thread_label) VALUES('search-a','driven',1,?1,?1,1,'user',1,'opening of '||?1,'main')`, [id]);
    expect((await s.decisions()).map(({ acted, about, items }) => [about.text, about.turn, acted, items.filter(({ attached }) => attached).map(({ id }) => id)]).sort()).toEqual([
      ['opening of p1', { session: 'driven', prompt: 'p1' }, true, ['note-6', 'the-plan']],
      ['opening of p2', { session: 'driven', prompt: 'p2' }, true, ['note-4']],
      ['opening of p3', { session: 'driven', prompt: 'p3' }, false, []]]);
    // A deleted session leaves nothing to read or open.
    s.sqlite.run(`INSERT INTO session_tombstones(project_id,session_id,created_at,created_by) VALUES('search-a','driven',1,'owner')`);
    expect((await s.decisions()).map((made) => made.about)).toEqual(Array(3).fill({ spore: null, text: null }));
  });

  it('chooses on a slow server too, where the choice by distance takes long as well', async () => {
    const s = await judging({ 'note-6': 0.9 }, { slowServer: true });
    expect((await s.prompt('driven')).given).toEqual(['note-6']);
  });

  it('leaves the choice by distance to a session another session started, one whose start is not stored, and a server where Jev does not answer in time', async () => {
    const byDistance = (await (await judging({}, { key: false })).prompt('driven')).given;
    expect(byDistance.length).toBeGreaterThan(0);
    const s = await judging({ 'note-6': 0.9 });
    expect([(await s.prompt('started')).given, (await s.prompt('unknown')).given, s.asked]).toEqual([byDistance, byDistance, []]);
    // Words a search refuses leave Jev nothing to judge.
    expect([(await s.prompt('driven', '!!!! ???? !!!! ????')).given, s.asked]).toEqual([byDistance, []]);
    const refused = await judging({ 'note-6': 0.9 }, { reply: 'refused' });
    expect([(await refused.prompt('driven')).given, refused.asked.length]).toEqual([byDistance, 1]);
    const late = await judging({ 'note-6': 0.9 }, { reply: 'late' });
    expect([(await late.prompt('driven')).given, late.asked.length, await late.decisions()]).toEqual([byDistance, 1, []]);
    // Too late for a prompt is no fault: the same model still answers searches and saved notes.
    await late.answerNow();
    expect((await readDecisionState(late.env, late.at)).answering).toBe('jev');
    // One that fails in the end is held, so the next prompt does not wait for it.
    const down = await judging({ 'note-6': 0.9 }, { reply: 'late refusal' });
    await down.prompt('driven');
    await down.answerNow();
    await down.prompt('driven');
    expect(down.asked.length).toBe(1);
    const clef = await judging({}, { key: false, clef: true });
    clef.sqlite.run(`INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('decisions.prompt_notes','true',1,'owner')`);
    expect([(await clef.prompt('driven')).given, clef.byClef]).toEqual([byDistance, []]);
  });
});
