import { expect, it } from 'bun:test';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { issueExternalGrant } from '@myco-server-worker/auth/grants.js';
import { settingsOperations } from '@myco-server-worker/core/settings-operations.js';
import { pruneRunHours } from '@myco-server-worker/db/runs/hour-retention.js';
import type { PreparedDecision } from '@myco-server-worker/core/decision/questions.js';
import { indexPlanSections } from '@myco-server-worker/core/search-index.js';
import { vectorId, vectorMatches } from '@myco-server-worker/core/embedding/vectors.js';
import { callTool } from '@myco-server-worker/mcp/server.js';
import { type embedding_EmbeddingSource as EmbeddingSource } from '@myco-server-worker/read/catalog/embedding.js';
import { asCaller } from './helpers/capture.js';
import { issueMemberToken } from './helpers/member-token.js';
import { searchAcross, searchDeployment, searchFixture } from './helpers/search-fixture.js';

const NOW = 4_000_000_000_000;
const SCOPE = { projectId: 'search-a' };

/** A Deployment whose provider finds each spore named in `scores` at that similarity by meaning, whatever is asked, and nothing else. */
async function byMeaning(f: ReturnType<typeof searchFixture>, scores: Record<string, number>) {
  const partition = { ...SCOPE, modelKey: 'placed-fixture' };
  const sources = (await f.db.prepare(`SELECT * FROM embedding_sources WHERE project_id = ? AND type = 'spore'`).bind(SCOPE.projectId).all<EmbeddingSource>()).results;
  const scored = await Promise.all(sources.filter((source) => source.record_id in scores).map(async (source) => {
    const id = await vectorId(partition, source.type, source.record_id, source.revision);
    await f.db.prepare(`INSERT INTO embedding_receipts(project_id, model_key, id, type, record_id, revision, ready, updated_at, neighbor_mean, neighbor_std)
      VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0.5, 0.1)`).bind(SCOPE.projectId, partition.modelKey, id, source.type, source.record_id, source.revision).run();
    return { id, source, score: scores[source.record_id]! };
  }));
  const semantic = {
    provider: { modelKey: partition.modelKey, embed: async () => [1, 0] },
    vectors: {
      query: async (_asked: unknown, options: { topK: number; minScore?: number; filters?: Parameters<typeof vectorMatches>[1] }) => scored
        .filter((s) => vectorMatches(s.source, options.filters) && s.score >= (options.minScore ?? -1)).sort((a, b) => b.score - a.score).slice(0, options.topK).map(({ id, score }) => ({ id, score })),
      get: async () => [], upsert: async () => { throw new Error('read-only'); }, delete: async () => { throw new Error('read-only'); },
    },
  };
  const env = { ...f.serverEnv, vectors: semantic.vectors, embeddingProvider: async () => semantic.provider } as unknown as ServerEnv;
  return env;
}

it('combines ranks on both lists, then pages through one-sided hits and conversations, for the caller who asked alone', async () => {
  const f = searchFixture();
  try {
    f.spore('both', 'An outbox lease expires');
    f.spore('a-words', 'Renewal', { agent_line: 'Renew the outbox lease' });
    f.spore('z-meaning', 'Retry queues back up under load');
    f.card('ps', 'turn-1', 'Renewed the outbox lease by hand');
    const env = await byMeaning(f, { 'z-meaning': 0.9, both: 0.8 });
    const { tokenId } = await issueMemberToken(f.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, NOW);
    const ask = async (caller: Parameters<typeof asCaller>[1], args = {}) => (await callTool(asCaller(env, caller, { ...SCOPE, now: NOW }), 'myco_search', { query: 'outbox lease', ...args })).result as any;
    const answer = await ask({ kind: 'member', memberId: 'mem_machine_1', machineId: 'machine_1', tokenId }, { limit: 1 });
    expect(answer.hits.map((hit: { id: string }) => hit.id)).toEqual(['both']);
    const rest = await searchDeployment(env, SCOPE, { query: 'outbox lease', cursor: answer.nextCursor }, 'member:mem_machine_1', NOW);
    expect(rest.hits.map(hit => hit.id)).toEqual(['z-meaning', 'a-words', 'turn-1']);
    await expect(ask({ kind: 'grant', ...SCOPE, grantId: (await issueExternalGrant(f.db, SCOPE, 'review', 'mem_machine_1', NOW)).id }, { cursor: answer.nextCursor })).rejects.toThrow('cursor_foreign');
  } finally { f.sqlite.close(); }
});

it('puts first the result a decision model judges to answer the question, by meaning and by words, and keeps its order when none answers or words alone are asked for', async () => {
  const f = searchFixture();
  try {
    f.spore('topic', 'The outbox lease and the outbox lease again', { agent_line: 'The outbox lease' });
    f.spore('near', 'An outbox lease expires');
    f.spore('answer', 'Raise the outbox limit when the lease is lost', { agent_line: 'Raise the limit' });
    let fails = false;
    const includedDecisionModel = async ({ body }: PreparedDecision) => {
      if (fails) throw new Error('no answer');
      return { answers: { q0: { type: 'noul', noul: String(body.state.passage).startsWith('Raise the limit\n') ? 0.9 : 0.1 } } };
    };
    const meaning = { ...await byMeaning(f, { topic: 0.9, near: 0.8, answer: 0.7 }), includedDecisionModel };
    const words = { ...f.serverEnv, includedDecisionModel };
    const order = async (env: ServerEnv, mode?: 'fts') => (await searchDeployment(env, SCOPE, { query: 'outbox lease', mode }, 'member:mem_machine_1', NOW)).hits.map(hit => hit.id);
    const asked = await order(words, 'fts');
    // With no decision key stored and the switch never moved, an included model is not spent on searches.
    expect([asked[0] === 'answer', (await order(meaning))[0], await order(words)]).toEqual([false, 'topic', asked]);
    f.sqlite.run(`INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('decisions.search_order','true',1,'owner')`);
    expect([(await order(meaning))[0], (await order(words))[0], await order(words, 'fts')]).toEqual(['answer', 'answer', asked]);
    const kept = f.sqlite.query(`SELECT decision_use,provider,question,items FROM decision_records`).all() as { items: string }[];
    expect(kept).toHaveLength(2);
    expect(kept[0]).toMatchObject({ decision_use: 'search_order', provider: 'clef', question: 'outbox lease' });
    expect(kept.map(({ items }) => JSON.parse(items)[0])).toEqual([0, 1].map(() => ({ kind: 'spore', id: 'answer', doc: expect.any(Number), was: expect.any(Number), likely: 0.9 })));
    expect(JSON.stringify(kept)).not.toContain('Raise the limit');
    const env = { ...f.serverEnv, memberId: 'mem_machine_1' }, member = 'mem_machine_1';
    const listed = async (use: 'search_order' | 'same_lesson' | null = null) => settingsOperations.decisions({ env, memberId: member, now: NOW }, { use, before: null });
    const [decision] = (await listed()).decisions;
    expect(decision).toMatchObject({ use: 'search_order', acted: true, about: { spore: null, text: 'outbox lease' }, verdict: null, items: [{ id: 'answer', title: 'Raise the limit' }, {}, {}] });
    const say = (verdict: 'right' | 'wrong' | null, pick: number | null, id = decision!.id) => settingsOperations.answerDecision({ env, memberId: member, now: NOW }, { id, verdict, pick });
    expect([await say('wrong', 3), await say('right', null, crypto.randomUUID()), await say('wrong', 1)]).toEqual([false, false, true]);
    expect(await listed()).toMatchObject({ decisions: [{ verdict: 'wrong', pick: 1 }, {}], today: [{ use: 'search_order', made: 2, acted: 2 }], agreement: [{ provider: 'clef', model: 'clef', right: 0, answered: 1 }] });
    expect((await listed('same_lesson')).decisions).toEqual([]);
    // The model that left the picked result second is asked again: it says the same, and nothing about the decision changes.
    const again = (provider: 'jev' | 'clef') => settingsOperations.compareDecisions({ env: { ...env, includedDecisionModel }, memberId: member, now: NOW }, { provider, before: null });
    expect(await again('clef')).toEqual({ model: 'clef', asked: 1, right: 0, wasRight: 0, unanswered: null, before: null });
    await say('right', null);
    expect(await again('clef')).toMatchObject({ asked: 1, right: 1, wasRight: 1 });
    expect(await again('jev')).toMatchObject({ asked: 0, unanswered: 'no_provider' });
    fails = true;
    expect((await order(meaning))[0]).not.toBe('answer');
    expect(await order(words)).toEqual(asked);
    // Past its days an unanswered decision goes; the answered one stays as a test, and an erased note leaves no title in it.
    f.sqlite.run(`UPDATE spores SET content='',agent_line=NULL WHERE id='answer'`);
    await pruneRunHours(f.db, NOW + 15 * 86_400_000, 10);
    const [left, ...others] = (await listed()).decisions;
    expect([left!.id, left!.items[0]!.title, others.length]).toEqual([decision!.id, null, 0]);
  } finally { f.sqlite.close(); }
});

it('keeps a decision model\'s order on the pages after the first, asks only about results the filters admit, and tells plans that share a body apart', async () => {
  const f = searchFixture();
  try {
    f.sqlite.run(`INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('decisions.search_order','true',1,'owner')`);
    f.spore('topic', 'The outbox lease and the outbox lease again', { agent_line: 'The outbox lease' });
    f.spore('near', 'An outbox lease expires', { agent_line: 'It expires' });
    f.spore('answer', 'Raise the outbox limit when the lease is lost', { agent_line: 'Raise the limit' });
    await f.blob('shared', 'Rotate the cobalt key every spring.');
    f.spilledPlan('p-one', 'shared', { over: { title: 'First plan' } });
    f.spilledPlan('p-two', 'shared', { over: { title: 'Second plan' } });
    await f.index();
    const asked: string[] = [];
    const likely = ['The outbox lease', 'It expires', 'First plan', 'Second plan', 'Raise the limit'];
    const env = { ...f.serverEnv, memberId: 'mem_machine_1', includedDecisionModel: async ({ body }: PreparedDecision) => {
      const passage = String(body.state.passage);
      asked.push(passage);
      return { answers: { q0: { type: 'noul', noul: (likely.indexOf(passage.split('\n', 1)[0]!) + 1) / 10 } } };
    } };
    const page = (query: string, args = {}) => searchDeployment(env, SCOPE, { query, ...args }, 'member:mem_machine_1', NOW);
    expect([(await searchAcross(env, { kind: 'named', projectIds: [SCOPE.projectId] }, { query: 'outbox lease' }, 'member:mem_machine_1', NOW)).hits.length, asked]).toEqual([3, []]);
    const walked: string[] = [];
    for (let cursor: string | undefined, pages = 0; pages < 3; pages += 1) {
      const answer = await page('outbox lease', { limit: 1, cursor });
      walked.push(...answer.hits.map((hit) => hit.id));
      cursor = answer.nextCursor ?? undefined;
    }
    expect(walked).toEqual((await page('outbox lease')).hits.map((hit) => hit.id));
    expect([walked[0], new Set(walked).size]).toEqual(['answer', 3]);

    for (const id of ['topic', 'near']) f.insert('knowledge_release_state', { project_id: SCOPE.projectId, id: `rs-${id}`, identity_key: id, namespace: 'spores', record_id: id, state: 'released', confidence: 'high', checked_at: 1, created_at: 1 });
    asked.length = 0;
    expect((await page('outbox lease', { release_state: 'released' })).hits.map((hit) => hit.id).sort()).toEqual(['near', 'topic']);
    expect(asked.map((passage) => passage.split('\n', 1)[0]).sort()).toEqual(['It expires', 'The outbox lease']);

    asked.length = 0;
    expect((await page('cobalt key', { type: 'plan' })).hits.map((hit) => hit.title)).toEqual(['Second plan', 'First plan']);
    const first = [...asked].sort();
    const context = { env, memberId: 'mem_machine_1', now: NOW };
    const about = async (text: string) => (await settingsOperations.decisions(context, { use: null, before: null })).decisions.find((row) => row.about.text === text);
    const decision = await about('cobalt key');
    expect(decision!.items.map(({ title }) => title)).toEqual(['Second plan', 'First plan']);
    await settingsOperations.answerDecision(context, { id: decision!.id, verdict: 'right', pick: null });
    asked.length = 0;
    expect(await settingsOperations.compareDecisions(context, { provider: 'clef', before: null })).toMatchObject({ asked: 1, right: 1 });
    expect([...asked].sort()).toEqual(first);

    f.plan('parts', '# Teal\n\n## Rotation\nThe teal badge is rotated.\n\n## Storage\nThe teal badge is stored.', { title: 'Badges' });
    await indexPlanSections(f.db, f.bucket, { project: SCOPE.projectId, plan: 'parts' });
    await page('teal badge');
    expect((await about('teal badge'))!.items.map(({ title }) => title)).toEqual(expect.arrayContaining(['Badges / Rotation', 'Badges / Storage']));

    f.sqlite.run('DROP TABLE decision_records');
    expect((await page('outbox lease')).hits[0]!.id).toBe('answer');
  } finally { f.sqlite.close(); }
});
