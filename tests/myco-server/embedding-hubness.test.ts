import {
  currentSporeVectorIds,
  missingSporeVectors,
} from '../../packages/myco-server/src/db/embeddings/calibration.js';
import { afterEach, describe, expect, test } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import { indexFixture } from './helpers/vector-index.js';
import { configureSqliteLibrary } from '../../packages/myco-server/src/platform/bun/sqlite-library.js';
import { sqliteVectorStore } from '../../packages/myco-server/src/platform/bun/vectors.js';
import { cloudflareVectorStore } from '../../packages/myco-server/src/platform/cloudflare/vectors.js';
import { reconcileEmbedding, type EmbeddingContext, type EmbeddingStep } from '../../packages/myco-server/src/core/embedding/reconcile.js';
import { VECTOR_DELETE_CONFIRM_MS as C, VECTOR_LOST_MS as LOST, VECTOR_REWRITE_LIMIT, type EmbeddingProvider } from '../../packages/myco-server/src/core/embedding/provider.js';
import { embeddingRunReport } from '../../packages/myco-server/src/core/embedding/run.js';
import { cosineSimilarity, type VectorStore } from '../../packages/myco-server/src/core/embedding/vectors.js';
import { hasEmbeddingWork } from '../../packages/myco-server/src/core/embedding/work.js';
import type { RelationalStore } from '../../packages/myco-server/src/core/adapters.js';

configureSqliteLibrary();
const opened: ReturnType<typeof sqliteEnv>[] = [];
afterEach(() => { for (const f of opened.splice(0)) f.sqlite.close(); });

const T = 1_000_000_000;
const MODEL = 'test-model';
const SCOPE = { projectId: 'p', modelKey: MODEL };
type Target = 'sqlite-vec' | 'vectorize' | 'vectorize-deferred';
const TARGETS: Target[] = ['sqlite-vec', 'vectorize', 'vectorize-deferred'];
/** The cost bound: one calibration step per this many settled members. */
const PAGE = 50;

/** A seeded generator, so a failing sequence replays. */
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** An eight-dimensional embedding drawn from the text, so every spore sits at its own distances. */
function embedding(text: string): number[] {
  let seed = 2166136261;
  for (let i = 0; i < text.length; i++) seed = Math.imul(seed ^ text.charCodeAt(i), 16777619);
  const next = random(seed);
  return Array.from({ length: 8 }, () => next() * 2 - 1);
}

/** A pause point: the armed call waits until the test releases it. */
function pausePoint() {
  let armed = 0;
  let release: (() => void) | null = null;
  let reached = Promise.withResolvers<void>();
  return {
    /** The `nth` call from now pauses. */
    arm: (nth = 1) => { armed = nth; reached = Promise.withResolvers<void>(); },
    get reached() { return reached.promise; },
    release: () => release!(),
    pass: async () => {
      if (armed === 0 || --armed > 0) return;
      const wait = new Promise<void>((resolve) => { release = resolve; });
      reached.resolve();
      await wait;
    },
  };
}

function fixture(target: Target) {
  const f = sqliteEnv(); opened.push(f);
  const insert = (table: string, row: Record<string, unknown>) => f.sqlite.query(`INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`).run(...Object.values(row) as never[]);
  insert('projects', { project_id: 'p', name: 'project', created_at: 1 });
  insert('agents', { id: 'a', name: 'agent', source: 'built-in', enabled: 1, created_at: 1 });
  const spore = (id: string, content: string) => insert('spores', { project_id: 'p', id, agent_id: 'a', content, observation_type: 'decision', created_at: 1 });
  const index = target === 'vectorize-deferred' ? indexFixture({ deferred: true }) : null;
  const native: VectorStore = target === 'sqlite-vec' ? sqliteVectorStore(f.sqlite) : cloudflareVectorStore(index ?? indexFixture());
  const reads: string[][] = [];
  const vectors: VectorStore = { ...native, get: async (scope, ids) => { reads.push(ids); return native.get(scope, ids); } };
  // A settled member dropped other than by leaving is a full recompute: a repair the incremental path never needs.
  f.sqlite.run('CREATE TEMP TABLE dropped_settled (id TEXT)');
  f.sqlite.run(`CREATE TEMP TRIGGER record_dropped_settled AFTER DELETE ON embedding_hubness_members WHEN old.state <> 2
    BEGIN INSERT INTO dropped_settled VALUES (old.id); END`);
  const repaired = () => (f.sqlite.query('SELECT COUNT(*) AS n FROM dropped_settled').get() as { n: number }).n;
  const commitPause = pausePoint();
  // Only calibration commits pause; reads and source-work batches pass straight through.
  const calibrating = new WeakSet<object>();
  const db: RelationalStore = {
    prepare: (sql) => {
      const statement = f.db.prepare(sql);
      if (!sql.includes('embedding_hubness_commits')) return statement;
      calibrating.add(statement);
      return new Proxy(statement, { get: (target, key) => key === 'bind'
        ? (...values: unknown[]) => { const bound = target.bind(...values); calibrating.add(bound); return bound; }
        : Reflect.get(target, key, target) });
    },
    batch: async (statements) => { if (statements.some((s) => calibrating.has(s))) await commitPause.pass(); return f.db.batch(statements); },
  };
  const provider: EmbeddingProvider = { modelKey: MODEL, embed: async (text) => embedding(text) };
  const context: EmbeddingContext = { db, blobs: f.bucket, vectors, provider };
  const step = (now: number) => reconcileEmbedding(context, 'p', now);
  /** Steps until a step processes nothing, applying queued vector mutations after each; returns the phases stepped. */
  const settle = async (now: number): Promise<EmbeddingStep['phase'][]> => {
    const phases: EmbeddingStep['phase'][] = [];
    for (let i = 0; i < 400; i++) {
      const { phase, processed } = await step(now);
      index?.apply();
      phases.push(phase);
      if (processed === 0) return phases;
    }
    throw new Error(`embedding did not settle: ${phases.slice(-5).join(',')}`);
  };
  const work = (now: number) => hasEmbeddingWork(f.db, 'p', MODEL, now);
  const current = () => currentSporeVectorIds(f.db, 'p', MODEL);
  const members = () => f.sqlite.query('SELECT id, state, n FROM embedding_hubness_members ORDER BY id').all() as Array<{ id: string; state: number; n: number }>;
  /** Each current spore vector's distance moments recomputed from the vector store, in one pass over all pairs. */
  const recompute = async () => {
    const ids = await current();
    const held = new Map((await native.get(SCOPE, ids)).map((v) => [v.id, v.values]));
    expect(held.size).toBe(ids.length);
    return new Map(ids.map((id) => {
      let n = 0, mean = 0, m2 = 0;
      for (const other of ids) {
        if (other === id) continue;
        const d = 1 - cosineSimilarity(held.get(id)!, held.get(other)!);
        n++;
        const delta = d - mean;
        mean += delta / n;
        m2 += delta * (d - mean);
      }
      return [id, { mean: n === 0 ? null : mean, std: n === 0 ? null : Math.sqrt(m2 / n) }];
    }));
  };
  /** Every current spore vector's published statistics equal a full recompute, and its moments count every other one. */
  const expectExact = async () => {
    const expected = await recompute();
    const published = f.sqlite.query(`SELECT id, neighbor_mean, neighbor_std FROM embedding_receipts WHERE id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify([...expected.keys()])) as Array<{ id: string; neighbor_mean: number | null; neighbor_std: number | null }>;
    expect(published).toHaveLength(expected.size);
    for (const row of published) {
      const want = expected.get(row.id)!;
      expect(Math.abs(row.neighbor_mean! - want.mean!)).toBeLessThan(1e-12);
      expect(Math.abs(row.neighbor_std! - want.std!)).toBeLessThan(1e-12);
    }
    expect(members()).toEqual((await current()).map((id) => ({ id, state: 0, n: expected.size - 1 })));
    expect(f.sqlite.query('SELECT hubness_model, hubness_count FROM embedding_cursors').get()).toEqual({ hubness_model: MODEL, hubness_count: expected.size });
  };
  return { ...f, spore, index, native, reads, commitPause, context, step, settle, work, current, members, recompute, expectExact, repaired };
}

const hubnessSteps = (phases: EmbeddingStep['phase'][]) => phases.filter((p) => p === 'hubness').length;

/** The vector store drops the first `lose` writes of one spore's vector, and returns only the vectors it holds; counts that spore's writes. */
function losing(f: ReturnType<typeof fixture>, record: string, lose = Infinity) {
  const inner = f.context.vectors;
  let writes = 0;
  f.context.vectors = { ...inner, upsert: async (scope, vectors) => {
    const kept = vectors.filter((v) => v.metadata.record_id !== record || ++writes > lose);
    if (kept.length > 0) await inner.upsert(scope, kept);
  } };
  return { get writes() { return writes; } };
}

const receiptOf = (f: ReturnType<typeof fixture>, record: string) =>
  f.sqlite.query('SELECT id, ready, rewrites, neighbor_mean FROM embedding_receipts WHERE record_id = ?').get(record) as { id: string; ready: number; rewrites: number; neighbor_mean: number | null } | null;
/** One operation's steps over a membership of `n`: one page of settled members per step. */
const operationSteps = (n: number) => Math.max(1, Math.ceil(n / PAGE));

describe.each(TARGETS)('%s: spore calibration', (target) => {
  test('after any sequence of adds, removals and revisions, every spore\'s moments equal a full recompute, at a cost proportional to the change', async () => {
    for (const seed of [1, 2, 3]) {
      const f = fixture(target);
      const next = random(seed);
      let serial = 0;
      const text = () => `spore text ${seed}-${serial}-${next()}`;
      const live: string[] = [];
      for (let i = 0; i < 60; i++) { const id = `s${String(serial++).padStart(4, '0')}`; f.spore(id, text()); live.push(id); }
      let now = T;
      await f.settle(now);
      await f.expectExact();
      expect(f.repaired()).toBe(0);
      expect(await f.work(now)).toBe(false);
      for (let round = 0; round < 8; round++) {
        now += C;
        const before = (await f.current()).length;
        const changes = 1 + Math.floor(next() * 4);
        for (let c = 0; c < changes; c++) {
          const roll = next();
          const pick = () => live.splice(Math.floor(next() * live.length), 1)[0]!;
          if (roll < 0.35 || live.length < 3) { const id = `s${String(serial++).padStart(4, '0')}`; f.spore(id, text()); live.push(id); }
          else if (roll < 0.55) f.sqlite.run("DELETE FROM spores WHERE project_id = 'p' AND id = ?", [pick()]);
          else if (roll < 0.7) f.sqlite.run("UPDATE spores SET status = 'superseded' WHERE project_id = 'p' AND id = ?", [pick()]);
          else { const id = live[Math.floor(next() * live.length)]!; f.sqlite.run("UPDATE spores SET content = ? WHERE project_id = 'p' AND id = ?", [text(), id]); }
        }
        const phases = await f.settle(now);
        const size = Math.max(before, (await f.current()).length);
        // At most one leaving and one joining operation for a change of fewer than a page of spores.
        expect({ seed, round, steps: hubnessSteps(phases) <= 2 * operationSteps(size) }).toEqual({ seed, round, steps: true });
        await f.expectExact();
        expect(f.repaired()).toBe(0);
        expect(await f.work(now)).toBe(false);
      }
    }
  });

  test('a step that parked before its page commit, while another step finished the operation, writes nothing', async () => {
    const f = fixture(target);
    for (let i = 0; i < 60; i++) f.spore(`s${String(i).padStart(3, '0')}`, `spore ${i}`);
    await f.settle(T);
    f.spore('s999', 'the spore that joins');
    expect((await f.step(T)).phase).toBe('missing');
    f.index?.apply();
    expect(await f.step(T)).toEqual({ phase: 'hubness', processed: 1 });
    f.commitPause.arm();
    const parked = f.step(T);
    await f.commitPause.reached;
    expect(await f.step(T)).toEqual({ phase: 'hubness', processed: 1 });
    f.commitPause.release();
    const late = await parked;
    expect(await f.settle(T)).toEqual(['settled']);
    await f.expectExact();
    expect(f.repaired()).toBe(0);
    expect(late).toEqual({ phase: 'hubness', processed: 0 });
    expect(await f.work(T)).toBe(false);
  });

  test('a spore vector the store never returns is written again a bounded number of times, while calibration settles exactly over the others, then goes quiet', async () => {
    const f = fixture(target);
    for (let i = 0; i < 12; i++) f.spore(`s${String(i).padStart(2, '0')}`, `spore ${i}`);
    await f.settle(T);
    await f.expectExact();
    const lost = losing(f, 'lost');
    f.spore('lost', 'a spore whose vector write is lost');
    f.spore('beside', 'a spore added beside it');
    const missing = (now: number) => missingSporeVectors(f.db, 'p', MODEL, now);
    // Waited on until the bound: its write may still be applied, so no statistics publish over a set that lacks it.
    await f.settle(T);
    expect(lost.writes).toBe(1);
    expect(receiptOf(f, 'beside')!.neighbor_mean).toBeNull();
    expect(await f.work(T + LOST - 1)).toBe(true);
    expect(await missing(T + LOST - 1)).toEqual({ rewriting: 0, waiting: 0, abandoned: 0 });
    for (let attempt = 1; attempt <= VECTOR_REWRITE_LIMIT; attempt++) {
      const now = T + attempt * LOST;
      // Taken as lost: its receipt goes back through the write path, and the others' statistics publish without it.
      const phases = await f.settle(now);
      expect(receiptOf(f, 'beside')!.neighbor_mean).not.toBeNull();
      expect({ attempt, steps: phases.length <= 5 }).toEqual({ attempt, steps: true });
      expect(lost.writes).toBe(1 + attempt);
      expect(receiptOf(f, 'lost')).toMatchObject({ ready: 1, rewrites: attempt, neighbor_mean: null });
      expect(await f.current()).not.toContain(receiptOf(f, 'lost')!.id);
      await f.expectExact();
      expect(await missing(now)).toEqual({ rewriting: 0, waiting: 1, abandoned: 0 });
      // Each new write is looked for until the bound from that write.
      expect(await f.work(now + LOST - 1)).toBe(true);
    }
    // The rewrite bound is spent: the vector is not written again, the spore is reported, and the job is quiet.
    const spent = T + (VECTOR_REWRITE_LIMIT + 1) * LOST;
    expect(await f.work(spent - 1)).toBe(true);
    expect(await f.work(spent)).toBe(false);
    expect((await f.settle(spent)).length).toBeLessThanOrEqual(2);
    expect(await f.work(spent)).toBe(false);
    await f.settle(spent + 100 * LOST);
    expect(await f.work(spent + 100 * LOST)).toBe(false);
    expect(lost.writes).toBe(1 + VECTOR_REWRITE_LIMIT);
    expect(receiptOf(f, 'lost')).toMatchObject({ ready: 1, rewrites: VECTOR_REWRITE_LIMIT });
    expect(await missing(spent)).toEqual({ rewriting: 0, waiting: 0, abandoned: 1 });
    expect(await missingSporeVectors(f.db, 'p', 'another-model', spent)).toEqual({ rewriting: 0, waiting: 0, abandoned: 0 });
    expect(embeddingRunReport({ processed: 0, phase: 'settled', missing: (await missing(spent))! }).summary).toBe(
      `Processed 0 embedding records; settled. 1 spore is left out of relevance calibration: the vector store never returned its vector, even after it was written again ${VECTOR_REWRITE_LIMIT} times.`);
    await f.expectExact();
    expect(f.repaired()).toBe(0);
  });

  test('a left-out spore that is removed has its vector deleted and is never written again', async () => {
    const f = fixture(target);
    for (let i = 0; i < 12; i++) f.spore(`s${String(i).padStart(2, '0')}`, `spore ${i}`);
    await f.settle(T);
    const lost = losing(f, 'lost');
    f.spore('lost', 'a spore whose vector write is lost');
    await f.settle(T);
    await f.settle(T + LOST);
    expect(receiptOf(f, 'lost')).toMatchObject({ ready: 1, rewrites: 1 });
    f.sqlite.run("DELETE FROM spores WHERE project_id = 'p' AND id = 'lost'");
    await f.settle(T + LOST + 1);
    expect(receiptOf(f, 'lost')).toMatchObject({ ready: -1, rewrites: 1 });
    await f.settle(T + 3 * LOST);
    expect(receiptOf(f, 'lost')).toBeNull();
    expect(lost.writes).toBe(2);
    expect(await f.work(T + 3 * LOST)).toBe(false);
    expect(await missingSporeVectors(f.db, 'p', MODEL, T + 3 * LOST)).toEqual({ rewriting: 0, waiting: 0, abandoned: 0 });
    await f.expectExact();
    expect(f.repaired()).toBe(0);
  });

  test('a receipt claimed for deletion while calibration takes its vector as lost stays claimed', async () => {
    const f = fixture(target);
    for (let i = 0; i < 12; i++) f.spore(`s${String(i).padStart(2, '0')}`, `spore ${i}`);
    await f.settle(T);
    losing(f, 'lost');
    f.spore('lost', 'a spore whose vector write is lost');
    await f.settle(T);
    const old = receiptOf(f, 'lost')!;
    expect(old).toMatchObject({ ready: 1, rewrites: 0 });
    // The step that takes the vector as lost parks at its commit.
    f.commitPause.arm();
    const parked = f.step(T + LOST);
    await f.commitPause.reached;
    // Meanwhile the spore is revised and a step on an earlier clock claims the old receipt, stamped at the cutoff.
    f.sqlite.run("UPDATE spores SET content = 'revised' WHERE project_id = 'p' AND id = 'lost'");
    expect((await f.step(T)).phase).toBe('stale');
    expect((await f.step(T)).phase).toBe('orphans');
    expect(f.sqlite.query('SELECT ready, updated_at FROM embedding_receipts WHERE id = ?').get(old.id)).toEqual({ ready: -1, updated_at: T });
    f.commitPause.release();
    await parked;
    expect(f.sqlite.query('SELECT ready, rewrites FROM embedding_receipts WHERE id = ?').get(old.id)).toEqual({ ready: -1, rewrites: 0 });
    await f.settle(T + LOST + C);
    expect(f.sqlite.query('SELECT 1 FROM embedding_receipts WHERE id = ?').get(old.id)).toBeNull();
  });
});
