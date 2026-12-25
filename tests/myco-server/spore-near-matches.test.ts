import { afterEach, expect, it } from 'bun:test';
import { nearSpores } from '@myco-server-worker/core/spore-near-matches.js';
import { writeSpore } from '@myco-server-worker/core/spore-admission.js';
import { reconcileEmbedding } from '@myco-server-worker/core/embedding/reconcile.js';
import type { PreparedDecision } from '@myco-server-worker/core/decision/questions.js';
import type { EmbeddingProvider } from '@myco-server-worker/core/embedding/provider.js';
import { cloudflareVectorStore } from '@myco-server-worker/platform/cloudflare/vectors.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { changingAtStatement } from './helpers/store-faults.js';
import { indexFixture } from './helpers/vector-index.js';

/** A Project and a neighbour Deployment-mate, with a spore inserted the way the word match reads them. */
function wordMatchStore(onSql?: (sql: string) => void) {
  const f = sqliteEnv({ onSql });
  opened.push(f);
  f.sqlite.run(`INSERT INTO projects(project_id,name,created_at) VALUES('p','project',1),('other','other',1)`);
  f.sqlite.run(`INSERT INTO agents(id,name,source,enabled,created_at) VALUES('a','agent','built-in',1,1)`);
  const spore = (project: string, id: string, content: string, at: number, status = 'active') => f.sqlite.run(
    `INSERT INTO spores(project_id,id,agent_id,content,observation_type,status,created_at) VALUES(?,?,'a',?,'decision',?,?)`, [project, id, content, status, at]);
  return { f, spore };
}

const opened: ReturnType<typeof sqliteEnv>[] = [];
afterEach(() => { for (const f of opened.splice(0)) f.sqlite.close(); });

const NOW = 1_000_000_000;
const SCOPE = { projectId: 'p' };
const LINE = 'Scheduler retries need their limit named';
const toSave = (line: string) => ({ id: 'saved', line, content: line });
const MODEL = 'test-model';

/** A Project whose spores are embedded: one a full-text match cannot find, one only a full-text match can, one no longer active. */
async function project(embed: EmbeddingProvider['embed']) {
  const f = sqliteEnv();
  opened.push(f);
  f.sqlite.run(`INSERT INTO projects(project_id,name,created_at) VALUES('p','project',1)`);
  f.sqlite.run(`INSERT INTO agents(id,name,source,enabled,created_at) VALUES('a','agent','built-in',1,1)`);
  const spore = (id: string, content: string, status = 'active', line: string | null = null) => f.sqlite.run(
    `INSERT INTO spores(project_id,id,agent_id,content,observation_type,status,agent_line,created_at) VALUES('p',?,'a',?,'decision',?,?,1)`, [id, content, status, line]);
  spore('close', 'Exponential backoff belongs around the claim', 'active', 'Back off around the claim.');
  spore('gone', 'Exponential backoff was once around everything', 'superseded');
  spore('shares', 'Their dashboard   limit\ndiffers from ours');
  const index = indexFixture();
  const provider: EmbeddingProvider = { modelKey: MODEL, embed: async (text) => (/backoff|retries/.test(text) ? [1, 0] : [0, 1]) };
  const context = { db: f.db, blobs: f.bucket, vectors: cloudflareVectorStore(index), provider };
  for (let step = 0; step < 100; step += 1) {
    const { processed } = await reconcileEmbedding(context, 'p', NOW);
    if (processed === 0) break;
  }
  spore('saved', LINE);
  return { f, env: { ...f.serverEnv, vectors: context.vectors, embeddingProvider: async () => ({ ...provider, embed }) } };
}

it('answers the closest active spores, semantic neighbours first, then what only a word search finds', async () => {
  const { env } = await project(async () => [1, 0]);
  expect(await nearSpores(env, SCOPE, toSave(LINE), NOW)).toEqual([
    { id: 'close', revision: expect.any(Number), observation_type: 'decision', agent_line: 'Back off around the claim.' },
    { id: 'shares', revision: expect.any(Number), observation_type: 'decision', agent_line: 'Their dashboard limit differs from ours' },
  ]);
});

it('marks the neighbour a decision model judges to hold the same lesson, and answers unmarked when the model fails', async () => {
  const { env, f } = await project(async () => [1, 0]);
  let fails = false;
  const judged = { ...env, includedDecisionModel: async ({ body }: PreparedDecision) => {
    if (fails) throw new Error('no answer');
    return { answers: { q0: { type: 'noul', noul: String(body.state.other).startsWith('Back off') ? 0.4 : 0.2 } } };
  } };
  const marks = async () => (await nearSpores(judged, SCOPE, toSave(LINE), NOW)).map(({ id, same_lesson }) => [id, same_lesson]);
  expect(await marks()).toEqual([['close', undefined], ['shares', undefined]]);
  f.sqlite.run(`INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('decisions.same_lesson','true',1,'owner')`);
  expect(await marks()).toEqual([['close', true], ['shares', false]]);
  const kept = f.sqlite.query('SELECT question,subject,items FROM decision_records').all() as { question: null; subject: string; items: string }[];
  expect(kept.map(({ items, ...row }) => ({ ...row, items: JSON.parse(items) }))).toEqual([{ question: null, subject: toSave(LINE).id,
    items: [{ kind: 'spore', id: 'close', was: 0, likely: 0.4 }, { kind: 'spore', id: 'shares', was: 1, likely: 0.2 }] }]);
  fails = true;
  expect(await marks()).toEqual([['close', undefined], ['shares', undefined]]);
});

it('falls back to a word search when the provider fails, and still answers a save when a read fails', async () => {
  const { f, env } = await project(async () => { throw new Error('provider down'); });
  expect((await nearSpores(env, SCOPE, toSave(LINE), NOW)).map((match) => match.id)).toEqual(['shares']);
  expect(await nearSpores({ ...env, db: { ...f.db, prepare: () => { throw new Error('storage down'); } } as never }, SCOPE, toSave(LINE), NOW)).toEqual([]);
});

it('answers a member\'s save with the three closest active spores, an earlier spore of the same lesson first, and beside them one that has no vector yet', async () => {
  const { env, f } = await project(async () => [1, 0]);
  f.sqlite.run(`INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES('p','fourth','a','their limit','decision',1)`);
  expect((await nearSpores(env, SCOPE, toSave(LINE), NOW, 1)).map((match) => match.id)).toEqual(['close', 'fourth']);
  const saved = await writeSpore({ op: 'save', type: 'gotcha', agent_line: 'Their retries limit wants backoff around the claim.', content: 'c' },
    { env, projectId: 'p', now: NOW, principal: { kind: 'member', memberId: 'm', machineId: 'mc' } }) as { revision: number; near_matches: unknown[] };
  expect([typeof saved.revision, saved.near_matches.length]).toEqual(['number', 3]);
  expect(saved.near_matches[0]).toEqual({ id: 'close', revision: expect.any(Number), observation_type: 'decision', agent_line: 'Back off around the claim.' });
});

it('leaves a neighbour out when it is retired between finding it and reading it', async () => {
  const f = sqliteEnv();
  opened.push(f);
  f.sqlite.run(`INSERT INTO agents(id,name,source,enabled,created_at) VALUES('a','agent','built-in',1,1)`);
  f.sqlite.run(`INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES('proj_1','candidate','a','Scheduler retries','gotcha',1)`);
  expect((await nearSpores(f.serverEnv, { projectId: 'proj_1' }, toSave(LINE), NOW)).map((match) => match.id)).toEqual(['candidate']);
  const retire = () => { f.sqlite.run(`UPDATE spores SET status = 'obsolete', revision = revision + 1 WHERE id = 'candidate'`); };
  const byIds = changingAtStatement(f.db, 'spores.byIds', retire);
  const withSource = changingAtStatement(byIds.store, 'spores.byIdsWithSource', retire);
  expect(await nearSpores({ ...f.serverEnv, db: withSource.store }, { projectId: 'proj_1' }, toSave(LINE), NOW)).toEqual([]);
  expect(byIds.landed() || withSource.landed()).toBe(true);
});

it('ranks the word search inside one Project\'s active spores by how many of the line\'s words each holds, never the saved one', async () => {
  const { f, spore } = wordMatchStore(() => undefined);
  spore('p', 'one', 'scheduler only', 1);
  spore('p', 'both', 'SCHEDULER and retries', 2);
  spore('p', 'retired', 'scheduler retries', 3, 'superseded');
  spore('p', 'saved', 'scheduler retries', 4);
  spore('other', 'elsewhere', 'scheduler retries', 5);
  expect((await nearSpores(f.serverEnv, SCOPE, toSave(LINE), NOW)).map((match) => match.id)).toEqual(['both', 'one']);
});
