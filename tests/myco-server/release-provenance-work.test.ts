/**
 * The maintained release work: due rows, capture-fed work rows, the keyed propagation queue, the namespace catch-up and
 * the bounded release state list, asserted through stored rows and the answers readers give.
 */
import { describe, expect, it } from 'bun:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { checkProject, reconcileReleaseProvenance, releaseProvenance, type ReleaseProvenanceWrite } from '@myco-server-worker/core/release-provenance.js';
import { getReleaseState, getReleaseStatesForRecords, listReleaseStates } from '@myco-server-worker/core/provenance.js';
import { catchUpProjections } from '@myco-server-worker/db/projections/catchup.js';

import { RELEASE_PROPAGATION_PAGE } from '@myco-server-worker/db/release/propagation.js';

import type { OutboundFetch, ServerEnv } from '@myco-server-worker/core/adapters.js';

import { sqliteEnv } from './helpers/fixtures.js';

import { A, B, MISSING, REPO, fakeGithub, type Repo } from './helpers/github-fake.js';
import { measuredStore } from './helpers/read-budget.js';
import { schemaD1Root } from './helpers/schema-template.js';
import { APP_SECRETS, connectRepository, githubFixture, withReads } from './helpers/github-app.js';

const P = 'proj_1';
const SCOPE = { projectId: P };
const MIN = 60_000;

/** Release tracking for a Project connected through the App; `app(reads)` answers repository reads from `reads`. */
async function rig() {
  const r = sqliteEnv();
  const github = githubFixture();
  const app = (reads: OutboundFetch = fakeGithub(REPO)) => withReads(r.serverEnv, github, reads);
  r.sqlite.query("INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco', 'Myco', 'built-in', 1, 1)").run();
  await connectRepository(app(), P);
  return { ...r, app, store: releaseProvenance(r.db) };
}
type Rig = Awaited<ReturnType<typeof rig>>;

const settings = (over: Partial<ReleaseProvenanceWrite> = {}): ReleaseProvenanceWrite => ({
  revision: null, enabled: true, productionRefs: ['refs/tags/a/v*'], integrationRefs: ['origin/main'],
  packageMap: [], includeUnknown: true, maxLookups: 50, ...over,
});

function session(r: Rig, id: string, sha = A, point: 'session_start' | 'session_end' = 'session_end', at = 10, dirty = 0) {
  r.sqlite.query(`INSERT OR IGNORE INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at)
    VALUES (?, ?, 'machine_1', 'mt_1', 1, 1)`).run(P, id);
  r.sqlite.query(`INSERT INTO knowledge_git_provenance (project_id, identity_key, session_id, capture_point, captured_at, head_sha, is_dirty, status_hash, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, '', 1) ON CONFLICT(project_id, identity_key) DO UPDATE SET head_sha=excluded.head_sha, is_dirty=excluded.is_dirty, captured_at=excluded.captured_at`).run(P, `session:${id}:${point}`, id, point, at, sha, dirty);
}

const spore = (r: Rig, sporeId: string, sessionId: string) => r.sqlite.query(
  `INSERT INTO spores (project_id, id, agent_id, observation_type, content, created_at, session_id) VALUES (?, ?, 'myco', 'decision', 'x', 1, ?)`).run(P, sporeId, sessionId);

const check = (r: Rig, now: number, repo: Repo = REPO, seen: string[] = []) => reconcileReleaseProvenance(r.app(fakeGithub(repo, seen)), now);

/** A GitHub whose first compare waits until released, so a check can be held mid-flight or left to die. */
function heldGithub(repo: Repo = REPO) {
  const inner = fakeGithub(repo);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reached!: () => void;
  const waiting = new Promise<void>((resolve) => { reached = resolve; });
  let held = false;
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!held && String(input).includes('/compare/')) { held = true; reached(); await gate; }
    return inner(input, init);
  }) as typeof fetch;
  return { fetcher, release, waiting };
}

describe('release work from capture', () => {

  it('does not write a state from a check that read an end commit a newer capture has replaced', async () => {
    const r = await rig();
    await r.store.save(P, settings(), 'mem_1', 1);
    session(r, 's1', B);
    const github = heldGithub();
    const running = checkProject(r.app(github.fetcher), P, 100 * MIN);
    await github.waiting;
    session(r, 's1', MISSING, 'session_end', 50);
    github.release();
    expect(await running).toBe(0);
    expect(await getReleaseState(r.db, SCOPE, 'session', 's1')).toBeNull();
    expect((await r.store.describe(P)).check).toMatchObject({ status: 'partial', counts: { checked: 1, deferred: 1 } });
    await r.store.requestCheck(P, 200 * MIN);
    await check(r, 200 * MIN);
    expect(await getReleaseState(r.db, SCOPE, 'session', 's1')).toMatchObject({ state: 'unknown', basisKind: 'missing_git_evidence' });
  });
});

describe('carrying a session state to its records', () => {
  const carried = (r: Rig) => (r.sqlite.query(`SELECT COUNT(*) AS n FROM knowledge_release_state WHERE namespace='spores'`).get() as { n: number }).n;
  const queued = (r: Rig) => (r.sqlite.query('SELECT COUNT(*) AS n FROM release_propagation_due').get() as { n: number }).n;

  it('carries a long session over bounded passes, says a carried record is propagating meanwhile, and ends with every record carried', async () => {
    const r = await rig();
    await r.store.save(P, settings(), 'mem_1', 1);
    session(r, 's1', B);
    const total = RELEASE_PROPAGATION_PAGE * 2 + 20;
    const ids = Array.from({ length: total }, (_, n) => `sp_${String(n).padStart(3, '0')}`);
    for (const id of ids) spore(r, id, 's1');
    expect((await check(r, 100 * MIN)).more).toBe(true);
    expect(carried(r)).toBeLessThan(total);
    expect((await getReleaseStatesForRecords(r.db, SCOPE, 'spore', [ids[0]!])).sp_000).toMatchObject({ state: 'merged_unreleased', propagating: true });
    expect(await getReleaseStatesForRecords(r.db, SCOPE, 'spore', [ids.at(-1)!])).toEqual({});
    for (let pass = 1; queued(r) > 0 && pass <= total; pass += 1) await check(r, 100 * MIN + pass);
    expect(carried(r)).toBe(total);
    expect((await check(r, 100 * MIN + total + 1)).more).toBe(false);
    expect((await getReleaseStatesForRecords(r.db, SCOPE, 'spore', [ids[0]!, ids.at(-1)!]))).toMatchObject({
      [ids[0]!]: { state: 'merged_unreleased', propagating: false }, [ids.at(-1)!]: { state: 'merged_unreleased', propagating: false },
    });
  });
});

describe('canonicalizing stored release states', () => {
  /** A Project as an older server left it: the seeded rows are not yet placed, and catch-up has not run. */
  async function legacyRig() {
    const r = await rig();
    r.sqlite.run(`UPDATE projection_catchup SET done=0,after_key='[]',frontier=NULL,generation=generation+1 WHERE projection='release_provenance'`);
    return r;
  }

  const legacy = (r: Rig, row: { id: string; namespace: string; record: string; state?: string; checkedAt: number; identity?: string; evidence?: string | null }) => r.sqlite.query(
    `INSERT INTO knowledge_release_state (project_id, id, identity_key, namespace, record_id, state, confidence, reason, evidence_json, checked_at, created_at, canonical)
     VALUES (?, ?, ?, ?, ?, ?, 'high', 'r', ?, ?, ?, 0)`)
    .run(P, row.id, row.identity ?? `${P}:${row.namespace}:${row.record}`, row.namespace, row.record, row.state ?? 'released', row.evidence ?? null, row.checkedAt, row.checkedAt);

  const drain = async (r: Rig) => { while ((await catchUpProjections(r.db)).more) { /* pages until done */ } };

  it('keeps the row every reader already answers, reports its rival whole, and leaves different records alone', async () => {
    const r = await legacyRig();
    legacy(r, { id: 'old', namespace: 'sessions', record: 'rec', checkedAt: 5, state: 'merged_unreleased', evidence: '{"source":"session_end:a:0"}' });
    legacy(r, { id: 'new', namespace: 'session', record: 'rec', checkedAt: 9, state: 'released', evidence: '{"source":"session_end:b:0"}' });
    legacy(r, { id: 'plan_a', namespace: 'plan', record: 'plan_key_a', checkedAt: 3 });
    legacy(r, { id: 'other', namespace: 'prompts', record: 'rec', checkedAt: 4 });
    legacy(r, { id: 'mismatch', namespace: 'spores', record: 'sp_x', identity: `${P}:spores:sp_y`, checkedAt: 2 });
    expect(await getReleaseState(r.db, SCOPE, 'session', 'rec')).toMatchObject({ id: 'new', state: 'released' });

    await drain(r);

    const current = r.sqlite.query('SELECT id, namespace, identity_key, state, canonical, source_key FROM knowledge_release_state ORDER BY id').all();
    expect(current).toEqual([
      { id: 'mismatch', namespace: 'spores', identity_key: `${P}:spores:sp_y`, state: 'released', canonical: 0, source_key: null },
      { id: 'new', namespace: 'sessions', identity_key: `${P}:sessions:rec`, state: 'released', canonical: 1, source_key: 'session_end:b:0' },
      { id: 'other', namespace: 'prompts', identity_key: `${P}:prompts:rec`, state: 'released', canonical: 0, source_key: null },
      { id: 'plan_a', namespace: 'plans', identity_key: `${P}:plans:plan_key_a`, state: 'released', canonical: 1, source_key: null },
    ]);
    const report = r.sqlite.query('SELECT row_id, reason, state, winner_id, winner_state, namespace FROM release_state_unresolved ORDER BY row_id').all();
    expect(report).toEqual([
      { row_id: 'mismatch', reason: 'identity_mismatch', state: 'released', winner_id: null, winner_state: null, namespace: 'spores' },
      { row_id: 'old', reason: 'duplicate', state: 'merged_unreleased', winner_id: 'new', winner_state: 'released', namespace: 'sessions' },
      { row_id: 'other', reason: 'unknown_namespace', state: 'released', winner_id: null, winner_state: null, namespace: 'prompts' },
    ]);
    const kept = (r.sqlite.query(`SELECT row_json FROM release_state_unresolved WHERE row_id='old'`).get() as { row_json: string }).row_json;
    expect(JSON.parse(kept)).toMatchObject({ id: 'old', state: 'merged_unreleased', evidence_json: '{"source":"session_end:a:0"}', checked_at: 5 });
    expect(await getReleaseState(r.db, SCOPE, 'session', 'rec')).toMatchObject({ id: 'new', state: 'released', source: 'session_end:b:0' });
    expect((await r.store.describe(P)).unresolvedStates).toBe(3);
  });
});

describe('the release work on D1', () => {
  it('runs a check, carries its state, places an older row and pages a filtered list', async () => {
    const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default {fetch(){return new Response(null)}}', compatibilityDate: '2026-08-01', d1Databases: ['DB'], resourcePersistencePath: await schemaD1Root() }));
    try {
      const d1 = await mf.getD1Database('DB');
      const { db } = measuredStore(d1);
      const app = { db, secrets: APP_SECRETS, outbound: withReads({ secrets: {}, outbound: fetch }, githubFixture(), fakeGithub(REPO)).outbound };
      await d1.batch([
        d1.prepare(`INSERT INTO projects(project_id,name,created_at) VALUES('${P}','p',1)`),
        d1.prepare("INSERT INTO agents (id, name, source, enabled, created_at) VALUES ('myco', 'Myco', 'built-in', 1, 1)"),
        d1.prepare(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('${P}', 's1', 'machine_1', 'mt_1', 1, 1)`),
        d1.prepare(`INSERT INTO knowledge_git_provenance (project_id, identity_key, session_id, capture_point, captured_at, head_sha, status_hash, created_at) VALUES ('${P}', 'session:s1:session_end', 's1', 'session_end', 10, '${B}', '', 1)`),
        d1.prepare(`INSERT INTO spores (project_id, id, agent_id, observation_type, content, created_at, session_id) VALUES ('${P}', 'sp_1', 'myco', 'decision', 'x', 1, 's1')`),
      ]);
      await connectRepository(app, P);
      const store = releaseProvenance(db);
      await store.save(P, settings(), 'mem_1', 1);
      expect(await checkProject(app, P, 100 * MIN)).toBe(1);
      expect(await getReleaseState(db, SCOPE, 'session', 's1')).toMatchObject({ state: 'merged_unreleased' });
      expect(await getReleaseState(db, SCOPE, 'spore', 'sp_1')).toBeNull();
      await reconcileReleaseProvenance(app as unknown as ServerEnv, 101 * MIN);
      expect(await getReleaseState(db, SCOPE, 'spore', 'sp_1')).toMatchObject({ state: 'merged_unreleased', propagating: false });
      await d1.prepare(`INSERT INTO knowledge_release_state (project_id,id,identity_key,namespace,record_id,state,confidence,checked_at,created_at) VALUES ('${P}','legacy','${P}:plan:k','plan','k','released','high',5,5)`).run();
      await d1.prepare(`UPDATE projection_catchup SET done=0,after_key='[]',frontier=NULL,generation=generation+1 WHERE projection='release_provenance'`).run();
      while ((await catchUpProjections(db)).more) { /* pages until done */ }
      expect(await d1.prepare(`SELECT namespace,canonical FROM knowledge_release_state WHERE id='legacy'`).first()).toEqual({ namespace: 'plans', canonical: 1 });
      const page = await listReleaseStates(db, SCOPE, { state: 'released', namespace: 'plan', limit: 5 });
      expect(page).toMatchObject({ states: [{ id: 'legacy' }], nextCursor: null });
      expect(await store.requestCheck(P, 200 * MIN)).toBe(true);
    } finally { await mf.dispose(); }
  }, 120_000);
});

it('keeps release states separate across Projects and record kinds', async () => {
  const { db, sqlite } = sqliteEnv();
  try {
    sqlite.run(`INSERT INTO knowledge_release_state
      (project_id, id, identity_key, namespace, record_id, state, confidence, checked_at, created_at)
      VALUES ('proj_1', 'rs1', 'proj_1:plan:shared', 'plan', 'shared', 'released', 'high', 1, 1)`);
    expect(await getReleaseState(db, SCOPE, 'spore', 'shared')).toBeNull();
    expect((await getReleaseState(db, SCOPE, 'plan', 'shared'))?.state).toBe('released');
    expect(await getReleaseStatesForRecords(db, { projectId: 'proj_2' }, 'plan', ['shared'])).toEqual({});
  } finally { sqlite.close(); }
});
