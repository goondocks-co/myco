/**
 * A Project's release provenance: the one writer of its settings, and the
 * scheduled check that reads the Project's connected repository and classifies
 * captured session commits against a modelled GitHub — changed, unchanged,
 * unknown and unavailable outcomes, preserved history, and bounded reads.
 */
import { describe, expect, it } from 'bun:test';
import {
  checkProject, reconcileReleaseProvenance, releaseProvenance, ReleaseProvenanceConflictError, ReleaseProvenanceInputError,
  type ReleaseProvenanceWrite,
} from '@myco-server-worker/core/release-provenance.js';
import { projectRepositories } from '@myco-server-worker/core/repositories.js';
import type { OutboundFetch } from '@myco-server-worker/core/adapters.js';
import { getReleaseState } from '@myco-server-worker/core/provenance.js';
import worker from '@myco-server-worker/index.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { asOwner, asOwnerPost, OWNER_ENV } from './helpers/owner.js';
import { issueMemberToken } from './helpers/member-token.js';
import { memberHeaders } from './helpers/fixtures.js';
import { A, B, C, D, M, MISSING, REPO, X, fakeGithub, type Repo } from './helpers/github-fake.js';
import { GIT_STATUS_UNREADABLE } from '@myco-server-worker/ingest/projections.js';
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

describe('release provenance settings', () => {
  it('describes an unconfigured Project with the connected repository every check would read', async () => {
    const r = await rig();
    expect(await r.store.describe(P)).toMatchObject({ enabled: false, revision: null, repository: { url: SOURCE_URL, branch: 'main' }, check: null });
  });

  it('refuses a stale revision and changes nothing', async () => {
    const r = await rig();
    const first = await r.store.save(P, settings(), 'mem_1', 1);
    await expect(r.store.save(P, settings({ revision: null }), 'mem_1', 2)).rejects.toBeInstanceOf(ReleaseProvenanceConflictError);
    expect((await r.store.describe(P)).revision).toBe(first.revision);
  });

  it('refuses settings that could not be checked', async () => {
    const r = await rig();
    for (const bad of [
      settings({ productionRefs: [], integrationRefs: [] }),
      settings({ productionRefs: ['refs/tags/../x'] }), settings({ maxLookups: 0 }), settings({ maxLookups: 1001 }),
      settings({ packageMap: [{ pathGlob: '', tagPattern: 'v*' }] }),
    ]) await expect(r.store.save(P, bad, 'mem_1', 1)).rejects.toBeInstanceOf(ReleaseProvenanceInputError);
    expect(r.sqlite.query('SELECT COUNT(*) AS n FROM project_release_provenance').get()).toEqual({ n: 0 });
  });
});

function ownerReleaseRepo(): Repo {
  const tags = ['refs/tags/myco/v2.0.0', 'refs/tags/myco/v1.4.0',
    ...Array.from({ length: 13 }, (_, line) => `refs/tags/myco/v0.${19 + line}.0`)];
  return { tags, contains: { ...Object.fromEntries(tags.map(tag => [tag, []])), main: [] }, commits: [], pulls: {} };
}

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

  it('names a refused read by GitHub’s signals: a rate limit, or a rejected App token', async () => {
    const secondary = JSON.stringify({ message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' });
    for (const [name, reads, failure] of [
      ['429', answering(429), 'rate_limited'], ['secondary limit message', answering(403, {}, secondary), 'rate_limited'],
      ['retry-after', answering(403, { 'retry-after': '60' }), 'rate_limited'], ['bare 403', answering(403), 'credential_rejected'],
    ] as const) {
      const r = await rig();
      await r.store.save(P, settings(), 'mem_1', 1);
      await reconcileReleaseProvenance(r.app(reads), 100 * MIN);
      expect({ name, check: (await r.store.describe(P)).check }).toMatchObject({ name, check: { status: 'unavailable', failure, lookups: 1 } });
    }
  });

  it('records why and reads nothing while the account neither owns the App nor is approved, or no repository is connected', async () => {
    const r = await rig();
    await r.store.save(P, settings(), 'mem_1', 1);
    const seen: string[] = [];
    r.sqlite.run('DELETE FROM github_app_accounts');
    r.github.state.appOwner = { id: 1, login: 'someone-else', type: 'Organization' };
    await reconcileReleaseProvenance(env(r, REPO, seen), 100 * MIN);
    expect((await r.store.describe(P)).check).toMatchObject({ status: 'unavailable', failure: 'account_not_approved', lookups: 0 });
    const connection = (await projectRepositories(r.app()).describe(P))!;
    await projectRepositories(r.app()).remove(P, connection.revision, 'mem_owner', 1);
    await r.store.requestCheck(P, 150 * MIN);
    await reconcileReleaseProvenance(env(r, REPO, seen), 150 * MIN);
    expect((await r.store.describe(P)).check).toMatchObject({ status: 'unavailable', failure: 'repository_not_connected', lookups: 0 });
    expect(seen).toEqual([]);
    expect(r.github.state.issued).toHaveLength(1);
  });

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

  it('classifies every captured commit, carries it to the session spores, and records a complete check', async () => {
    const { r } = await configured();
    const auth: Array<string | null> = [];
    const { changed } = await reconcileReleaseProvenance(env(r, REPO, [], auth), 100 * MIN);
    expect(changed).toBe(5);
    expect(byRecord(r)).toEqual({ s_merged: 'merged_unreleased', s_nowhere: 'not_on_release_line', s_released: 'released', s_squashed: 'released', s_unpushed: 'unknown' });
    expect(await getReleaseState(r.db, SCOPE, 'spore', 'sp_1')).toMatchObject({ state: 'released', basisRef: 'refs/tags/a/v1.2.0' });
    const view = await r.store.describe(P);
    expect(view.check).toMatchObject({ status: 'complete', failure: null, counts: { checked: 5, changed: 5, unknown: 1, unknownReasons: { commitMissing: 1 }, unavailable: 0, deferred: 0 }, lastCompleteAt: 100 * MIN });
    const token = r.github.state.issued.at(-1)!;
    expect(token.body).toEqual({ permissions: { contents: 'read', pull_requests: 'read', metadata: 'read' }, repository_ids: [SOURCE.id] });
    expect(auth.every((a) => a === `Bearer ${token.token}`)).toBe(true);
    expect(r.github.state.revoked).toContain(token.token);
    expect(JSON.stringify([rows(r), r.sqlite.query('SELECT * FROM project_release_provenance').all()])).not.toContain(token.token);
  });

  it('waits for the interval, runs on request, and skips commits already classified under unchanged refs', async () => {
    const { r } = await configured();
    await reconcileReleaseProvenance(env(r), 100 * MIN);
    const seen: string[] = [];
    expect((await reconcileReleaseProvenance(env(r, REPO, seen), 101 * MIN)).changed).toBe(0);
    expect(seen).toEqual([]);
    expect(await r.store.requestCheck(P, 102 * MIN)).toBe(true);
    expect((await reconcileReleaseProvenance(env(r, REPO, seen), 102 * MIN)).changed).toBe(0);
    expect(seen.filter((p) => p.startsWith('/compare'))).toEqual([]);
    expect((await r.store.describe(P)).check).toMatchObject({ status: 'complete', counts: { checked: 0 }, lookups: 4 });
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

  it('places a session after its open PR merges and a later tag ships it', async () => {
    const r = await rig();
    const repo = ownerReleaseRepo();
    await r.store.save(P, settings({ productionRefs: ['myco/v*'], packageMap: [] }), 'mem_1', 1);
    const pull = { number: 7, merge_commit_sha: M, merged_at: null as string | null, base: { ref: 'main' } };
    repo.commits.push(C, M);
    repo.pulls[C] = [pull];
    repo.pullCommits = { 7: [C] };
    seedSession(r, 's_open', C);
    await reconcileReleaseProvenance(env(r, repo), 100 * MIN);
    expect(byRecord(r).s_open).toBe('unknown');

    repo.mainHead = A;
    const moved: string[] = [];
    await reconcileReleaseProvenance(env(r, repo, moved), 115 * MIN);
    expect(moved.filter(path => path.startsWith('/compare/'))).toEqual([`/compare/${C}...main`]);

    pull.merged_at = '2026-09-01';
    repo.mainHead = M;
    repo.contains.main.push(M);
    const seen: string[] = [];
    await reconcileReleaseProvenance(env(r, repo, seen), 130 * MIN);
    expect(byRecord(r).s_open).toBe('merged_unreleased');
    expect(seen.some(path => path.startsWith(`/compare/${C}...`))).toBe(false);

    const release = 'refs/tags/myco/v2.0.1';
    repo.tags.push(release);
    repo.contains[release] = [M];
    await reconcileReleaseProvenance(env(r, repo), 145 * MIN);
    expect(byRecord(r).s_open).toBe('released');
  });

  it('drains 200 sessions on 40 squash-merged branches as main advances', async () => {
    const r = await rig();
    const repo = ownerReleaseRepo();
    const pullCommits = repo.pullCommits = {} as Record<number, string[]>;
    await r.store.save(P, settings({ productionRefs: ['myco/v*'], packageMap: [] }), 'mem_1', 1);
    for (let i = 0; i < 200; i += 1) {
      const branch = Math.floor(i / 5);
      const number = branch + 1;
      const head = (2 * branch + (i % 5 < 3 ? 0 : 1)).toString(16).padStart(40, '0');
      const merge = (1000 + branch).toString(16).padStart(40, '0');
      repo.pulls[head] = [{ number, merge_commit_sha: merge, merged_at: '2026-09-01', base: { ref: 'main' } }];
      (pullCommits[number] ??= []).push(head);
      if (!repo.commits.includes(merge)) {
        repo.commits.push(merge);
        if (branch < 20) repo.contains[repo.tags[0]].push(merge);
      }
      seedSession(r, `s${i}`, head, [], 10 + i);
    }
    let lookups = 0;
    let passes = 0;
    for (; passes < 10; passes += 1) {
      const seen: string[] = [];
      repo.mainHead = (2000 + passes).toString(16).padStart(40, '0');
      await reconcileReleaseProvenance(env(r, repo, seen), (100 + 15 * passes) * MIN);
      lookups += seen.length;
      expect(seen.length).toBeLessThanOrEqual(50);
      if ((await r.store.describe(P)).check!.status === 'complete') break;
    }
    expect(Object.values(byRecord(r)).filter(state => state === 'released')).toHaveLength(100);
    expect(Object.values(byRecord(r)).filter(state => state === 'merged_unreleased')).toHaveLength(100);

    repo.mainHead = B;
    await reconcileReleaseProvenance(env(r, repo), (115 + 15 * passes) * MIN);
    expect((await r.store.describe(P)).check).toMatchObject({ status: 'complete', counts: { checked: 0 }, lookups: 3 });
    expect(lookups).toBeLessThanOrEqual(400);
  });

  it('settles a commit GitHub does not hold once, and spends nothing on it again while only main moves', async () => {
    const r = await rig();
    const repo = ownerReleaseRepo();
    await r.store.save(P, settings({ productionRefs: ['myco/v*'], packageMap: [] }), 'mem_1', 1);
    seedSession(r, 's_unpushed', 'e'.repeat(40), [], 1);
    await reconcileReleaseProvenance(env(r, repo), 100 * MIN);
    expect(byRecord(r)).toEqual({ s_unpushed: 'unknown' });
    const seen: string[] = [];
    repo.mainHead = B;
    await reconcileReleaseProvenance(env(r, repo, seen), 115 * MIN);
    expect((await r.store.describe(P)).check).toMatchObject({ status: 'complete', counts: { checked: 0 }, lookups: 3 });
    expect(seen.filter(url => url.includes('e'.repeat(40)))).toEqual([]);
  });

  it('moves past a session that needs more than a full budget and a commit whose lookup fails, leaving their states and saying why', async () => {
    const r = await rig();
    const repo = ownerReleaseRepo();
    repo.commits.push(A, M);
    repo.contains[repo.tags[0]] = [A];
    repo.pulls[C] = REPO.pulls[C];
    repo.pullCommits = REPO.pullCommits;
    await r.store.save(P, settings({ productionRefs: ['myco/v*'], packageMap: [], maxLookups: 7 }), 'mem_1', 1);
    seedSession(r, 's_expensive', C, [], 1);
    seedSession(r, 's_failing', D, [], 2);
    seedSession(r, 's_good', A, [], 3);
    await reconcileReleaseProvenance(env(r, repo), 100 * MIN);
    // A session that could not be answered keeps the state it had, here none; only its place in the queue is settled.
    expect(await getReleaseState(r.db, SCOPE, 'session', 's_expensive')).toBeNull();
    const github = fakeGithub(repo);
    await reconcileReleaseProvenance(r.app((input, init) => String(input).includes(D)
      ? Promise.resolve(new Response('{}', { status: 502 })) : github(input, init)), 115 * MIN);
    expect(byRecord(r)).toEqual({ s_good: 'released' });
    expect((await r.store.describe(P)).check).toMatchObject({ failure: 'unexpected_response' });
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

  it('stops at the lookup budget, defers the rest, and leaves unchecked sessions as they were', async () => {
    const { r } = await configured();
    const view = await r.store.describe(P);
    await r.store.save(P, settings({ revision: view.revision, maxLookups: 12 }), 'mem_1', 2);
    await reconcileReleaseProvenance(env(r), 100 * MIN);
    const check = (await r.store.describe(P)).check!;
    expect(check).toMatchObject({ status: 'partial', failure: 'budget_exhausted', lookups: 12, counts: { checked: 1, unavailable: 1, deferred: 3 } });
    expect(check.counts!.checked + check.counts!.unavailable + check.counts!.deferred).toBe(5);
    expect(rows(r).filter((x) => x.namespace === 'sessions')).toHaveLength(check.counts!.checked);
  });

  it('checks nothing for a Project with tracking off, and one due Project once under racing wakes', async () => {
    const { r } = await configured();
    const view = await r.store.describe(P);
    await r.store.save(P, settings({ revision: view.revision, enabled: false }), 'mem_1', 2);
    const seen: string[] = [];
    expect((await reconcileReleaseProvenance(env(r, REPO, seen), 100 * MIN)).changed).toBe(0);
    expect(seen).toEqual([]);

    const again = await configured();
    const [first, second] = await Promise.all([
      checkProject(env(again.r), P, 100 * MIN),
      checkProject(env(again.r), P, 100 * MIN),
    ]);
    expect([first, second].sort()).toEqual([0, 5]);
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

describe('release state on every surface', () => {
  it('reads the same state, age and failed latest check over the owner API and MCP', async () => {
    const r = await rig();
    await r.store.save(P, settings(), 'mem_1', 1);
    seedSession(r, 's_merged', B);
    r.sqlite.query("INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco', 'Myco', 'built-in', 1, 1)").run();
    r.sqlite.query(`INSERT INTO spores (project_id, id, agent_id, observation_type, content, created_at, session_id)
      VALUES (?, 'sp_1', 'myco', 'decision', 'provenance agreement probe', 1, 's_merged')`).run(P);
    await reconcileReleaseProvenance(r.app(), 100 * MIN);
    await r.store.requestCheck(P, 150 * MIN);
    await reconcileReleaseProvenance(r.app((async () => new Response('{}', { status: 429 })) as unknown as OutboundFetch), 150 * MIN);

    const expected = {
      state: 'merged_unreleased', confidence: 'medium', ref: 'main', checkedAt: 100 * MIN,
      latestCheck: { status: 'unavailable', failure: 'rate_limited', finishedAt: 150 * MIN },
    };
    const env = { ...r.env, ...OWNER_ENV };
    const http = await (await worker.fetch(await asOwner(r.db, `/api/projects/${P}/sessions/s_merged`), env)).json() as { release: unknown };
    expect(http.release).toMatchObject(expected);

    const { token } = await issueMemberToken(r.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const mcp = async (name: string, args: Record<string, unknown>) => {
      const res = await worker.fetch(new Request('https://s/mcp', { method: 'POST', headers: memberHeaders(token),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), r.env);
      return ((await res.json()) as { result: { structuredContent: { result: any } } }).result.structuredContent.result;
    };
    expect((await mcp('myco_sessions', { op: 'get', id: 's_merged' })).release).toEqual(http.release);

    const found = await mcp('myco_search', { query: 'agreement probe', mode: 'fts', type: 'spore' });
    expect(found.hits[0]).toMatchObject({ id: 'sp_1', release: { state: 'merged_unreleased', ref: 'main', checked_at: 100 * MIN } });
    const httpSearch = await (await worker.fetch(await asOwner(r.db, `/api/projects/${P}/search?q=${encodeURIComponent('agreement probe')}&mode=fts&type=spore`), env)).json() as any;
    expect(httpSearch.hits?.[0]?.release ?? null).toEqual(found.hits[0].release);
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

  it('refuses a second check while one holds the Project', async () => {
    const { r, github, running } = await heldCheck();
    const other: string[] = [];
    expect(await checkProject(r.app(fakeGithub(REPO, other)), P, 100 * MIN)).toBe(0);
    await r.store.requestCheck(P, 101 * MIN);
    expect((await reconcileReleaseProvenance(r.app(fakeGithub(REPO, other)), 101 * MIN)).changed).toBe(0);
    expect(other).toEqual([]);
    github.release();
    expect(await running).toBe(2);
    expect(r.sqlite.query(`SELECT d.lease_id AS leaseId, c.check_status AS status FROM release_check_due d JOIN project_release_provenance c USING (project_id)`).get()).toEqual({ leaseId: null, status: 'complete' });
  });

  it('publishes nothing from a check whose settings were saved while it waited on GitHub', async () => {
    const { r, github, running } = await heldCheck();
    const view = await r.store.describe(P);
    await r.store.save(P, settings({ revision: view.revision, maxLookups: 40 }), 'mem_1', 150 * MIN);
    github.release();
    expect(await running).toBe(0);
    expect(rows(r)).toEqual([]);
    expect((await r.store.describe(P)).check).toMatchObject({ status: null, finishedAt: null, requestedAt: 150 * MIN });
    // The new settings are checked on the next pass.
    const seen: string[] = [];
    await reconcileReleaseProvenance(r.app(fakeGithub(REPO, seen)), 151 * MIN);
    expect((await r.store.describe(P)).check).toMatchObject({ status: 'complete', finishedAt: 151 * MIN });
  });

  it('stops a check at its first fenced-out write, even when the check that took over wrote that session at the same instant', async () => {
    const { r, github, running } = await heldCheck();
    r.sqlite.query('UPDATE release_check_due SET lease_until = 0, next_at = 0').run();
    const unmerged: Repo = { ...REPO, contains: { ...REPO.contains, main: [A, M] } };
    await checkProject(r.app(fakeGithub(unmerged)), P, 100 * MIN);
    const after = rows(r);
    github.release();
    // The held check is mid-way through s_merged (commit B); having lost its claim it reads nothing for s_released (commit A).
    expect({ changed: await running, rows: rows(r), readsForA: github.calls.filter(call => call.includes(A)) })
      .toEqual({ changed: 0, rows: after, readsForA: [] });
  });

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

  it('never presents a session standing on a released start commit as released, and classifies its end commit when captured under unchanged refs', async () => {
    const r = await rig();
    await r.store.save(P, settings(), 'mem_1', 1);
    newSession(r, 's_live');
    addCommit(r, 's_live', 'session_start', A);
    await check(r, 100 * MIN);
    expect(state(r, 's_live')).toMatchObject({ state: 'unknown', basisKind: 'missing_git_evidence', source: `session_start:${A}:unknown` });
    addCommit(r, 's_live', 'session_end', B);
    expect(await check(r, 110 * MIN)).toBe(1);
    const after = state(r, 's_live');
    expect(after).toMatchObject({ state: 'merged_unreleased', source: `session_end:${B}:0` });
    expect(JSON.parse(after.previous!)).toMatchObject({ state: 'unknown', source: `session_start:${A}:unknown`, checked_at: 100 * MIN });
  });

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

  it('reads uncommitted changes at session end as unknown, and never rewrites a released row with no recorded source', async () => {
    const r = await rig();
    await r.store.save(P, settings(), 'mem_1', 1);
    newSession(r, 's_dirty');
    addCommit(r, 's_dirty', 'session_end', A, 1);
    newSession(r, 's_history');
    addCommit(r, 's_history', 'session_end', D);
    r.sqlite.query(`INSERT INTO knowledge_release_state (project_id, id, identity_key, namespace, record_id, state, confidence, checked_at, created_at, evidence_json)
      VALUES (?, 'rs_old', ?, 'sessions', 's_history', 'released', 'high', 5, 5, '{}')`).run(P, `${P}:sessions:s_history`);
    const historical = r.sqlite.query("SELECT * FROM knowledge_release_state WHERE id = 'rs_old'").get();
    await check(r, 100 * MIN);
    expect(state(r, 's_dirty')).toMatchObject({ state: 'unknown', basisKind: 'dirty_worktree' });
    expect(r.sqlite.query("SELECT * FROM knowledge_release_state WHERE record_id = 's_history'").all()).toEqual([historical]);
  });

  it('reads an end whose cleanliness git could not read as unknown, replacing the clean end it followed and keeping the released state', async () => {
    const r = await rig();
    await r.store.save(P, settings(), 'mem_1', 1);
    newSession(r, 's_resumed');
    addCommit(r, 's_resumed', 'session_end', A, 0, 20);
    await check(r, 100 * MIN);
    expect(state(r, 's_resumed')).toMatchObject({ state: 'released', source: `session_end:${A}:0` });
    addCommit(r, 's_resumed', 'session_end', A, 0, 30, GIT_STATUS_UNREADABLE);
    await check(r, 110 * MIN);
    const after = state(r, 's_resumed');
    expect(after).toMatchObject({ state: 'unknown', basisKind: 'missing_git_evidence', source: `session_end:${A}:unknown` });
    expect(JSON.parse(after.previous!)).toMatchObject({ state: 'released', source: `session_end:${A}:0` });
  });

  it('classifies a session again when its package mapping or its changed paths change, and not while they hold', async () => {
    const r = await rig();
    const saved = await r.store.save(P, settings({ packageMap: [{ pathGlob: 'packages/a/', tagPattern: 'refs/tags/a/v*' }] }), 'mem_1', 1);
    newSession(r, 's_mapped');
    addCommit(r, 's_mapped', 'session_end', X);
    newSession(r, 's_late_paths');
    addCommit(r, 's_late_paths', 'session_end', X);
    touch(r, 's_mapped', 'packages/a/x.ts');
    touch(r, 's_late_paths', 'packages/a/x.ts');
    await check(r, 100 * MIN);
    expect([state(r, 's_mapped').state, state(r, 's_late_paths').state]).toEqual(['not_on_release_line', 'not_on_release_line']);

    touch(r, 's_late_paths', 'packages/b/y.ts');
    await check(r, 110 * MIN);
    expect([state(r, 's_mapped').state, state(r, 's_late_paths').state]).toEqual(['not_on_release_line', 'not_on_release_line']);
    expect((await r.store.describe(P)).check?.counts).toMatchObject({ checked: 1 });

    await r.store.save(P, settings({ revision: saved.revision, packageMap: [{ pathGlob: 'packages/a/', tagPattern: 'refs/tags/b/v*' }] }), 'mem_1', 115 * MIN);
    await check(r, 120 * MIN);
    expect([state(r, 's_mapped').state, state(r, 's_late_paths').state]).toEqual(['released', 'released']);

    await check(r, 130 * MIN);
    expect((await r.store.describe(P)).check?.counts).toMatchObject({ checked: 0 });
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

describe('stored data that cannot be read', () => {
  it('names unreadable settings, runs no check, and keeps every state', async () => {
    const r = await rig();
    await r.store.save(P, settings(), 'mem_1', 1);
    seedSession(r, 's_merged', B);
    await reconcileReleaseProvenance(r.app(fakeGithub(REPO)), 100 * MIN);
    const before = rows(r);
    r.sqlite.query("UPDATE project_release_provenance SET production_refs = 'not json', check_requested_at = ?").run(200 * MIN);
    expect((await r.store.describe(P)).problem).toBe('stored_settings_unreadable');
    const seen: string[] = [];
    await reconcileReleaseProvenance(r.app(fakeGithub(REPO, seen)), 200 * MIN);
    expect(seen).toEqual([]);
    expect(rows(r)).toEqual(before);
    const status = r.sqlite.query('SELECT check_status AS status, check_failure AS failure FROM project_release_provenance').get();
    expect(status).toEqual({ status: 'unavailable', failure: 'stored_settings_unreadable' });
  });

  it('reads a session whose changed paths cannot be read yet as unknown rather than as a session that changed nothing', async () => {
    const r = await rig();
    await r.store.save(P, settings(), 'mem_1', 1);
    seedSession(r, 's_paths', X, ['packages/b/y.ts']);
    // A restore set the session's document converting again: its paths are not in the catalog until it is live.
    r.sqlite.query("UPDATE session_documents SET state = 'convert', generation = NULL WHERE session_id = 's_paths'").run();
    await reconcileReleaseProvenance(r.app(fakeGithub(REPO)), 100 * MIN);
    expect(byRecord(r).s_paths).toBe('unknown');
    expect((await r.store.describe(P)).check).toMatchObject({ status: 'complete', counts: { checked: 1, unknown: 1, unknownReasons: { pathsUnreadable: 1 } } });

    const tag = 'refs/tags/b/v2.0.1';
    const tagged = { ...REPO, tags: [...REPO.tags, tag], contains: { ...REPO.contains, [tag]: [X] } };
    await reconcileReleaseProvenance(r.app(fakeGithub(tagged)), 115 * MIN);
    expect((await r.store.describe(P)).check?.counts?.checked).toBe(0);
    r.sqlite.query("UPDATE session_documents SET state = 'live', generation = 1 WHERE session_id = 's_paths'").run();
    await reconcileReleaseProvenance(r.app(fakeGithub(tagged)), 130 * MIN);
    expect(byRecord(r).s_paths).toBe('released');
  });
});
