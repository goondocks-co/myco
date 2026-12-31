import { DIAGNOSTIC_PAYLOADS } from '../helpers/secret-corpus.ts';
/**
 * Switch embedding model, on both targets through their shipped env and request handler: search keeps answering by
 * meaning at every step while the new model's vectors are built, reconcile retires neither model's vectors meanwhile,
 * search moves only once every source (one added meanwhile included) holds a vector under the new model, a cancel
 * leaves search on its model and retires the partial vectors, a restart resumes, a failure the provider may recover from
 * is tried again after a wait while one that needs an admin pauses the switch with its reason, an archived Project or
 * a source the model cannot read never holds the switch back, the new model is calibrated before search moves to it,
 * and a model larger than search stores stays refused.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Database } from 'bun:sqlite';
import worker from '@myco-server-worker/index.js';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { configureSqliteLibrary } from '@myco-server-worker/platform/bun/sqlite-library.js';
import { advanceEmbedding } from '@myco-server-worker/core/embedding/step.js';
import { reconcileEmbedding } from '@myco-server-worker/core/embedding/reconcile.js';
import { hasEmbeddingWork } from '@myco-server-worker/core/embedding/work.js';
import { completeEmbeddingSwitch, embeddingWorkPlan } from '@myco-server-worker/core/embedding/switch.js';
import { RECOVERED_SWITCH, holdRecoveredSwitch } from '@myco-server-worker/core/embedding/switch-store.js';
import { settingsWriter, switchUnderWay } from '@myco-server-worker/core/settings.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { searchDeployment } from './helpers/search-fixture.js';
import { VECTOR_DELETE_CONFIRM_MS } from '@myco-server-worker/core/embedding/provider.js';
import type { EmbeddingSwitchStatus } from '@goondocks/myco-shared/settings-contract';
import { seededSqlite } from './helpers/d1.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { indexFixture } from './helpers/vector-index.js';
import { asOwner, asOwnerPost, asOwnerPut, ownerCookie, OWNER_ENV } from './helpers/owner.js';

configureSqliteLibrary();
const WRAP = btoa('e'.repeat(32));
const PROJECT = 'proj_1';
const temporary: string[] = [];
const stops: Array<() => void> = [];
afterAll(() => { for (const stop of stops) stop(); for (const dir of temporary) rmSync(dir, { recursive: true, force: true }); });

/** A vector of `dimensions` that points one way for text about architecture and another for anything else. */
function vectorFor(text: string, dimensions: number): number[] {
  const about = text.includes('architecture');
  return Array.from({ length: dimensions }, (_, i) => i === 0 ? (about ? 1 : 0) : i === 1 ? (about ? 0 : 1) : i === 2 ? 0.05 : 0);
}

/**
 * What each target's models answer, and which of them fail: a self-hosted model answers the HTTP status and headers
 * set for it, and a hosted model throws the words set for it, as the Workers AI binding does.
 */
interface Failing { status: number; headers?: Record<string, string>; words: string }
interface Models { failing: Map<string, Failing>; refusing: Map<string, Failing>; calls: Map<string, number> }

/** The word a source's text carries for a model in `refusing` to refuse that one text. */
const REFUSED_TEXT = 'unembeddable';

interface Target {
  name: 'hosted' | 'self-hosted';
  sqlite: Database;
  env(): ServerEnv;
  fetch(request: Request): Promise<Response>;
  models: Models;
  /** The model search starts with, and two to switch to: one of the same size and one of another. */
  start: { provider: string; model: string; endpoint?: string };
  sameSize: { provider: string; model: string; endpoint?: string };
  otherSize: { provider: string; model: string; endpoint?: string };
  vectorsHeld(modelKey: string): Promise<number>;
  /** Make the next vector write fail, as a process that dies mid-step does. */
  breakNextWrite(): void;
}

const DIMENSIONS: Record<string, number> = {
  '@cf/baai/bge-m3': 1024, '@cf/baai/bge-large-en-v1.5': 1024, '@cf/baai/bge-base-en-v1.5': 768,
  'model-a': 8, 'model-c': 8, 'model-b': 16, 'too-big': 2000,
};

function hosted(): Target {
  const e = sqliteEnv();
  const models: Models = { failing: new Map(), refusing: new Map(), calls: new Map() };
  const index = indexFixture();
  let broken = false;
  const vectorize = { ...index, upsert: async (vectors: Parameters<typeof index.upsert>[0]) => {
    if (broken) { broken = false; throw new Error('the process stopped mid-write'); }
    return index.upsert(vectors);
  } };
  const ai = { run: async (model: string, input: { text: string[] }) => {
    models.calls.set(model, (models.calls.get(model) ?? 0) + 1);
    const failing = models.failing.get(model) ?? (input.text[0]!.includes(REFUSED_TEXT) ? models.refusing.get(model) : undefined);
    if (failing !== undefined) throw new Error(failing.words);
    return { data: [vectorFor(input.text[0]!, DIMENSIONS[model]!)] };
  } };
  const bindings = { ...e.env, ...OWNER_ENV, SECRET_WRAP_KEY: { get: async () => WRAP }, AI: ai, VECTORIZE: vectorize };
  return {
    name: 'hosted', sqlite: e.sqlite, models,
    env: () => serverEnvFromBindings(bindings, e.deferred),
    fetch: (request) => worker.fetch(request, bindings, e.deferred),
    start: { provider: 'workers-ai', model: '@cf/baai/bge-m3' },
    sameSize: { provider: 'workers-ai', model: '@cf/baai/bge-large-en-v1.5' },
    otherSize: { provider: 'workers-ai', model: '@cf/baai/bge-base-en-v1.5' },
    vectorsHeld: async (modelKey) => {
      const ids = (e.sqlite.query(`SELECT id FROM embedding_receipts WHERE model_key = ?`).all(modelKey) as Array<{ id: string }>).map((r) => r.id);
      let held = 0;
      for (let i = 0; i < ids.length; i += 20) held += (await index.getByIds(ids.slice(i, i + 20))).length;
      return held;
    },
    breakNextWrite: () => { broken = true; },
  };
}

function selfHosted(): Target {
  const sqlite = seededSqlite();
  const dir = mkdtempSync(path.join(tmpdir(), 'myco-embedding-switch-'));
  temporary.push(dir);
  const models: Models = { failing: new Map(), refusing: new Map(), calls: new Map() };
  const stub = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(request) {
      const body = await request.json() as { model: string; input: string[] };
      models.calls.set(body.model, (models.calls.get(body.model) ?? 0) + 1);
      const failing = models.failing.get(body.model) ?? (body.input[0]!.includes(REFUSED_TEXT) ? models.refusing.get(body.model) : undefined);
      if (failing !== undefined) return new Response(failing.words === '' ? 'refused' : failing.words, { status: failing.status, headers: failing.headers ?? {} });
      return Response.json({ data: [{ embedding: vectorFor(body.input[0]!, DIMENSIONS[body.model]!) }] });
    },
  });
  stops.push(() => stub.stop(true));
  const endpoint = `http://127.0.0.1:${stub.port}`;
  let broken = false;
  const make = () => {
    const env = serverEnvFromBunConfig({ sqlite, blobDir: path.join(dir, 'blobs'), ...OWNER_ENV, SECRET_WRAP_KEY: WRAP });
    const vectors = env.vectors!;
    return { ...env, vectors: { ...vectors, upsert: async (scope: Parameters<typeof vectors.upsert>[0], v: Parameters<typeof vectors.upsert>[1]) => {
      if (broken) { broken = false; throw new Error('the process stopped mid-write'); }
      return vectors.upsert(scope, v);
    } } };
  };
  const server = createServer({ now: () => Date.now(), sourceOf: () => '1.2.3.4', fetchImpl: fetch });
  return {
    name: 'self-hosted', sqlite, models,
    env: make,
    fetch: (request) => server.handleRequest(request, make()),
    start: { provider: 'openai-compatible', model: 'model-a', endpoint },
    sameSize: { provider: 'openai-compatible', model: 'model-c', endpoint },
    otherSize: { provider: 'openai-compatible', model: 'model-b', endpoint },
    vectorsHeld: async (modelKey) => (sqlite.query(`SELECT COUNT(*) AS n FROM local_vectors WHERE model_key = ?`).get(modelKey) as { n: number }).n,
    breakNextWrite: () => { broken = true; },
  };
}

const json = async (response: Response): Promise<Record<string, unknown>> => response.json() as Promise<Record<string, unknown>>;
const asOwnerDelete = async (t: Target, route: string): Promise<Request> =>
  new Request(`https://s${route}`, { method: 'DELETE', headers: { cookie: await ownerCookie(t.env().db), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s' } });

/** A target with three spores embedded under its starting model. */
async function built(make: () => Target): Promise<Target & { currentKey: string; spore(id: string, content: string): void; step(now: number): Promise<Record<string, unknown>> }> {
  const t = make();
  t.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent', 'agent', 'built-in', 1, 1)`);
  const spore = (id: string, content: string) => t.sqlite.run(`INSERT INTO spores (project_id, id, agent_id, content, observation_type, created_at) VALUES (?, ?, 'agent', ?, 'decision', 1)`, [PROJECT, id, content]);
  spore('one', 'an architecture decision');
  spore('two', 'architecture of the store');
  spore('three', 'an unrelated observation');
  expect(await json(await t.fetch(await asOwnerPut(t.env().db, '/api/embedding', t.start)))).toEqual({ applied: true });
  const step = async (now: number) => advanceEmbedding(t.env(), PROJECT, now) as Promise<Record<string, unknown>>;
  for (let i = 0; i < 10; i++) if ((await step(1_000)).phase === 'settled') break;
  const currentKey = (await t.env().embeddingProvider!())!.modelKey;
  expect(await t.vectorsHeld(currentKey)).toBe(3);
  return { ...t, currentKey, spore, step };
}

/** Search by meaning as the shipped search runs it. */
async function meaning(env: ServerEnv, query = 'architecture') {
  const answer = await searchDeployment(env, { projectId: PROJECT }, { query, mode: 'semantic' }, 'member:test');
  return { unavailable: answer.provider_unavailable, ids: answer.hits.map((r) => r.id).sort() };
}

const status = async (t: Target) => (await json(await t.fetch(await asOwner(t.env().db, '/api/embedding/switch')))).switch as EmbeddingSwitchStatus | null;
const receipts = (t: Target, modelKey: string) => t.sqlite.query(`SELECT ready, COUNT(*) AS n FROM embedding_receipts WHERE model_key = ? GROUP BY ready ORDER BY ready`).all(modelKey);
const storedModel = (t: Target) => (t.sqlite.query(`SELECT value FROM deployment_settings WHERE leaf = 'embedding.model'`).get() as { value: string } | null)?.value;

for (const make of [hosted, selfHosted]) {
  describe(`embedding switch (${make().name})`, () => {

    it('cancels: search keeps its model and the partial vectors are retired', async () => {
      const t = await built(make);
      const started = await json(await t.fetch(await asOwnerPost(t.env().db, '/api/embedding/switch', { ...t.otherSize, confirm: true })));
      const id = (started.switch as EmbeddingSwitchStatus).id;
      await t.step(2_000);
      await t.step(2_001);
      const sw = (await status(t))!;
      expect(sw.done).toBe(2);
      const partialKey = (t.sqlite.query(`SELECT model_key FROM embedding_switches`).get() as { model_key: string }).model_key;
      expect(await t.vectorsHeld(partialKey)).toBe(2);
      expect(await json(await t.fetch(await asOwnerDelete(t, `/api/embedding/switch/${id}`)))).toEqual({ applied: true, switch: null });
      expect(await status(t)).toBeNull();
      for (let i = 0; i < 4; i++) await t.step(3_000 + i);
      for (let i = 0; i < 4; i++) await t.step(3_000 + VECTOR_DELETE_CONFIRM_MS + i);
      expect(receipts(t, partialKey)).toEqual([]);
      expect(await t.vectorsHeld(partialKey)).toBe(0);
      expect((await t.env().embeddingProvider!())!.modelKey).toBe(t.currentKey);
      expect(receipts(t, t.currentKey)).toEqual([{ ready: 1, n: 3 }]);
      expect(await meaning(t.env())).toEqual({ unavailable: false, ids: ['one', 'two'] });
      // Another model may be chosen through a switch again.
      expect((await t.fetch(await asOwnerPost(t.env().db, '/api/embedding/switch', { ...t.sameSize, confirm: true }))).status).toBe(200);
    });

    it('resumes after a step dies mid-write and the server restarts', async () => {
      const t = await built(make);
      await t.fetch(await asOwnerPost(t.env().db, '/api/embedding/switch', { ...t.otherSize, confirm: true }));
      await t.step(2_000);
      t.breakNextWrite();
      await expect(t.step(2_001)).rejects.toThrow('the process stopped mid-write');
      expect((await status(t))!.state).toBe('building');
      // A fresh env over the same store is a restarted server: the switch continues from what is stored, a minute after the failure.
      let moved = false;
      for (let i = 0; i < 20 && !moved; i++) {
        expect(await meaning(t.env())).toEqual({ unavailable: false, ids: ['one', 'two'] });
        await t.step(62_001 + i);
        moved = (await status(t)) === null;
      }
      expect(moved).toBe(true);
      expect(JSON.parse(storedModel(t)!)).toBe(t.otherSize.model);
    });
  });
}

describe('a provider that turns the key down', () => {
  it('pauses the switch with the reason, asks nothing more, and resumes on request', async () => {
    const t = await built(selfHosted);
    const started = await json(await t.fetch(await asOwnerPost(t.env().db, '/api/embedding/switch', { ...t.otherSize, confirm: true })));
    const id = (started.switch as EmbeddingSwitchStatus).id;
    t.models.failing.set(t.otherSize.model, { status: 401, words: '' });
    await t.step(2_000);
    expect(await status(t)).toMatchObject({ state: 'paused', retryAt: null, reason: expect.stringMatching(/turned down its key \(HTTP 401\)/) });
    const asked = t.models.calls.get(t.otherSize.model) ?? 0;
    for (let i = 0; i < 3; i++) await t.step(10_000_000 + i);
    expect(t.models.calls.get(t.otherSize.model) ?? 0).toBe(asked);
    expect(await meaning(t.env())).toEqual({ unavailable: false, ids: ['one', 'two'] });
    t.models.failing.delete(t.otherSize.model);
    expect(await json(await t.fetch(await asOwnerPost(t.env().db, `/api/embedding/switch/${id}/resume`)))).toMatchObject({ applied: true, switch: { state: 'building', reason: null } });
    for (let i = 0; i < 20 && (await status(t)) !== null; i++) await t.step(3_000 + i);
    expect(await status(t)).toBeNull();
  });
});

describe('what never holds a switch back', () => {
  it('builds and counts only Projects that are not archived, and retires an archived Project\'s old vectors once search moves', async () => {
    const t = await built(selfHosted);
    t.sqlite.run(`INSERT INTO spores (project_id, id, agent_id, content, observation_type, created_at) VALUES ('proj_2', 'old-1', 'agent', 'archived architecture', 'decision', 1), ('proj_2', 'old-2', 'agent', 'archived notes', 'decision', 1)`);
    for (let i = 0; i < 10; i++) await advanceEmbedding(t.env(), 'proj_2', 1_500 + i);
    expect(receipts(t, t.currentKey)).toEqual([{ ready: 1, n: 5 }]);
    t.sqlite.run(`UPDATE projects SET archived_at = 1, archived_by = 'mem_machine_1' WHERE project_id = 'proj_2'`);
    const started = await json(await t.fetch(await asOwnerPost(t.env().db, '/api/embedding/switch', { ...t.otherSize, confirm: true })));
    expect(started).toMatchObject({ switch: { total: 3 } });
    // An archived Project is stepped only to retire, so it writes nothing under the new model while the switch stands.
    expect(await advanceEmbedding(t.env(), 'proj_2', 1_900)).toMatchObject({ phase: 'settled', processed: 0 });
    for (let i = 0; i < 30 && (await status(t)) !== null; i++) await t.step(2_000 + i);
    expect(await status(t)).toBeNull();
    const newKey = (await t.env().embeddingProvider!())!.modelKey;
    expect(t.sqlite.query(`SELECT COUNT(*) AS n FROM embedding_receipts WHERE project_id = 'proj_2' AND model_key = ?`).get(newKey)).toEqual({ n: 0 });
    const plan = (await embeddingWorkPlan(t.env(), 5_000))!;
    expect(await hasEmbeddingWork(t.env().db, 'proj_2', plan.model, 5_000, { ...plan, retireOnly: true })).toBe(true);
    for (let i = 0; i < 4; i++) await advanceEmbedding(t.env(), 'proj_2', 5_000 + i);
    for (let i = 0; i < 4; i++) await advanceEmbedding(t.env(), 'proj_2', 5_000 + VECTOR_DELETE_CONFIRM_MS + i);
    expect(t.sqlite.query(`SELECT COUNT(*) AS n FROM embedding_receipts WHERE project_id = 'proj_2'`).get()).toEqual({ n: 0 });
    expect(await hasEmbeddingWork(t.env().db, 'proj_2', plan.model, 5_000 + VECTOR_DELETE_CONFIRM_MS + 10, { ...plan, retireOnly: true })).toBe(false);
  });

  it('retries a body whose read fails, rather than passing it over', async () => {
    const t = await built(selfHosted);
    t.sqlite.run(`INSERT INTO blobs (project_id, key, size, media_type, token_id, received_at, generation) VALUES ('proj_1', 'flaky-key', 10, 'text/plain', 't', 1, '0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b')`);
    t.sqlite.run(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, title, content, blob_key, content_hash, status, created_at, updated_at, token_id, received_at)
      VALUES ('proj_1', 'flaky', 's', 'e', 'm', 'A plan on a flaky disk', NULL, 'flaky-key', 'h', 'active', 1, 1, 't', 1)`);
    const env = t.env();
    // The read fails with a TypeError, and releasing the reader succeeds, as a dropped connection leaves it.
    const reader = { read: async () => { throw new TypeError('the read was cut off'); }, cancel: async () => undefined, releaseLock: () => undefined };
    const failingRead = { ...env.blobs, get: async () => ({ body: { getReader: () => reader } }) } as unknown as typeof env.blobs;
    await expect(reconcileEmbedding({ db: env.db, blobs: failingRead, vectors: env.vectors!, provider: (await env.embeddingProvider!())! }, PROJECT, 3_000)).rejects.toThrow('the read was cut off');
    expect(t.sqlite.query(`SELECT COUNT(*) AS n FROM embedding_source_failures`).get()).toEqual({ n: 0 });
  });
});

describe('guards the completion and the settings writer carry', () => {
  /** The store, with `before` run once just ahead of its next multi-statement commit: a write that lands between a check and the batch. */
  const racing = (db: RelationalStore, before: () => void): RelationalStore => {
    let armed = true;
    return { ...db, prepare: db.prepare.bind(db), batch: async (statements) => { if (armed && statements.length > 1) { armed = false; before(); } return db.batch(statements); } } as RelationalStore;
  };

  it('does not move search when a source arrives between the completion check and its batch', async () => {
    const t = await built(selfHosted);
    await t.fetch(await asOwnerPost(t.env().db, '/api/embedding/switch', { ...t.otherSize, confirm: true }));
    const env = t.env();
    // Build every source and calibrate, without letting a step complete the switch.
    for (let i = 0; i < 20; i++) await reconcileEmbedding({ db: env.db, blobs: env.blobs, vectors: env.vectors!, provider: (await env.embeddingProvider!())!,
      building: (await env.embeddingProviderFor!({ 'embedding.provider': t.otherSize.provider, 'embedding.model': t.otherSize.model, 'embedding.base_url': t.otherSize.endpoint })).provider!,
      retain: [t.currentKey], calibrate: (await embeddingWorkPlan(env, 3_000))!.switching! }, PROJECT, 3_000 + i);
    const raced = { ...env, db: racing(env.db, () => t.spore('late', 'architecture arriving late')) };
    expect(await completeEmbeddingSwitch(raced, 4_000)).toBe(false);
    expect(await status(t)).toMatchObject({ state: 'building' });
    expect(JSON.parse(storedModel(t)!)).toBe(t.start.model);
  });

  it('refuses a settings write when a switch starts between its check and its batch', async () => {
    const t = hosted();
    const db = racing(sqliteRelationalStore(t.sqlite), () => t.sqlite.run(`INSERT INTO embedding_switches (slot, id, provider, model, endpoint, model_key, from_model_key, estimated_tokens, estimated_sources, progressed_at, state, reason, started_at, started_by, updated_at)
      VALUES ('deployment', 'raced', 'workers-ai', '@cf/baai/bge-base-en-v1.5', NULL, 'k2', 'k1', 0, 0, 1, 'building', NULL, 1, 'mem_machine_1', 1)`));
    const written = await settingsWriter(db, { target: 'cloudflare' }).setEmbedding({ provider: 'workers-ai', model: '@cf/baai/bge-large-en-v1.5' }, 'mem_machine_1', 5_000);
    expect(written).toEqual({ applied: false, refusal: { reason: 'invalid_value', leaf: 'embedding.provider', detail: switchUnderWay('@cf/baai/bge-base-en-v1.5'), next: expect.stringContaining('GET /api/embedding/switch') } });
    expect(storedModel(t)).toBeUndefined();
  });
});

describe('a recovered copy', () => {
  it('holds the switch it carries, saying why, so it spends nothing until an admin resumes it', async () => {
    const t = await built(selfHosted);
    await t.fetch(await asOwnerPost(t.env().db, '/api/embedding/switch', { ...t.otherSize, confirm: true }));
    await holdRecoveredSwitch(t.env().db, 9_000);
    expect(await status(t)).toMatchObject({ state: 'paused', reason: RECOVERED_SWITCH });
    const asked = t.models.calls.get(t.otherSize.model) ?? 0;
    await t.step(9_100);
    expect(t.models.calls.get(t.otherSize.model) ?? 0).toBe(asked);
  });
});

describe('reconcile while a switch stands', () => {
  it('retires no vector of a retained model, whichever model writes', async () => {
    const t = await built(selfHosted);
    const env = t.env();
    const other = { modelKey: 'other-model', embed: async (text: string) => vectorFor(text, 8) };
    // The new model writing alone, as it does while no current model can be reached, keeps the current model's vectors.
    for (let i = 0; i < 6; i++) await reconcileEmbedding({ db: env.db, blobs: env.blobs, vectors: env.vectors!, provider: other, retain: [t.currentKey] }, PROJECT, 2_000 + i);
    expect(receipts(t, t.currentKey)).toEqual([{ ready: 1, n: 3 }]);
    expect(receipts(t, 'other-model')).toEqual([{ ready: 1, n: 3 }]);
    // The current model writing with the new one building keeps both.
    const current = (await env.embeddingProvider!())!;
    for (let i = 0; i < 6; i++) await reconcileEmbedding({ db: env.db, blobs: env.blobs, vectors: env.vectors!, provider: current, building: other }, PROJECT, 3_000 + i);
    expect(receipts(t, t.currentKey)).toEqual([{ ready: 1, n: 3 }]);
    expect(receipts(t, 'other-model')).toEqual([{ ready: 1, n: 3 }]);
  });
});

for (const make of [hosted, selfHosted]) {
  describe(`embedding diagnostic privacy on ${make.name}`, () => {
    for (const leak of DIAGNOSTIC_PAYLOADS) {
      it(`stores no ${leak.name} in switch reasons or returned diagnostics`, async () => {
        const t = await built(make);
        await t.fetch(await asOwnerPost(t.env().db, '/api/embedding/switch', { ...t.otherSize, confirm: true }));
        t.models.failing.set(t.otherSize.model, { status: 503, words: leak.command });
        await t.step(2_000);
        const stored = JSON.stringify([t.sqlite.query('SELECT reason FROM embedding_switches').all(), t.sqlite.query('SELECT reason FROM embedding_source_failures').all(), await status(t)]);
        for (const secret of leak.secrets) expect(stored).not.toContain(secret);
        const waiting = (await status(t))!;
        expect(waiting.state).toBe('building');
        if (t.name === 'hosted' && leak.command.includes('3010')) {
          expect(waiting.retryAt).toBeNull();
          expect(stored).toContain('model_refused');
        } else if (!leak.command.includes('4006')) expect(waiting.retryAt).toBe(62_000);
      });
    }
  });
}
