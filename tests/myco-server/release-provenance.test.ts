/**
 * A Project's release provenance: the one writer of its settings, and the
 * scheduled check that reads the Project's connected repository and classifies
 * captured session commits against a modelled GitHub — changed, unchanged,
 * unknown and unavailable outcomes, preserved history, and bounded reads.
 */

import { describe, expect, it } from 'bun:test';
import { checkProject, reconcileReleaseProvenance, releaseProvenance, type ReleaseProvenanceWrite } from '@myco-server-worker/core/release-provenance.js';
import { projectRepositories } from '@myco-server-worker/core/repositories.js';
import type { OutboundFetch } from '@myco-server-worker/core/adapters.js';
import { getReleaseState } from '@myco-server-worker/core/provenance.js';
import { runTick, tickPacer } from '@myco-server-worker/core/tick.js';
import worker from '@myco-server-worker/index.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { asOwner, asOwnerPost, OWNER_ENV } from './helpers/owner.js';

import { A, B, C, D, MISSING, REPO, fakeGithub, type Repo } from './helpers/github-fake.js';

import { connectRepository, githubFixture, OPERATOR, SOURCE, SOURCE_URL, withReads } from './helpers/github-app.js';

const P = 'proj_1';
const SCOPE = { projectId: P };
const MIN = 60_000;

/**
 * A Project connected to the fixture's repository through the App. `app(reads)` answers App requests from the
 * fixture and repository reads from `reads`.
 */
async function rig() {
  const r = sqliteEnv();
  const github = githubFixture();
  const app = (reads: OutboundFetch = fakeGithub(REPO)) => withReads(r.serverEnv, github, reads);
  await connectRepository(app(), P);
  return { ...r, github, app, store: releaseProvenance(r.db) };
}

const settings = (over: Partial<ReleaseProvenanceWrite> = {}): ReleaseProvenanceWrite => ({
  revision: null, enabled: true,
  productionRefs: ['refs/tags/a/v*', 'refs/tags/b/v*'], integrationRefs: ['origin/main'],
  packageMap: [{ pathGlob: 'packages/a/', tagPattern: 'refs/tags/a/v*' }, { pathGlob: 'packages/b/', tagPattern: 'refs/tags/b/v*' }],
  includeUnknown: true, maxLookups: 50, ...over,
});

/** Records a tool call that touched `file` in the session's live document catalog: its path, and one more call. */
type Rig = Awaited<ReturnType<typeof rig>>;
function touch(r: Rig, sessionId: string, file: string) {
  r.sqlite.query(`INSERT INTO session_documents (project_id, session_id, state, generation, updated_at) VALUES (?, ?, 'live', 1, 1)
    ON CONFLICT (project_id, session_id) DO NOTHING`).run(P, sessionId);
  r.sqlite.query(`INSERT INTO session_paths (project_id, session_id, generation, path, tool_calls, last_at) VALUES (?, ?, 1, ?, 1, 1)
    ON CONFLICT (project_id, session_id, generation, path) DO UPDATE SET tool_calls = tool_calls + 1`).run(P, sessionId, file);
  r.sqlite.query(`UPDATE session_documents SET tool_calls = tool_calls + 1 WHERE project_id = ? AND session_id = ?`).run(P, sessionId);
}

function seedSession(r: Rig, sessionId: string, headSha: string, files: string[] = [], capturedAt = 10) {
  r.sqlite.query(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at)
    VALUES (?, ?, 'machine_1', 'mt_1', 1, 1)`).run(P, sessionId);
  r.sqlite.query(`INSERT INTO knowledge_git_provenance (project_id, identity_key, session_id, capture_point, captured_at, head_sha, status_hash, created_at)
    VALUES (?, ?, ?, 'session_end', ?, ?, '', 10)`).run(P, `session:${sessionId}:session_end`, sessionId, capturedAt, headSha);
  for (const file of files) touch(r, sessionId, file);
}

const rows = (r: Rig) => r.sqlite.query(
  'SELECT namespace, record_id, state, basis_kind, checked_at, created_at, id FROM knowledge_release_state ORDER BY namespace, record_id',
).all() as Array<{ namespace: string; record_id: string; state: string; basis_kind: string; checked_at: number; created_at: number; id: string }>;

const byRecord = (r: Rig) => Object.fromEntries(rows(r).filter((x) => x.namespace === 'sessions').map((x) => [x.record_id, x.state]));

describe('the scheduled release check', () => {
  const env = (r: Rig, repo: Repo = REPO, seen: string[] = [], auth: Array<string | null> = []) => {
    const fetcher = fakeGithub(repo, seen);
    return r.app(((input: RequestInfo | URL, init?: RequestInit) => {
      auth.push(new Headers(init?.headers).get('authorization'));
      return fetcher(input, init);
    }) as OutboundFetch);
  };
  const answering = (status: number, headers: Record<string, string> = {}, body = '{}') =>
    (async () => new Response(body, { status, headers })) as unknown as OutboundFetch;

  async function configured(repo?: Repo) {
    const r = await rig();
    await r.store.save(P, settings(), 'mem_1', 1);
    seedSession(r, 's_released', A, ['/Users/dev/repo/packages/a/src/x.ts']);
    seedSession(r, 's_merged', B);
    seedSession(r, 's_squashed', C);
    seedSession(r, 's_nowhere', D);
    seedSession(r, 's_unpushed', MISSING);
    r.sqlite.query("INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco', 'Myco', 'built-in', 1, 1)").run();
    r.sqlite.query(`INSERT INTO spores (project_id, id, agent_id, observation_type, content, created_at, session_id)
      VALUES (?, 'sp_1', 'myco', 'decision', 'x', 1, 's_released')`).run(P);
    return { r, repo: repo ?? REPO };
  }

  it('publishes nothing from a check whose repository connection changed while it read', async () => {
    const { r } = await configured();
    const reads = fakeGithub(REPO);
    let moved = false;
    await reconcileReleaseProvenance(r.app((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!moved && String(input).includes('/compare/')) {
        moved = true;
        const current = (await projectRepositories(r.app()).describe(P))!;
        await projectRepositories(r.app()).save(P, { installationId: OPERATOR.installationId, repositoryId: SOURCE.id, branch: 'release', revision: current.revision }, 'mem_1', 1);
      }
      return reads(input, init);
    }) as OutboundFetch), 100 * MIN);
    expect(moved).toBe(true);
    expect(rows(r)).toEqual([]);
    expect((await r.store.describe(P)).check).toMatchObject({ finishedAt: null });
    expect([...r.github.state.revoked].sort()).toEqual(r.github.state.issued.map(entry => entry.token).sort());
  });

  it('moves merged work to released when a new tag contains it, and never rewrites a released state', async () => {
    const { r } = await configured();
    await reconcileReleaseProvenance(env(r), 100 * MIN);
    const releasedBefore = rows(r).find((x) => x.record_id === 's_released');
    const tagged: Repo = { ...REPO, tags: [...REPO.tags, 'refs/tags/a/v1.3.0'], contains: { ...REPO.contains, 'refs/tags/a/v1.3.0': [A, B] } };
    const { changed } = await reconcileReleaseProvenance(env(r, tagged), 200 * MIN);
    expect(changed).toBe(1);
    expect(byRecord(r).s_merged).toBe('released');
    expect(rows(r).find((x) => x.record_id === 's_released')).toEqual(releasedBefore!);
    const merged = rows(r).find((x) => x.record_id === 's_merged')!;
    expect(merged.created_at).toBe(100 * MIN);
  });

  it('runs a check a person asks for between two full wakes', async () => {
    const { r } = await configured();
    r.sqlite.run("INSERT OR REPLACE INTO schema_meta(key,value) VALUES('last_request_at',?)", [String(100 * MIN)]);
    const pacer = tickPacer();
    await runTick(env(r), 100 * MIN, { wake: 'clock', pacer });
    const asked = 100 * MIN + 1_000;
    await r.store.requestCheck(P, asked);
    await runTick(env(r), asked, { wake: 'clock', pacer, workRequested: true });
    expect((await r.store.describe(P)).check).toMatchObject({ status: 'complete', finishedAt: asked });
  });

  it('runs a check asked for on a server in deep sleep, also when the request left no activity', async () => {
    const { r } = await configured();
    const pacer = tickPacer();
    const asked = 40 * 24 * 60 * MIN;
    await r.store.requestCheck(P, asked);
    await runTick(env(r), asked, { wake: 'clock', pacer });
    expect((await r.store.describe(P)).check).toMatchObject({ finishedAt: null });
    await runTick(env(r), asked, { wake: 'clock', pacer, workRequested: true });
    expect((await r.store.describe(P)).check).toMatchObject({ status: 'complete', finishedAt: asked });
  });

  it('keeps every state and records why when GitHub refuses the App token', async () => {
    const { r } = await configured();
    await reconcileReleaseProvenance(env(r), 100 * MIN);
    const before = rows(r);
    const refused = r.app(answering(401));
    await r.store.requestCheck(P, 150 * MIN);
    expect((await reconcileReleaseProvenance(refused, 150 * MIN)).changed).toBe(0);
    expect(rows(r)).toEqual(before);
    expect((await r.store.describe(P)).check).toMatchObject({ status: 'unavailable', failure: 'credential_rejected', finishedAt: 150 * MIN, lastCompleteAt: 100 * MIN });
  });
});

describe('release provenance routes', () => {
  it('saves, reads and requests a check over the owner API, and refuses the fields it no longer stores by name', async () => {
    const r = await rig();
    const env = { ...r.env, ...OWNER_ENV };
    const path = `/api/projects/${P}/release-provenance`;
    const refusedCheck = await worker.fetch(await asOwnerPost(r.db, `${path}/check`, {}), env);
    expect(refusedCheck.status).toBe(409);
    const saved = await worker.fetch(new Request(await asOwnerPost(r.db, path, settings()), { method: 'PUT' }), env);
    expect(saved.status).toBe(200);
    const read = await (await worker.fetch(await asOwner(r.db, path), env)).json() as { releaseProvenance: { revision: string; repository: unknown } };
    expect(read.releaseProvenance.repository).toEqual({ url: SOURCE_URL, branch: 'main' });
    for (const field of ['githubRepo', 'credential']) {
      const removed = await worker.fetch(new Request(await asOwnerPost(r.db, path, { ...settings({ revision: read.releaseProvenance.revision }), [field]: null }), { method: 'PUT' }), env);
      expect(await removed.json()).toMatchObject({ reason: expect.stringContaining(`\`${field}\` is no longer accepted`) });
    }
    const stale = await worker.fetch(new Request(await asOwnerPost(r.db, path, settings()), { method: 'PUT' }), env);
    expect(stale.status).toBe(409);
    const invalid = await worker.fetch(new Request(await asOwnerPost(r.db, path, settings({ revision: read.releaseProvenance.revision, maxLookups: 0 })), { method: 'PUT' }), env);
    expect(invalid.status).toBe(400);
    const check = await worker.fetch(await asOwnerPost(r.db, `${path}/check`, {}), env);
    expect(await check.json()).toMatchObject({ requested: true, releaseProvenance: { check: { requestedAt: expect.any(Number) } } });
    expect((await worker.fetch(new Request('https://s' + path, { headers: { 'cf-connecting-ip': '1.2.3.4' } }), env)).status).toBe(401);
    expect((await worker.fetch(await asOwner(r.db, '/api/projects/missing/release-provenance'), env)).status).toBe(404);
  });
});

describe('one check at a time, for the settings it read', () => {
  /** A GitHub whose first compare waits until released, so a check can be held mid-flight. */
  function heldGithub(repo: Repo = REPO) {
    const inner = fakeGithub(repo);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => { reached = resolve; });
    let held = false;
    const calls: string[] = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(String(input));
      if (!held && String(input).includes('/compare/')) { held = true; reached(); await gate; }
      return inner(input, init);
    }) as typeof fetch;
    return { fetcher, release, waiting, calls };
  }

  async function heldCheck() {
    const r = await rig();
    await r.store.save(P, settings(), 'mem_1', 1);
    seedSession(r, 's_merged', B);
    seedSession(r, 's_released', A);
    const github = heldGithub();
    const running = checkProject(r.app(github.fetcher), P, 100 * MIN);
    await github.waiting;
    return { r, github, running };
  }

  it('lets a lapsed lease be taken over, and fences the check that lost it', async () => {
    const { r, github, running } = await heldCheck();
    r.sqlite.query('UPDATE release_check_due SET lease_until = 0, next_at = 0').run();
    expect(await checkProject(r.app(fakeGithub(REPO)), P, 300 * MIN)).toBe(2);
    const after = rows(r);
    github.release();
    expect(await running).toBe(0);
    expect(rows(r)).toEqual(after);
    expect((await r.store.describe(P)).check).toMatchObject({ status: 'complete', finishedAt: 300 * MIN });
  });
});

describe('the source a session state is classified from', () => {
  const addCommit = (r: Rig, sessionId: string, point: 'session_start' | 'turn_end' | 'session_end', headSha: string, dirty = 0, at = 20, error: string | null = null) =>
    r.sqlite.query(`INSERT INTO knowledge_git_provenance (project_id, identity_key, session_id, capture_point, captured_at, head_sha, is_dirty, error, status_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?) ON CONFLICT(project_id, identity_key) DO UPDATE SET head_sha = excluded.head_sha, is_dirty = excluded.is_dirty, error = excluded.error, captured_at = excluded.captured_at`)
      .run(P, `session:${sessionId}:${point}`, sessionId, point, at, headSha, dirty, error, at);
  const newSession = (r: Rig, sessionId: string) => r.sqlite.query(`INSERT INTO sessions
    (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES (?, ?, 'machine_1', 'mt_1', 1, 1)`).run(P, sessionId);
  const state = (r: Rig, sessionId: string) => r.sqlite.query(
    `SELECT state, basis_kind AS basisKind, json_extract(evidence_json, '$.source') AS source, json_extract(evidence_json, '$.previous') AS previous
     FROM knowledge_release_state WHERE record_id = ?`).get(sessionId) as { state: string; basisKind: string; source: string; previous: string | null };
  const check = async (r: Rig, at: number) => { await r.store.requestCheck(P, at); return (await reconcileReleaseProvenance(r.app(fakeGithub(REPO)), at)).changed; };

  it('classifies a resumed session by its latest turn even when an older session end arrives later', async () => {
    const r = await rig();
    await r.store.save(P, settings(), 'mem_1', 1);
    newSession(r, 's_resumed');
    addCommit(r, 's_resumed', 'session_end', A, 0, 20);
    await check(r, 100 * MIN);
    expect(state(r, 's_resumed').state).toBe('released');
    addCommit(r, 's_resumed', 'turn_end', D, 0, 30);
    addCommit(r, 's_resumed', 'session_end', B, 0, 25);
    await check(r, 110 * MIN);
    const after = state(r, 's_resumed');
    expect(after).toMatchObject({ state: 'not_on_release_line', source: `turn_end:${D}:0` });
    expect(JSON.parse(after.previous!)).toMatchObject({ state: 'released', source: `session_end:${A}:0` });
  });

  it('gives a spore or plan recorded after its session was classified the session state, without reading GitHub', async () => {
    const r = await rig();
    await r.store.save(P, settings(), 'mem_1', 1);
    newSession(r, 's_done');
    addCommit(r, 's_done', 'session_end', A);
    await check(r, 100 * MIN);
    expect(state(r, 's_done').state).toBe('released');
    r.sqlite.query("INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco', 'Myco', 'built-in', 1, 1)").run();
    r.sqlite.query(`INSERT INTO spores (project_id, id, agent_id, observation_type, content, created_at, session_id)
      VALUES (?, 'sp_late', 'myco', 'decision', 'x', 200, 's_done')`).run(P);
    r.sqlite.query(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, content_hash, status, created_at, updated_at, token_id, received_at)
      VALUES (?, 'plan_late', 's_done', 'ev_plan', 'machine_1', 'h', 'active', 200, 200, 'mt_1', 200)`).run(P);
    const seen: string[] = [];
    await r.store.requestCheck(P, 110 * MIN);
    await reconcileReleaseProvenance(r.app(fakeGithub(REPO, seen)), 110 * MIN);
    expect(seen.filter((p) => p.startsWith('/compare') || p.startsWith('/commits'))).toEqual([]);
    expect(await getReleaseState(r.db, SCOPE, 'spore', 'sp_late')).toMatchObject({ state: 'released', basisRef: 'refs/tags/a/v1.2.0' });
    expect(await getReleaseState(r.db, SCOPE, 'plan', 'plan_late')).toMatchObject({ state: 'released', basisRef: 'refs/tags/a/v1.2.0' });
  });
});
