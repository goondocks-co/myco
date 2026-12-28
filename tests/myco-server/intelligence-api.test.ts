/**
 * The product surface over generated intelligence.
 *
 * #991's acceptance is that an empty result is distinguishable from a failed
 * one. Every collection here answers 200 with an empty list for a Project that
 * has generated nothing, and 404 only when the Project is not one this caller
 * may see — so "the task has not run" never reads as "the Project is gone".
 */
import { describe, expect, it } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import { asOwner, OWNER_ENV } from './helpers/owner.js';
import worker from '@myco-server-worker/index.js';
import { insertSpore } from '@myco-server-worker/db/spores/records.js';
import { resolveSpore } from '@myco-server-worker/db/spores/lifecycle.js';

const AGENT = 'agent_1';
const NOW = 1_700_000_000_000;

async function harness() {
  const fixture = sqliteEnv();
  const env = { ...fixture.env, ...OWNER_ENV };
  fixture.sqlite.query(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'proj_1', ?)`).run(NOW);
  fixture.sqlite.query(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES (?, 'a', 'built-in', 1, ?)`).run(AGENT, NOW);
  const get = async (path: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await worker.fetch(await asOwner(fixture.db, path), env);
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { ...fixture, env, get, scope: { projectId: 'proj_1' } };
}

const spore = (id: string, over: Record<string, unknown> = {}) => ({
  id, agentId: AGENT, sessionId: null, observationType: 'gotcha',
  content: `body of ${id}`, context: null, filePath: null, tags: null,
  contentHash: null, properties: null, author: null, createdAt: NOW, ...over,
});

describe('an empty answer is not a missing one', () => {
  it('answers 404 for a Project this caller cannot see, never an empty list', async () => {
    const { get } = await harness();
    for (const path of ['/api/projects/absent/spores']) {
      expect((await get(path)).status).toBe(404);
    }
  });
});

describe('spores through the product surface', () => {
  it('shows a retired spore its replacement rather than a dead end', async () => {
    const { get, db, scope } = await harness();
    await insertSpore(db, scope, spore('old'));
    await insertSpore(db, scope, spore('new'));
    await resolveSpore(db, scope, { status: 'superseded', event: {
      id: 're1', agentId: AGENT, sporeId: 'old', action: 'supersede',
      newSporeId: 'new', reason: null, sessionId: null, author: null, createdAt: NOW,
    }, now: NOW });

    const { body } = await get('/api/projects/proj_1/spores/old');
    expect(body.supersededBy).toEqual(['new']);
    expect((await get('/api/projects/proj_1/spores/new')).body).toMatchObject({ supersededBy: [], supersedes: ['old'] });
  });

  it('continues a session\'s spores after the last row shown by cursor, so a spore written between pages is neither repeated nor ends the walk early', async () => {
    const { get, db, sqlite, scope } = await harness();
    sqlite.query(`INSERT INTO sessions (project_id, session_id, created_by_token_id, first_received_at, last_received_at)
      VALUES ('proj_1', 'sess_a', 'tok', ?, ?)`).run(NOW, NOW);
    for (let i = 0; i < 5; i += 1) await insertSpore(db, scope, spore(`s${i}`, { sessionId: 'sess_a', createdAt: NOW + i }));
    await insertSpore(db, scope, spore('elsewhere', { createdAt: NOW + 2 }));
    type Answer = { spores: { id: string }[]; cursor: string | null; total: number };
    const walk = async (path: string) => (await get(path)).body as unknown as Answer;
    const base = '/api/projects/proj_1/spores?session=sess_a&limit=2';

    const first = await walk(base);
    expect([first.spores.map((s) => s.id), first.total]).toEqual([['s4', 's3'], 5]);
    // A newer spore arrives, and an imported one older than the cursor is backfilled, before the next page is read.
    await insertSpore(db, scope, spore('arrived', { sessionId: 'sess_a', createdAt: NOW + 10 }));
    await insertSpore(db, scope, spore('backfilled', { sessionId: 'sess_a', createdAt: NOW - 1 }));
    const seen = [...first.spores.map((s) => s.id)];
    let cursor = first.cursor;
    while (cursor !== null) {
      const next = await walk(`${base}&cursor=${encodeURIComponent(cursor)}`);
      seen.push(...next.spores.map((s) => s.id));
      cursor = next.cursor;
    }
    expect(seen).toEqual(['s4', 's3', 's2', 's1', 's0', 'backfilled']);
    // The total counts what the filters match as each page is read; it does not end the walk.
    expect((await walk(base)).total).toBe(7);
  });
});

describe('replaying a spore resolution', () => {
  it('moves nothing when the event is already recorded, so a later change stands', async () => {
    const { db, sqlite, scope } = await harness();
    await insertSpore(db, scope, spore('old'));
    await insertSpore(db, scope, spore('new'));
    const event = { id: 're1', agentId: AGENT, sporeId: 'old', action: 'supersede' as const, newSporeId: 'new', reason: null, sessionId: null, author: null, createdAt: NOW - 5 };
    expect(await resolveSpore(db, scope, { status: 'superseded', event: event, now: NOW - 5 })).toBe(true);
    sqlite.run(`UPDATE spores SET status = 'active', updated_at = ? WHERE id = 'old'`, [NOW]);
    expect(await resolveSpore(db, scope, { status: 'superseded', event: event, now: NOW + 5 })).toBe('duplicate');
    expect(sqlite.query(`SELECT status, updated_at FROM spores WHERE id = 'old'`).get()).toEqual({ status: 'active', updated_at: NOW });
    expect(sqlite.query(`SELECT COUNT(*) AS n, MAX(created_at) AS at FROM resolution_events`).get()).toEqual({ n: 1, at: NOW - 5 });
  });
});
