import { afterEach, describe, expect, it } from 'bun:test';
import { releaseProvenance, reconcileReleaseProvenance, type ReleaseProvenanceWrite } from '@myco-server-worker/core/release-provenance.js';
import { reconcileEmbedding } from '@myco-server-worker/core/embedding/reconcile.js';
import { hasEmbeddingWork } from '@myco-server-worker/core/embedding/work.js';
import type { EmbeddingProvider } from '@myco-server-worker/core/embedding/provider.js';
import { configureSqliteLibrary } from '../../packages/myco-server/src/platform/bun/sqlite-library.js';
import { sqliteVectorStore } from '../../packages/myco-server/src/platform/bun/vectors.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { A, B, D, MISSING, REPO, fakeGithub, type Repo } from './helpers/github-fake.js';
import { connectRepository, githubFixture, withReads } from './helpers/github-app.js';

configureSqliteLibrary();
const P = 'proj_1';
const MIN = 60_000;
const opened: ReturnType<typeof sqliteEnv>[] = [];
afterEach(() => { for (const f of opened.splice(0)) f.sqlite.close(); });

type Revision = { type: string; record_id: string; revision: string };

function fixture() {
  const f = sqliteEnv(); opened.push(f);
  const insert = (table: string, row: Record<string, unknown>) => f.sqlite.query(
    `INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map(() => '?').join(',')})`,
  ).run(...Object.values(row) as never[]);
  insert('agents', { id: 'myco', name: 'Myco', source: 'built-in', enabled: 1, created_at: 1 });
  const revisions = () => f.sqlite.query('SELECT type, record_id, revision FROM embedding_versions ORDER BY type, record_id').all() as Revision[];
  const revisionOf = (type: string, recordId: string) => revisions().find((r) => r.type === type && r.record_id === recordId)?.revision;
  return { ...f, insert, revisions, revisionOf };
}

function seedSessionRecords(f: ReturnType<typeof fixture>, sessionId: string) {
  f.insert('sessions', { project_id: P, session_id: sessionId, machine_id: 'machine_1', created_by_token_id: 'mt_1', first_received_at: 1, last_received_at: 1,
    title: `Title ${sessionId}`, summary: `Summary of ${sessionId}`, started_at: 1, ended_at: 2 });
  f.insert('spores', { project_id: P, id: `sp_${sessionId}`, agent_id: 'myco', session_id: sessionId, observation_type: 'decision', content: `Decision in ${sessionId}`, created_at: 3 });
  f.insert('plans', { project_id: P, plan_key: `plan_${sessionId}`, session_id: sessionId, event_id: `ev_${sessionId}`, machine_id: 'machine_1', title: 'Plan',
    content: `Plan of ${sessionId}`, content_hash: `h_${sessionId}`, status: 'active', created_at: 4, updated_at: 4, token_id: 'mt_1', received_at: 4 });
}

describe('the release check re-embeds only what changed state', () => {
  const settings: ReleaseProvenanceWrite = {
    revision: null, enabled: true,
    productionRefs: ['refs/tags/a/v*', 'refs/tags/b/v*'], integrationRefs: ['origin/main'], packageMap: [],
    includeUnknown: true, maxLookups: 50,
  };

  async function configured() {
    const f = fixture();
    const github = githubFixture();
    await connectRepository(withReads(f.serverEnv, github, fakeGithub(REPO)), P);
    const store = releaseProvenance(f.db);
    await store.save(P, settings, 'mem_1', 1);
    // Released, merged but unreleased, on no release line, and not on GitHub at all.
    for (const [sessionId, headSha] of [['s_released', A], ['s_merged', B], ['s_nowhere', D], ['s_unpushed', MISSING]] as const) {
      seedSessionRecords(f, sessionId);
      f.insert('knowledge_git_provenance', { project_id: P, identity_key: `session:${sessionId}:session_end`, session_id: sessionId, capture_point: 'session_end',
        captured_at: 10, head_sha: headSha, is_dirty: 0, status_hash: '', created_at: 10 });
    }
    const provider: EmbeddingProvider = { modelKey: 'test-model', embed: async () => [1, 0] };
    const context = { db: f.db, blobs: f.bucket, vectors: sqliteVectorStore(f.sqlite), provider };
    const embedAll = async (now: number) => {
      for (let i = 0; i < 100; i++) if ((await reconcileEmbedding(context, P, now)).phase === 'settled') return;
      throw new Error('embedding did not settle');
    };
    const check = (repo: Repo, now: number) => {
      const env = withReads(f.serverEnv, github, fakeGithub(repo));
      return store.requestCheck(P, now).then(() => reconcileReleaseProvenance(env, now)).then((outcome) => outcome.changed);
    };
    const pending = (now: number) => hasEmbeddingWork(f.db, P, provider.modelKey, now);
    const states = () => f.sqlite.query(`SELECT namespace, record_id, state, confidence FROM knowledge_release_state ORDER BY namespace, record_id`).all();
    const receipts = () => (f.sqlite.query('SELECT COUNT(*) AS n FROM embedding_receipts').get() as { n: number }).n;
    return { f, check, embedAll, pending, states, receipts, store };
  }

  it('re-embeds a session and the spore and plan it produced when a tag releases its commit, and nothing else', async () => {
    const { f, check, embedAll, pending } = await configured();
    await check(REPO, 100 * MIN);
    await embedAll(100 * MIN);
    const before = f.revisions();

    const tagged: Repo = { ...REPO, tags: [...REPO.tags, 'refs/tags/a/v1.3.0'], contains: { ...REPO.contains, 'refs/tags/a/v1.3.0': [A, B] } };
    expect(await check(tagged, 200 * MIN)).toBe(1);
    const moved = f.revisions().filter((r, i) => r.revision !== before[i].revision).map((r) => `${r.type}:${r.record_id}`);
    expect(moved).toEqual(['plan:plan_s_merged', 'session:s_merged', 'spore:sp_s_merged']);
    expect(await pending(200 * MIN)).toBe(true);
  });
});
