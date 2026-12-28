/**
 * Word search across Projects (`GET /api/search`).
 *
 * Naming no Project covers every Project that accepts capture; naming some covers exactly those, and a name that is
 * not a Project answers 404, as a Project's own search does. Each result carries its Project. A member who is not an
 * admin reads it, and the answer is always words alone.
 */
import { reconcileSearchIndex } from '@myco-server-worker/core/search-index.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import { registerBlob } from './helpers/d1.js';
import { MEMBER_SUB, OWNER_ENV, ownerGet, seedMemberRoleAccount } from './helpers/owner.js';

const NOW = 1_700_000_000_000;
const opened: ReturnType<typeof sqliteEnv>[] = [];
afterEach(() => { for (const f of opened.splice(0)) f.sqlite.close(); });

function harness() {
  const fixture = sqliteEnv();
  opened.push(fixture);
  const env = { ...fixture.env, ...OWNER_ENV };
  const { sqlite } = fixture;
  sqlite.run(`INSERT INTO projects (project_id, name, created_at) VALUES ('proj_3', 'c', 0)`);
  sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('agent_1', 'a', 'built-in', 1, ?)`, [NOW]);
  const archive = (project: string) => sqlite.run(`UPDATE projects SET archived_at = ?, archived_by = 'mem_machine_1' WHERE project_id = ?`, [NOW, project]);
  const session = (project: string, id: string, title: string) =>
    sqlite.run(`INSERT INTO sessions (holds_content, project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, started_at, title)
                VALUES (1, ?, ?, 'm1', 'tok_1', ?, ?, ?, ?)`, [project, id, NOW, NOW, NOW, title]);
  const spore = (project: string, id: string, content: string, at = NOW) =>
    sqlite.run(`INSERT INTO spores (project_id, id, agent_id, observation_type, status, content, created_at) VALUES (?, ?, 'agent_1', 'gotcha', 'active', ?, ?)`, [project, id, content, at]);
  const plan = (project: string, key: string, content: string | null, blobKey: string | null = null) =>
    sqlite.run(`INSERT INTO plans (project_id, session_id, plan_key, machine_id, status, title, event_id, token_id, received_at, created_at, updated_at, content_hash, content, blob_key)
                VALUES (?, 's', ?, 'm', 'active', 'plan', ?, 't', ?, ?, ?, 'h', ?, ?)`, [project, key, `ev_${key}`, NOW, NOW, NOW, content, blobKey]);
  const blob = async (project: string, key: string, text: string) => {
    const bytes = new TextEncoder().encode(text);
    await fixture.bucket.put(registerBlob(sqlite, { projectId: project, key, size: bytes.length, tokenId: 't', receivedAt: 1000 }), new Response(bytes).body);
  };
  const get = ownerGet(fixture.db, env);
  const hits = async (path: string) => {
    const { status, body } = await get(path);
    expect({ path, status }).toEqual({ path, status: 200 });
    return (body.hits as Array<{ projectId: string; id: string; type: string }>).map((r) => `${r.projectId}/${r.type}/${r.id}`).sort();
  };
  return { fixture, sqlite, archive, session, spore, plan, blob, get, hits };
}

describe('search across Projects', () => {
  it('keeps the Project of each result apart when two Projects hold the same id', async () => {
    const h = harness();
    h.session('proj_1', 's', 'cobalt one');
    h.session('proj_2', 's', 'cobalt two');
    h.sqlite.run(`INSERT INTO knowledge_release_state (project_id, id, identity_key, namespace, record_id, state, confidence, checked_at, created_at)
                  VALUES ('proj_2', 'rs_1', 'k', 'sessions', 's', 'released', 'high', ?, ?)`, [NOW, NOW]);
    const { body } = await h.get('/api/search?q=cobalt&type=session');
    const byProject = Object.fromEntries(body.hits.map((r: any) => [r.projectId, r]));
    expect(Object.keys(byProject).sort()).toEqual(['proj_1', 'proj_2']);
    expect(byProject.proj_2.release).toMatchObject({ state: 'released', confidence: 'high' });
    expect(byProject.proj_1.release).toBeUndefined();
  });

  it('matches spilled bodies only inside the Projects searched, and counts their backlog alone', async () => {
    const h = harness();
    await h.blob('proj_2', 'body-2', 'deepneedle in two');
    await h.blob('proj_3', 'body-3', 'deepneedle archived');
    h.plan('proj_2', 'pr_2', null, 'body-2');
    h.plan('proj_3', 'pr_3', null, 'body-3');
    h.archive('proj_3');
    expect((await h.get('/api/search?q=deepneedle')).body.coverage.pendingBlobs).toBe(1);
    expect((await h.get('/api/search?q=deepneedle&project=proj_1')).body.coverage.pendingBlobs).toBe(0);
    // One body per pass.
    while ((await reconcileSearchIndex(h.fixture.db, h.fixture.bucket, 1000)).changed > 0);
    expect(await h.hits('/api/search?q=deepneedle')).toEqual(['proj_2/plan/pr_2']);
    expect(await h.hits('/api/search?q=deepneedle&project=proj_1')).toEqual([]);
    expect(await h.hits('/api/search?q=deepneedle&project=proj_3')).toEqual(['proj_3/plan/pr_3']);
    expect((await h.get('/api/search?q=deepneedle')).body.coverage.pendingBlobs).toBe(0);
  });

  it('stops a member\'s walk at each kind of cursor once the Projects it covers change, though as many remain, and continues it when they are the same again', async () => {
    const h = harness();
    seedMemberRoleAccount(h.sqlite);
    h.archive('proj_3');
    for (let i = 0; i < 8; i += 1) h.spore(i % 2 === 0 ? 'proj_1' : 'proj_2', `sp_${i}`, `cobalt ${i}`);
    const page = (order: string, cursor = '') => h.get(`/api/search?q=cobalt&type=spore&limit=2&order=${order}&cursor=${cursor}`, MEMBER_SUB);
    const first = (await page('relevance')).body.nextCursor;
    const held = [['relevance', first], ['relevance', (await page('relevance', first)).body.nextCursor], ['time', (await page('time')).body.nextCursor]] as const;
    const next = async () => { const answers = []; for (const [order, cursor] of held) answers.push(await page(order, cursor)); return answers; };
    h.archive('proj_2');
    h.sqlite.run("UPDATE projects SET archived_at = NULL, archived_by = NULL WHERE project_id = 'proj_3'");
    const stopped = { status: 410, body: { reasonCode: 'cursor_expired', reason: expect.stringContaining('request the first page again') } };
    expect(await next()).toMatchObject([stopped, stopped, stopped]);
    h.archive('proj_3');
    h.sqlite.run("UPDATE projects SET archived_at = NULL, archived_by = NULL WHERE project_id = 'proj_2'");
    expect((await next()).map(({ status, body }) => [status, body.hits?.length])).toEqual([[200, 2], [200, 2], [200, 2]]);
  });
});
