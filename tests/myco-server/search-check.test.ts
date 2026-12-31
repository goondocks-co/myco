import { expect, it } from 'bun:test';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { runSearchCheck, SEARCH_CHECK_RETRY_MS } from '@myco-server-worker/core/search-check.js';
import type { PreparedDecision } from '@myco-server-worker/core/decision/questions.js';
import { callTool } from '@myco-server-worker/mcp/server.js';
import type { SearchCheckAnswer } from '@goondocks/myco-shared/search-check-contract';
import { asCaller } from './helpers/capture.js';
import { issueMemberToken } from './helpers/member-token.js';
import { byMeaning, searchFixture } from './helpers/search-fixture.js';

const NOW = 4_000_000_000_000;
const PROJECT = 'search-a';

/** A Project searched by meaning at `scores`, asked as a member's agent asks it. */
async function checked(scores: Record<string, number>, seed: (f: ReturnType<typeof searchFixture>) => void) {
  const f = searchFixture();
  seed(f);
  const env = await byMeaning(f, scores);
  const { tokenId } = await issueMemberToken(f.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, NOW);
  const tool = async (name: 'myco_cortex' | 'myco_spores', args: Record<string, unknown>, now = NOW) =>
    (await callTool(asCaller(env, { kind: 'member', memberId: 'mem_machine_1', machineId: 'machine_1', tokenId }, { projectId: PROJECT, now }), name, { project: PROJECT, ...args })).result as any;
  return {
    f, env, tool,
    add: (question: string, id: string, more = {}) => tool('myco_spores', { op: 'retrieval_question_add', question, answer_type: 'spore', answer_id: id, ...more }),
    now: (now = NOW) => tool('myco_spores', { op: 'retrieval_check_now' }, now),
    read: async (): Promise<SearchCheckAnswer> => tool('myco_cortex', { op: 'retrieval_check' }),
    /** The upkeep step, until it finds nothing to do. */
    settle: async (now = NOW, on: ServerEnv = env) => { let steps = 0; while ((await runSearchCheck(on, now)).more) steps += 1; return steps; },
  };
}

it('follows an answer through every replacement, tells one that is gone from a miss, and keeps nothing of its own searches', async () => {
  const asked: string[] = [];
  const t = await checked({ last: 0.9, other: 0.8 }, (f) => {
    for (const id of ['first', 'second', 'last', 'other', 'retired', 'unseen']) f.spore(id, `What ${id} says`);
    f.plan('guide', '## Repair\nDrain the queue.\n## Setup\nEnable journals.');
  });
  try {
    await t.f.index(NOW);
    for (const id of ['first', 'retired', 'unseen']) await t.add(`Where does ${id} belong`, id);
    await t.add('How is the queue drained', 'guide', { answer_type: 'plan', answer_section: 'Repair' });
    await t.tool('myco_spores', { op: 'supersede', old_spore_id: 'first', new_spore_id: 'second' });
    await t.tool('myco_spores', { op: 'supersede', old_spore_id: 'second', new_spore_id: 'last' });
    await t.tool('myco_spores', { op: 'obsolete', id: 'retired', reason: 'dropped' });
    // The section keeps its question while its text changes under the same heading.
    t.f.sqlite.run(`UPDATE plans SET content='## Repair\nDrain the queue, then restart it.',content_hash='h2' WHERE plan_key='guide'`);
    await t.f.index(NOW);
    t.f.sqlite.run(`INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('decisions.search_order','true',1,'owner')`);
    const includedDecisionModel = async ({ body }: PreparedDecision) => { asked.push(String(body.state.passage)); return { answers: { q0: { type: 'noul', noul: 0.5 } } }; };
    await t.now();
    await t.settle(NOW, { ...t.env, includedDecisionModel } as ServerEnv);
    const { questions, result, check } = await t.read();
    const of = (answer: string) => questions.find((row) => row.question.includes(answer))!;
    expect(of('first')).toMatchObject({ standing: 'found', place: 1, answer: { kind: 'spore', id: 'last' } });
    expect(of('retired')).toMatchObject({ standing: 'gone', answer: null });
    expect(of('drained')).toMatchObject({ standing: 'found', answer: { kind: 'plan', id: 'guide', section: 'Repair' } });
    expect(result).toMatchObject({ asked: 3, gone: 1 });
    expect(check.state).toBe('idle');
    expect(asked.length).toBeGreaterThan(0);
    expect(t.f.sqlite.query('SELECT (SELECT COUNT(*) FROM decision_records) + (SELECT COUNT(*) FROM search_result_windows) + (SELECT COUNT(*) FROM spore_injections) AS kept').get()).toEqual({ kept: 0 });
  } finally { t.f.sqlite.close(); }
});

it('goes on with a check cut off half-way, asks each question once, and joins a second request', async () => {
  const t = await checked({ answer: 0.9 }, (f) => { f.spore('answer', 'Renew it'); f.spore('hidden', 'Nothing alike'); });
  try {
    const embedded: string[] = [];
    const env = { ...t.env, embeddingProvider: async () => ({ modelKey: 'placed-fixture', embed: async (text: string) => { embedded.push(text); return [1, 0]; } }) } as unknown as ServerEnv;
    for (let i = 0; i < 7; i += 1) await t.add(`Question number${i}`, i === 0 ? 'hidden' : 'answer');
    expect(await t.now()).toEqual({ requested: true, joined: false });
    await runSearchCheck(env, NOW);
    const half = await t.read();
    expect(half).toMatchObject({ result: null, check: { state: 'running' } });
    expect(half.check.done).toBeGreaterThan(0);
    expect(half.check.done).toBeLessThan(7);
    expect(await t.now()).toEqual({ requested: true, joined: true });
    await t.settle(NOW, env);
    expect(embedded.sort()).toEqual(Array.from({ length: 7 }, (_, i) => `Question number${i}`));
    const whole = await t.read();
    expect(whole.questions[0]).toMatchObject({ standing: 'missed', place: null, answer: { id: 'hidden' } });
    expect(whole.result).toMatchObject({ asked: 7, first: 6, firstThree: 6, firstTwenty: 6, gone: 0 });
    // A week that found more is better than this one, however few of its answers came first.
    t.f.sqlite.run(`INSERT INTO search_check_days(project_id,day,measured_at,asked,in_first,in_three,in_twenty,gone) SELECT project_id,date(day,'-7 days'),measured_at,asked,0,0,asked,0 FROM search_check_days`);
    expect((await t.read()).weekAgo).toMatchObject({ firstTwenty: 7, trend: 'worse' });
    // The same day is asked again only on request; the next day by itself.
    expect([await t.settle(NOW), await t.settle(NOW + 86_400_000)].map((steps) => steps > 0)).toEqual([false, true]);
  } finally { t.f.sqlite.close(); }
});

it('waits while the project cannot be searched by meaning, records nothing by words alone, and goes on once it can', async () => {
  const t = await checked({ answer: 0.9 }, (f) => f.spore('answer', 'Renew the lease'));
  try {
    await t.add('Renew the lease', 'answer');
    await t.now();
    await t.settle(NOW, { ...t.env, embeddingProvider: async () => null } as unknown as ServerEnv);
    expect(await t.read()).toMatchObject({ result: null, check: { state: 'waiting' }, questions: [{ standing: 'unchecked', place: null }] });
    await t.settle(NOW + SEARCH_CHECK_RETRY_MS);
    expect(await t.read()).toMatchObject({ result: { first: 1 }, check: { state: 'idle' }, questions: [{ standing: 'found', place: 1 }] });
  } finally { t.f.sqlite.close(); }
});

it('takes a check a person asked for before another project’s daily one, however long that has been due', async () => {
  const t = await checked({ answer: 0.9 }, (f) => f.spore('answer', 'Renew the lease'));
  try {
    t.f.sqlite.run("INSERT INTO search_questions(project_id,id,question,answer_kind,answer_id,created_at) VALUES('search-b','q','What is due','spore','none',1)");
    t.f.sqlite.run("INSERT INTO search_checks(project_id,due_at) VALUES('search-b',?)", [NOW - 3_600_000]);
    await t.add('Renew the lease', 'answer');
    await t.now();
    await runSearchCheck(t.env, NOW);
    expect(await t.read()).toMatchObject({ result: { first: 1 }, check: { state: 'idle' } });
    await runSearchCheck(t.env, NOW);
    expect(t.f.sqlite.query("SELECT started_at FROM search_checks WHERE project_id='search-b'").get()).toEqual({ started_at: NOW });
  } finally { t.f.sqlite.close(); }
});

it('goes on past a question that cannot be asked, and counts it in no total', async () => {
  const t = await checked({ answer: 0.9 }, (f) => f.spore('answer', 'Renew it'));
  try {
    for (let i = 0; i < 7; i += 1) await t.add(`Question number${i}`, 'answer');
    await t.now();
    const broken = 'Question number3';
    const env = { ...t.env, embeddingProvider: async () => ({ modelKey: 'placed-fixture', embed: async (text: string) => { if (text === broken) throw new Error('refused'); return [1, 0]; } }) } as unknown as ServerEnv;
    let failed = 0;
    for (let wake = 0; wake < 6; wake += 1) await t.settle(NOW + wake * SEARCH_CHECK_RETRY_MS, env).catch(() => { failed += 1; });
    expect(failed).toBe(1);
    const { questions, result, check } = await t.read();
    expect(result).toMatchObject({ asked: 6, first: 6 });
    expect(questions.find((row) => row.question === broken)).toMatchObject({ standing: 'unchecked', place: null });
    expect(check.state).toBe('idle');
  } finally { t.f.sqlite.close(); }
});

it('starts over on a new day, and neither shows nor takes a check in an archived project', async () => {
  const t = await checked({ answer: 0.9 }, (f) => f.spore('answer', 'Renew it'));
  try {
    for (let i = 0; i < 7; i += 1) await t.add(`Question number${i}`, 'answer');
    await t.now();
    await runSearchCheck(t.env, NOW);
    const { done } = (await t.read()).check;
    const tomorrow = NOW + 86_400_000;
    await runSearchCheck(t.env, tomorrow);
    expect((await t.read()).check).toMatchObject({ state: 'running', done });
    t.f.sqlite.run(`UPDATE projects SET archived_at=1 WHERE project_id='${PROJECT}'`);
    await expect(t.now(tomorrow)).rejects.toThrow('no_questions');
    expect((await t.read()).check).toEqual({ state: 'idle', done: 0, since: null, next: null });
  } finally { t.f.sqlite.close(); }
});
