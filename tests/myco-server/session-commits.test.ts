/**
 * A session's commit observations through the owner API: the start and end
 * commits its member observed, and the release check that classified one of
 * them. Containment belongs to the observation whose point, commit and
 * cleanliness give the source the check recorded, never to one that merely
 * shares its basis commit.
 */
import { describe, expect, it } from 'bun:test';
import { reconcileReleaseProvenance, releaseProvenance, type ReleaseProvenanceWrite } from '@myco-server-worker/core/release-provenance.js';
import { connectRepository, githubFixture, withReads } from './helpers/github-app.js';
import { GIT_STATUS_UNREADABLE } from '@myco-server-worker/ingest/projections.js';
import worker from '@myco-server-worker/index.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { asOwner, OWNER_ENV } from './helpers/owner.js';
import { A, C, M, REPO, fakeGithub } from './helpers/github-fake.js';

const P = 'proj_1';
const MIN = 60_000;

const settings: ReleaseProvenanceWrite = {
  revision: null, enabled: true, productionRefs: ['refs/tags/a/v*'], integrationRefs: ['origin/main'],
  packageMap: [], includeUnknown: true, maxLookups: 50,
};

async function rig() {
  const r = sqliteEnv();
  const github = githubFixture();
  await connectRepository(withReads(r.serverEnv, github, fakeGithub(REPO)), P);
  const store = releaseProvenance(r.db);
  const session = (projectId: string, sessionId: string) => r.sqlite.query(`INSERT INTO sessions
      (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES (?, ?, 'machine_1', 'mt_1', 1, 1)`)
    .run(projectId, sessionId);
  /** One observation as `sessionCommit` writes it. */
  const observe = (projectId: string, sessionId: string, point: 'session_start' | 'turn_end' | 'session_end', headSha: string,
    o: { at?: number; dirty?: boolean; unreadable?: boolean; branch?: string } = {}) => r.sqlite.query(`INSERT INTO knowledge_git_provenance
      (project_id, identity_key, session_id, capture_point, captured_at, branch, head_sha, is_dirty, error, status_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', 1)
      ON CONFLICT(project_id, identity_key) DO UPDATE SET head_sha = excluded.head_sha, is_dirty = excluded.is_dirty, error = excluded.error, branch = excluded.branch, captured_at = excluded.captured_at`)
    .run(projectId, `session:${sessionId}:${point}`, sessionId, point, o.at ?? (point === 'session_start' ? 10 : 20), o.branch ?? 'main', headSha,
      o.dirty === true ? 1 : 0, o.unreadable === true ? GIT_STATUS_UNREADABLE : null);
  const check = (at: number, outbound: typeof fetch = fakeGithub(REPO)) => reconcileReleaseProvenance(withReads(r.serverEnv, github, outbound), at);
  const commits = async (projectId: string, sessionId: string) => {
    const res = await worker.fetch(await asOwner(r.db, `/api/projects/${projectId}/sessions/${sessionId}/commits`), { ...r.env, ...OWNER_ENV });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { ...r, store, session, observe, check, commits };
}

describe('a session\'s commit observations', () => {
  it('carries a squash release on the end commit it classified, though its basis is the merge commit', async () => {
    const r = await rig();
    await r.store.save(P, settings, 'mem_1', 1);
    r.session(P, 's_1');
    r.observe(P, 's_1', 'session_start', A, { branch: 'feat' });
    r.observe(P, 's_1', 'session_end', C, { branch: 'feat' });
    await r.check(100 * MIN);
    expect(r.sqlite.query('SELECT basis_sha AS basisSha FROM knowledge_release_state WHERE record_id = ?').get('s_1')).toEqual({ basisSha: M });
    expect(await r.commits(P, 's_1')).toEqual({ status: 200, body: {
      range: { visibility: 'not_visible', reason: 'member_report_required' },
      observations: [
        { point: 'session_start', headSha: A, branch: 'feat', changes: 'unreadable', capturedAt: 10 },
        { point: 'session_end', headSha: C, branch: 'feat', changes: 'none', capturedAt: 20 },
      ],
      release: { state: 'released', basisKind: 'github_pr_squash', basisRef: 'refs/tags/a/v1.2.0', releasePrNumber: 7, reason: expect.any(String), checkedAt: 100 * MIN,
        covers: { point: 'session_end', current: true } },
    } });
  });

  it('never reads another project\'s observations, and answers 404 for a session the project does not hold', async () => {
    const r = await rig();
    r.session(P, 's_shared');
    r.session('proj_2', 's_shared');
    r.observe('proj_2', 's_shared', 'session_end', A);
    r.session('proj_2', 's_theirs');
    r.observe('proj_2', 's_theirs', 'session_end', A);
    expect(await r.commits(P, 's_shared')).toEqual({ status: 200, body: { observations: [], release: null, range: { visibility: 'not_visible', reason: 'member_report_required' } } });
    expect((await r.commits(P, 's_theirs')).status).toBe(404);
    expect((await r.commits(P, 's_absent')).status).toBe(404);
  });
});
