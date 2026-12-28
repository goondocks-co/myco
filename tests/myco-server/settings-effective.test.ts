/**
 * What the settings surface reports as in effect, through the shipped request handler on each target: the hosted
 * embedding default with nothing stored, a stored provider the target does not offer, every self-hosted provider's
 * exact defaults, values refused before storage, reset back to the effective default, and an embedding model whose
 * vectors would not compare with the ones search holds.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import path from 'node:path';
import worker from '@myco-server-worker/index.js';
import type { RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { seededSqlite } from './helpers/d1.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { asOwner, asOwnerPost, asOwnerPut, OWNER_ENV } from './helpers/owner.js';
import type { Database } from 'bun:sqlite';

const WRAP = btoa('e'.repeat(32));
const temporary: string[] = [];
afterAll(() => { for (const dir of temporary) rmSync(dir, { recursive: true, force: true }); });

interface Target { sqlite: Database; db: RelationalStore; fetch(request: Request): Promise<Response>; env?: ServerEnv }

/** The hosted Worker entry, with a Workers AI binding that answers one vector for any model, and any other bindings given. */
function hosted(extra: Record<string, string> = {}): Target {
  const e = sqliteEnv();
  const bindings = { ...e.env, ...OWNER_ENV, ...extra, SECRET_WRAP_KEY: { get: async () => WRAP }, AI: { run: async () => ({ data: [[1, 0]] }) } };
  return { sqlite: e.sqlite, db: e.db, fetch: (request) => worker.fetch(request, bindings, e.deferred) };
}

/** The self-hosted server over its own store. */
function selfHosted(): Target {
  const sqlite = seededSqlite();
  const dir = mkdtempSync(path.join(tmpdir(), 'myco-settings-effective-'));
  temporary.push(dir);
  const env = serverEnvFromBunConfig({ sqlite, blobDir: path.join(dir, 'blobs'), ...OWNER_ENV, SECRET_WRAP_KEY: WRAP });
  const server = createServer({ now: () => Date.now(), sourceOf: () => '1.2.3.4', fetchImpl: fetch });
  return { sqlite, db: env.db, env, fetch: (request) => server.handleRequest(request, env) };
}

const json = async (response: Response): Promise<Record<string, unknown>> => response.json() as Promise<Record<string, unknown>>;
const put = async (t: Target, leaf: string, value: unknown) => t.fetch(await asOwnerPut(t.db, `/api/settings/${leaf}`, { value }));
const reset = async (t: Target, leaf: string) =>
  t.fetch(new Request(`https://s/api/settings/${leaf}`, { method: 'DELETE', headers: Object.fromEntries((await asOwnerPost(t.db, `/api/settings/${leaf}`)).headers) }));
async function rows(t: Target): Promise<Map<string, Record<string, unknown>>> {
  const answer = await json(await t.fetch(await asOwner(t.db, '/api/settings')));
  return new Map((answer.leaves as Array<Record<string, unknown>>).map((row) => [String(row.leaf), row]));
}
const stored = (t: Target, leaf: string): unknown => {
  const held = t.sqlite.query(`SELECT value FROM deployment_settings WHERE leaf = ?`).get(leaf) as { value: string } | null;
  return held === null ? undefined : JSON.parse(held.value);
};

describe('embedding in effect', () => {
  it('holds every change of the model while search holds results, leaving the stored choice and every result as they were', async () => {
    const t = hosted();
    const receipt = (key: unknown[], id: string) => t.sqlite.run(`INSERT INTO embedding_receipts (project_id, model_key, id, type, record_id, revision, ready, updated_at) VALUES ('proj_1', ?, ?, 'spore', ?, 'r1', 1, 1)`, [JSON.stringify(key), id, id]);
    receipt(['cloudflare', '@cf/baai/bge-m3'], 'v1');
    receipt(['cloudflare', '@cf/baai/bge-m3'], 'v2');
    const receipts = () => t.sqlite.query(`SELECT model_key, id, ready FROM embedding_receipts ORDER BY id`).all();
    const held = receipts();
    const choices = (await json(await t.fetch(await asOwner(t.db, '/api/settings')))).embedding as { switchable: boolean; providers: Array<{ id: string; models: Array<{ id: string; refusal: string | null }> }> };
    const workersAi = Object.fromEntries(choices.providers.find((p) => p.id === 'workers-ai')!.models.map((m) => [m.id, m.refusal]));
    expect(choices.switchable).toBe(false);
    expect(workersAi['@cf/baai/bge-m3']).toBeNull();
    expect(workersAi['@cf/baai/bge-large-en-v1.5']).toMatch(/rebuilds search for every source/);
    expect(workersAi['@cf/pfnet/plamo-embedding-1b']).toMatch(/too large for search/);
    for (const request of [
      () => put(t, 'embedding.model', '@cf/baai/bge-large-en-v1.5'),
      () => put(t, 'embedding.provider', 'openrouter'),
      async () => t.fetch(await asOwnerPut(t.db, '/api/embedding', { provider: 'openrouter', model: 'baai/bge-m3' })),
      async () => t.fetch(await asOwnerPut(t.db, '/api/embedding', { provider: 'workers-ai', model: '@cf/qwen/qwen3-embedding-0.6b' })),
    ]) {
      const answer = await request();
      expect(answer.status).toBe(400);
      expect(String((await json(answer)).detail)).toBe('Switching the embedding model rebuilds search for every source. Choose Switch to this model to rebuild it in the background while search keeps using the current one');
    }
    expect([stored(t, 'embedding.provider'), stored(t, 'embedding.model')]).toEqual([undefined, undefined]);
    expect(receipts()).toEqual(held);
    const same = await t.fetch(await asOwnerPut(t.db, '/api/embedding', { provider: 'workers-ai', model: '@cf/baai/bge-m3' }));
    expect(await json(same)).toEqual({ applied: true });
  });

  it('keeps a self-hosted OpenAI endpoint of its own in use without the key, reported invalid, until it is reset', async () => {
    const t = selfHosted();
    t.sqlite.run(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('embedding.provider', '"openai"', 1, 'historic'), ('embedding.base_url', '"https://proxy.internal/v1"', 1, 'historic')`);
    await t.fetch(await asOwnerPut(t.db, '/api/secrets/openai', { value: 'openai-key-for-the-test' }));
    const leaves = await rows(t);
    expect(leaves.get('embedding.base_url')).toMatchObject({ state: 'invalid', effective: 'https://proxy.internal/v1', reason: expect.stringContaining('without your OpenAI key') });
    let request: Request | undefined;
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => { request = new Request(url, init); return Response.json({ data: [{ embedding: [1, 0] }] }); }) as typeof fetch;
    try { await (await t.env!.embeddingProvider!())!.embed('query'); } finally { globalThis.fetch = original; }
    expect(request!.url).toBe('https://proxy.internal/v1/embeddings');
    expect(request!.headers.get('authorization')).toBeNull();
    expect((await t.env!.embeddingProvider!())!.modelKey).toBe(JSON.stringify(['openai', 'text-embedding-3-small', 'https://proxy.internal/v1/embeddings']));
    t.sqlite.run(`INSERT INTO embedding_receipts (project_id, model_key, id, type, record_id, revision, ready, updated_at) VALUES ('proj_1', ?, 'v1', 'spore', 's1', 'r1', 1, 1)`,
      [JSON.stringify(['openai', 'text-embedding-3-small', 'https://proxy.internal/v1/embeddings'])]);
    expect((await reset(t, 'embedding.base_url')).status).toBe(400);
    expect(stored(t, 'embedding.base_url')).toBe('https://proxy.internal/v1');
    t.sqlite.run(`DELETE FROM embedding_receipts`);
    expect(await json(await reset(t, 'embedding.base_url'))).toEqual({ applied: true });
    expect((await t.env!.embeddingProvider!())!.modelKey).toBe(JSON.stringify(['openai', 'text-embedding-3-small', 'https://api.openai.com/v1/embeddings']));
  });
});
