import { describe, expect, it } from 'bun:test';
import { cloudflareVectorStore } from '@myco-server-worker/platform/cloudflare/vectors.js';
import { indexFixture } from './helpers/vector-index.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { issueMemberToken } from './helpers/member-token.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { recordDispatch } from '@myco-server-worker/db/runs/claim.js';
import { runControlResult, RunControlError } from '@goondocks/myco-shared/run-control';
import { memberPost, sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { changingAt, changingAtStatement, storingCall } from './helpers/store-faults.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';

const OFFERS = {
  '/runs/claim': { id: 'target', agentId: 'myco-agent', task: 'embedding-reconcile', captureDriven: true, dryRun: true },
  '/runs/update': { runId: 'target', update: { tokens_used: 17 } },
  '/runs/report': { runId: 'target', agentId: 'myco-agent', action: 'embedding', summary: 'done' },
  '/runs/embedding-step': { runId: 'target' },
} as const;

async function fixture(target: 'cloudflare' | 'native', path: string) {
  const f = sqliteEnv();
  f.env.VECTORIZE = indexFixture();
  f.env.AI = { run: async () => ({ data: [[1, 0]] }) };
  const now = Date.now();
  turnOnGatedCapabilities(f.sqlite);
  await ensureMember(f.db, HARNESS_MEMBER_ID, now, 'member', 'harness');
  f.sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','Myco','built-in',1,0)");
  const mint = (memberId = HARNESS_MEMBER_ID) => issueMemberToken(f.db, { memberId, machineId: 'machine_1' }, now);
  const [holder, sibling, foreign, unheld, member, admin] = [await mint(), await mint(), await mint(), await mint(), await mint('mem_machine_1'), await mint('mem_machine_2')];
  f.sqlite.run("UPDATE members SET role = 'admin' WHERE id = 'mem_machine_2'");
  for (const [id, projectId, credential] of [['target', 'proj_1', holder], ['sibling', 'proj_1', sibling], ['foreign', 'proj_2', foreign]] as const) {
    await recordDispatch(f.db, { projectId }, { id, agentId: 'myco-agent', task: 'embedding-reconcile', provider: null, model: null,
      runContext: JSON.stringify({ timeoutSeconds: 120 }), startedAt: now, dispatchedBy: credential.tokenId, dryRun: true });
    if (path !== '/runs/claim') f.sqlite.run("UPDATE agent_runs SET status = 'running' WHERE id = ?", [id]);
  }
  const nativeBase = serverEnvFromBunConfig({ sqlite: f.sqlite, blobDir: '/unused-run-authority-blobs' });
  const native = { ...nativeBase, vectors: cloudflareVectorStore(indexFixture()), embeddingProvider: async () => ({ modelKey: 'fixture-model', embed: async () => [1, 0] }) };
  const bind = (store: RelationalStore) => { f.env.MYCO_DB = store; native.db = store; };
  // Each request reads its arrival first, then what the server's clock has come to.
  const clock = { arrivals: [] as number[], now };
  const pipeline = createServer({ now: () => clock.arrivals.pop() ?? clock.now, sourceOf: () => '1.2.3.4', fetchImpl: fetch });
  const post = async (token: string, body: unknown, project = 'proj_1', route = path) => {
    const request = memberPost(token, body, route, { 'x-myco-project': project });
    const response = await pipeline.handleRequest(request, target === 'native' ? native : f.serverEnv);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const snapshot = () => ({ runs: f.sqlite.query("SELECT *, json_remove(run_context, '$.runControlRefusals') AS run_context FROM agent_runs ORDER BY project_id,id").all(),
    reports: f.sqlite.query('SELECT * FROM agent_reports ORDER BY id').all(),
    calls: f.sqlite.query('SELECT * FROM agent_run_events ORDER BY project_id,run_id,id').all(), projects: f.sqlite.query('SELECT * FROM projects ORDER BY project_id').all() });
  return { ...f, holder, sibling, foreign, unheld, member, admin, post, snapshot, bind, clock, now };
}

type RouteFixture = Awaited<ReturnType<typeof fixture>>;

/** Gives the target a real index step to take, and reads the index back. */
function unindexed(f: RouteFixture) {
  f.sqlite.run("UPDATE agent_runs SET dry_run = 0 WHERE id = 'target'");
  f.sqlite.run("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES('proj_1','memory','myco-agent','A decision','decision',1)");
  const tables = f.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'embedding_*'").all() as { name: string }[];
  return () => tables.map(({ name }) => f.sqlite.query(`SELECT * FROM ${name}`).all());
}

for (const target of ['cloudflare', 'native'] as const) describe(`${target}: run route authority`, () => {
  for (const [path, body] of Object.entries(OFFERS)) {
    for (const principal of ['member', 'admin', 'sibling', 'foreign', 'unheld', 'expired', 'stale', 'wrong-project', 'ambiguous'] as const) {
      it(`${path} refuses ${principal} without changing rows`, async () => {
        const f = await fixture(target, path);
        try {
          if (principal === 'expired') f.sqlite.run('UPDATE agent_runs SET lease_expires_at = ? WHERE id = ?', [f.now - 1, 'target']);
          if (principal === 'stale') f.sqlite.run('UPDATE agent_runs SET started_at = ? WHERE id = ?', [f.now - 1_000_000, 'target']);
          if (principal === 'ambiguous') f.sqlite.run('UPDATE agent_runs SET dispatched_by = ? WHERE id = ?', [f.holder.tokenId, 'sibling']);
          const token = principal in f && ['member', 'admin', 'sibling', 'foreign', 'unheld'].includes(principal)
            ? f[principal as 'member' | 'admin' | 'sibling' | 'foreign' | 'unheld'].token : f.holder.token;
          const before = f.snapshot();
          const answer = await f.post(token, body, principal === 'wrong-project' ? 'proj_2' : 'proj_1');
          if (principal === 'member' || principal === 'admin') expect(answer.status).toBe(401);
          else expect({ principal, path, persisted: answer.body.persisted }).toEqual({ principal, path, persisted: false });
          expect(f.snapshot()).toEqual(before);
        } finally { f.sqlite.close(); }
      });
    }
    it(`${path} admits its rightful dry-run holder`, async () => {
      const f = await fixture(target, path);
      try {
        const answer = await f.post(f.holder.token, body);
        expect(answer.body.persisted).toBe(true);
        if (path === '/runs/claim') expect(answer.body.claimed).toBe(true);
        if (path === '/runs/update') expect(answer.body.applied).toBe(true);
        if (path === '/runs/report') expect(answer.body.recorded).toBe(true);
        expect(f.sqlite.query("SELECT COUNT(*) AS n FROM agent_run_events WHERE run_id = 'target'").get()).toEqual({ n: 1 });
      } finally { f.sqlite.close(); }
    });
  }
  for (const [path, offer] of Object.entries(OFFERS)) it(`${path} stores nothing once the server's clock alone passes its credential's expiry`, async () => {
    const f = await fixture(target, path);
    try {
      const index = unindexed(f), before = { ...f.snapshot(), index: index() };
      const { expiry } = f.sqlite.query('SELECT expires_at AS expiry FROM member_credentials WHERE id = ?').get(f.holder.tokenId) as { expiry: number };
      Object.assign(f.clock, { arrivals: [f.now], now: expiry });
      await f.post(f.holder.token, offer);
      expect({ ...f.snapshot(), index: index() }).toEqual(before);
    } finally { f.sqlite.close(); }
  });
  for (const path of Object.keys(OFFERS)) it(`${path} refuses a leased worker even with its rightful credential`, async () => {
    const f = await fixture(target, path);
    try {
      f.sqlite.run("UPDATE agent_runs SET lease_expires_at = ? WHERE id = 'target'", [f.now + 10_000]);
      const before = f.snapshot();
      expect((await f.post(f.holder.token, OFFERS[path as keyof typeof OFFERS])).body).toMatchObject({ persisted: false, code: 'run_scope' });
      expect(f.snapshot()).toEqual(before);
    } finally { f.sqlite.close(); }
  });
  it('returns a stable credential-bound receipt for an admission refusal', async () => {
    const f = await fixture(target, '/runs/update');
    try {
      f.sqlite.run("UPDATE agent_runs SET started_at = ? WHERE id = 'target'", [f.now - 1_000_000]);
      const offer = { runId: 'target', update: { status: 'failed', error: 'runtime overrun' } };
      const first = await f.post(f.holder.token, offer);
      const second = await f.post(f.holder.token, offer);
      const receiptId = first.body.refusalId as string;
      expect({ ...first.body }).toMatchObject({ persisted: false, code: 'no_run', refusalId: expect.any(String) });
      expect(second.body.refusalId).toBe(receiptId);
      const context = f.sqlite.query("SELECT run_context AS context FROM agent_runs WHERE id = 'target'").get() as { context: string };
      expect(JSON.parse(context.context).runControlRefusals.no_run).toEqual({ id: receiptId, tokenId: f.holder.tokenId, code: 'no_run' });
      try { runControlResult(first.status, first.body, '/runs/update'); throw new Error('expected refusal'); }
      catch (error) { expect(error).toBeInstanceOf(RunControlError); expect((error as RunControlError).refusalId).toBe(receiptId); }
      f.sqlite.run("UPDATE agent_runs SET dispatched_by = ? WHERE id = 'sibling'", [f.holder.tokenId]);
      expect((await f.post(f.holder.token, offer)).body.refusalId).toBeUndefined();
    } finally { f.sqlite.close(); }
  });
  for (const [path, state, change] of [['/runs/claim', 'its Project is archived', 'UPDATE projects SET archived_at = 1'], ['/runs/embedding-step', 'its Project is archived', 'UPDATE projects SET archived_at = 1'],
    ['/runs/claim', 'its run has ended', "UPDATE agent_runs SET status = 'failed'"], ['/runs/embedding-step', 'its run waits for a claim', "UPDATE agent_runs SET status = 'pending'"]] as const) it(`${path} is refused once ${state}`, async () => {
    const f = await fixture(target, path);
    try {
      f.sqlite.run(change);
      expect((await f.post(f.holder.token, OFFERS[path])).body.persisted).toBe(false);
    } finally { f.sqlite.close(); }
  });

  it('records an embedding step as a call with the step it took, what it answered and how long it took', async () => {
    const f = await fixture(target, '/runs/embedding-step');
    try {
      // A dry run settles at once, whatever there is to index.
      f.sqlite.run("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES('proj_1','memory','myco-agent','A decision','decision',1)");
      expect((await f.post(f.holder.token, OFFERS['/runs/embedding-step'])).body).toMatchObject({ persisted: true, phase: 'settled' });
      const [call] = f.snapshot().calls as Array<{ tool_name: string; duration_ms: number | null; payload: string }>;
      expect({ tool: call!.tool_name, payload: JSON.parse(call!.payload), timed: typeof call!.duration_ms === 'number' })
        .toEqual({ tool: '/runs/embedding-step', payload: { op: 'settled', result: { processed: 0 } }, timed: true });
    } finally { f.sqlite.close(); }
  });

  for (const change of ['ended', 'attempt', 'archived'] as const) it(`an embedding step stores nothing more once its run is ${change}`, async () => {
    // The second call reads the run the step is admitted for; every later one can meet the change.
    for (let at = 3, landed = true; landed; at++) {
      const f = await fixture(target, '/runs/embedding-step');
      try {
        const index = unindexed(f);
        let held = index();
        const landing = changingAt(f.db, at, () => { held = index(); f.sqlite.run({ ended: "UPDATE agent_runs SET status = 'failed' WHERE id = 'target'",
          attempt: "UPDATE agent_runs SET resumed_at = started_at + 1 WHERE id = 'target'", archived: 'UPDATE projects SET archived_at = 1' }[change]); });
        f.bind(landing.store);
        await f.post(f.holder.token, OFFERS['/runs/embedding-step']);
        landed = landing.landed();
        if (landed) expect({ at, index: index() }).toEqual({ at, index: held }); else expect(index()).not.toEqual(held);
      } finally { f.sqlite.close(); }
    }
  });
  it('allows a late child to claim the queued dispatch that still names its credential', async () => {
    const f = await fixture(target, '/runs/claim');
    try {
      f.sqlite.run("UPDATE agent_runs SET status = 'queued' WHERE id = 'target'");
      expect((await f.post(f.holder.token, OFFERS['/runs/claim'])).body).toMatchObject({ persisted: true, claimed: true });
    } finally { f.sqlite.close(); }
  });
  for (const path of ['/runs/claim', '/runs/update', '/runs/report']) for (const race of ['credential', 'attempt', 'successor', 'revocation', 'lease', 'deadline', 'terminal'] as const) {
    it(`${path} rechecks ${race} at the mutation statement`, async () => {
      const f = await fixture(target, path);
      if (race === 'deadline') f.sqlite.run("UPDATE agent_runs SET started_at = ?, run_context = '{\"timeoutSeconds\":2000}' WHERE id = 'target'", [f.now - 1_000_000]);
      const lose = () => {
        if (race === 'deadline') f.sqlite.run("UPDATE agent_runs SET run_context = '{\"timeoutSeconds\":120}' WHERE id = 'target'");
        if (race === 'credential') f.sqlite.run("UPDATE agent_runs SET dispatched_by = (SELECT dispatched_by FROM agent_runs WHERE id = 'sibling') WHERE id = 'target'");
        if (race === 'lease') f.sqlite.run("UPDATE agent_runs SET lease_expires_at = 1 WHERE id = 'target'");
        if (race === 'attempt') f.sqlite.run("UPDATE agent_runs SET resumed_at = started_at + 1 WHERE id = 'target'");
        if (race === 'terminal' || race === 'successor') f.sqlite.run("UPDATE agent_runs SET status = 'failed' WHERE id = 'target'");
        if (race === 'successor') f.sqlite.run("UPDATE agent_runs SET dispatched_by = ? WHERE id = 'sibling'", [f.holder.tokenId]);
        if (race === 'revocation') f.sqlite.run("UPDATE member_credentials SET revoked_at = 1, revoked_by = 'mem_machine_2' WHERE id = (SELECT dispatched_by FROM agent_runs WHERE id = 'target')");
      };
      try {
        const offer = OFFERS[path as keyof typeof OFFERS];
        const landing = path === '/runs/claim'
          ? changingAtStatement(f.db, 'runs.dispatchedClaimCaller', lose)
          : await (async () => {
            const probe = await fixture(target, path), stored = path === '/runs/update' ? "SELECT tokens_used AS v FROM agent_runs WHERE id='target'" : "SELECT COUNT(*) AS v FROM agent_reports WHERE run_id='target'";
            const at = await storingCall(probe.db, async (store) => { probe.bind(store); await probe.post(probe.holder.token, offer); }, () => probe.sqlite.query(stored).get());
            probe.sqlite.close();
            if (at < 1) throw new Error(`${path} stored nothing to race`);
            return changingAt(f.db, at, lose); })();
        f.bind(landing.store);
        const answer = await f.post(f.holder.token, offer);
        expect(landing.landed()).toBe(true);
        expect(answer.body.applied).not.toBe(true);
        expect(answer.body.recorded).not.toBe(true);
        expect(answer.body.claimed).not.toBe(true);
        expect(f.sqlite.query("SELECT tokens_used FROM agent_runs WHERE id = 'target'").get()).toEqual({ tokens_used: null });
        expect(f.sqlite.query('SELECT COUNT(*) AS n FROM agent_reports').get()).toEqual({ n: 0 });
        expect(f.sqlite.query('SELECT COUNT(*) AS n FROM agent_run_events').get()).toEqual({ n: 0 });
        // A refusal's receipt stays with the attempt that was refused.
        if (!['lease', 'deadline', 'revocation'].includes(race)) expect(f.sqlite.query("SELECT COUNT(*) AS n FROM agent_runs WHERE run_context LIKE '%runControlRefusals%'").get()).toEqual({ n: 0 });
        expect(f.sqlite.query("SELECT json_remove(run_context, '$.runControlRefusals') AS context FROM agent_runs WHERE id = 'target'").get()).toEqual({ context: JSON.stringify({ timeoutSeconds: 120 }) });
      } finally { f.sqlite.close(); }
    });
  }
  for (const [change, status, answer] of [["status = 'completed'", 'failed', { persisted: true, changed: 0, applied: false, reason: 'terminal' }], ["status = 'failed'", 'failed', { persisted: true, changed: 0, applied: true }],
    ["status = 'failed', error = 'ended first'", 'completed', { persisted: true, changed: 0, applied: true }], ['resumed_at = started_at + 1', 'failed', { persisted: false, code: 'refused' }]] as const) it(`answers a ${status} close that met ${change} from what the run then holds`, async () => {
    const close = { runId: 'target', update: { status } };
    const probe = await fixture(target, '/runs/update'), f = await fixture(target, '/runs/update');
    const row = (x: typeof f) => x.sqlite.query("SELECT status, completed_at, tokens_used, resumed_at, (SELECT COUNT(*) FROM agent_run_events) AS calls FROM agent_runs WHERE id = 'target'").get();
    try {
      const at = await storingCall(probe.db, async (store) => { probe.bind(store); await probe.post(probe.holder.token, close); }, () => row(probe));
      let held: unknown;
      f.bind(changingAt(f.db, at, () => { f.sqlite.run(`UPDATE agent_runs SET ${change} WHERE id = 'target'`); held = row(f); }).store);
      expect((await f.post(f.holder.token, close)).body).toMatchObject(answer);
      expect(row(f)).toEqual(held);
    } finally { probe.sqlite.close(); f.sqlite.close(); }
  });
  it('keeps a rightful close retry read-only after release revokes its credential', async () => {
    const f = await fixture(target, '/runs/update');
    try {
      const body = { runId: 'target', update: { status: 'failed', error: 'closed' } };
      f.sqlite.run("INSERT INTO agent_runs(project_id,id,agent_id,task,status,queued_at) VALUES('proj_2','waiting','myco-agent','title-summary','queued',?)", [f.now]);
      expect((await f.post(f.holder.token, body)).body.applied).toBe(true);
      // The capacity it freed went to the queue at once; with nothing to launch there, the waiting run is settled.
      expect(f.sqlite.query("SELECT status FROM agent_runs WHERE id = 'waiting'").get()).not.toEqual({ status: 'queued' });
      const before = f.snapshot();
      expect((await f.post(f.holder.token, body)).body).toMatchObject({ persisted: true, applied: true, changed: 0 });
      for (const [project, offer] of [['proj_2', body], ['proj_1', { ...body, runId: 'sibling' }],
        ['proj_1', { runId: 'target', update: { tokens_used: 999 } }],
        ['proj_1', { runId: 'target', update: { status: 'failed', tokens_used: 'junk' } }],
        ['proj_1', { runId: 'target', update: { status: 'failed', cost_data: 'not json' } }]] as const) {
        expect((await f.post(f.holder.token, offer, project)).body.applied).not.toBe(true);
      }
      expect(f.snapshot()).toEqual(before);
    } finally { f.sqlite.close(); }
  });
  for (const revocation of ['admin', 'member', 'expiry'] as const) it(`a close retry cannot bypass ${revocation} revocation`, async () => {
    const f = await fixture(target, '/runs/update');
    try {
      const offer = { runId: 'target', update: { status: 'failed' } };
      expect((await f.post(f.holder.token, offer)).body.applied).toBe(true);
      if (revocation === 'admin') f.sqlite.run('UPDATE member_credentials SET revoked_by = ? WHERE id = ?', ['mem_machine_2', f.holder.tokenId]);
      if (revocation === 'member') f.sqlite.run('UPDATE members SET revoked_at = ? WHERE id = ?', [f.now, HARNESS_MEMBER_ID]);
      if (revocation === 'expiry') f.sqlite.run('UPDATE member_credentials SET expires_at = ? WHERE id = ?', [f.now - 1, f.holder.tokenId]);
      const before = f.snapshot();
      expect((await f.post(f.holder.token, offer)).status).toBe(401);
      expect(f.snapshot()).toEqual(before);
    } finally { f.sqlite.close(); }
  });
});
