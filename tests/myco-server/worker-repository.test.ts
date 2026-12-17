import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { issueMemberToken } from './helpers/member-token.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { afterEach, describe, expect, it } from 'bun:test';
import { REPOSITORY_CHECKOUT_CAPABILITY, MAX_REPOSITORY_HISTORY_DEPTH, WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import worker from '@myco-server-worker/entry/cloudflare.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { claimNextRun, expireLeases } from '@myco-server-worker/core/harness.js';
import { projectRepositories } from '@myco-server-worker/core/repositories.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { cloudflareSourceOf } from '@myco-server-worker/platform/cloudflare/source.js';
import type { BlobStore, OutboundFetch } from '@myco-server-worker/core/adapters.js';
import { prepareWorkerRepository } from '@myco-server-worker/core/worker-repository.js';
import { withLeasedRun } from '@myco-server-worker/core/worker-run.js';
import { WORKER_LEASE_MS } from '@myco-server-worker/constants.js';
import { memberHeaders, sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { jsonBody } from '../helpers/json-body.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import { APP_SECRETS, connectRepository, githubFixture, SOURCE as GITHUB_SOURCE, SOURCE_URL, withApp } from './helpers/github-app.js';

const SOURCE = { url: SOURCE_URL, branch: 'main' };
const CAPABILITIES = [REPOSITORY_CHECKOUT_CAPABILITY];
const OFFERED = [offeredHarness('claude-code')];
/** Opening a run's repository reads no stored object. */
const NO_OBJECTS = new Proxy({} as BlobStore, { get: () => { throw new Error('a stored object was opened'); } });
const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });

async function rig() {
  const e = sqliteEnv({ workerLogin: true });
  turnOnGatedCapabilities(e.sqlite);
  cleanups.push(() => e.sqlite.close());
  e.env.SECRET_WRAP_KEY = { get: async () => btoa('r'.repeat(32)) };
  const now = Date.now();
  await ensureMember(e.db, 'mem_worker', now, 'admin', 'worker');
  await ensureMember(e.db, 'mem_other', now, 'admin', 'other worker');
  const owner = await runnerCredential(e.db, 'm1', now);
  const other = await runnerCredential(e.db, 'm2', now);
  const github = githubFixture();
  let outbound: OutboundFetch = github.fetchImpl;
  const env = () => ({ ...withApp(e.serverEnv, github), outbound: (input: RequestInfo | URL, init?: RequestInit) => outbound(input, init) });
  const repositories = projectRepositories(env());
  await connectRepository(env(), 'proj_1', { actor: 'mem_worker', now });
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id,name,source,enabled,created_at) VALUES ('myco-agent','myco-agent','built-in',1,?)`, [now]);
  e.sqlite.run(`INSERT INTO agent_runs (project_id,id,agent_id,task,status,queued_at,held_by,dispatch_spec,run_context)
    VALUES ('proj_1','run_seed','myco-agent','vault-seed','queued',?,'worker',?,'{}')`, [now, JSON.stringify({ serverUrl: 'https://s', actor: 'mem_worker' })]);
  let attemptId: string | undefined;
  const claim = async (tokenId = owner.tokenId, at = now, capabilities: readonly string[] = CAPABILITIES) => {
    const response = await claimNextRun(e.serverEnv, { principal: runnerWorker(tokenId, 'm1'), now: at, harnesses: OFFERED, capabilities });
    if (response.claimed) attemptId = response.run.attemptId;
    return response;
  };
  const prepare = (body: Record<string, unknown> = {}, tokenId = owner.tokenId, at = now) =>
    prepareWorkerRepository(env(), { worker: runnerWorker(tokenId, 'm1'), clock: () => at }, { projectId: 'proj_1', runId: 'run_seed', attemptId, body });
  const server = createServer({ now: Date.now, sourceOf: cloudflareSourceOf, fetchImpl: github.fetchImpl });
  const serve = (request: Request) => server.handleRequest(request, { ...serverEnvFromBindings({ ...e.env, ...APP_SECRETS } as never), outbound: github.fetchImpl, blobs: NO_OBJECTS });
  /** Runs every GitHub request through `after`, once it has its answer. */
  const intercept = (after: (path: string) => void) => { outbound = async (input, init) => { const answer = await github.fetchImpl(input, init); after(new URL(new Request(input).url).pathname); return answer; }; };
  return { e, env, now, owner, other, repositories, claim, prepare, attempt: () => attemptId, github, serve, intercept };
}

describe('a worker preparing its claimed source', () => {
  it('withholds an opened result when the lease expires or the attempt changes during preparation', async () => {
    for (const fault of ['expired', 'reclaimed'] as const) {
      const r = await rig();
      await r.claim();
      let now = r.now;
      const replacement = await issueMemberToken(r.e.db, { memberId: 'mem_worker', machineId: 'm1' }, now);
      const prepare = withLeasedRun(async () => {
        if (fault === 'expired') now += WORKER_LEASE_MS + 1;
        else r.e.sqlite.run(`UPDATE agent_runs SET dispatched_by=? WHERE id='run_seed'`, [replacement.tokenId]);
        return { credential: { username: 'x-access-token', token: 'never-delivered' } };
      });
      expect(await prepare(r.e.serverEnv, { worker: runnerWorker(r.owner.tokenId, 'm1'), clock: () => now }, { projectId: 'proj_1', runId: 'run_seed', attemptId: r.attempt() }))
        .toEqual({ held: false, reason: 'the lease is no longer held' });
    }
  });

  it('keeps older workers off checkout work and hands a capable worker only the prompt identity', async () => {
    const r = await rig();
    expect(await r.claim(r.owner.tokenId, r.now, [])).toEqual({ claimed: false, reason: 'no_work' });
    const result = await r.claim();
    if (!result.claimed) throw new Error('not claimed');
    expect(result.run.repository).toEqual({ ...SOURCE, historyDepth: MAX_REPOSITORY_HISTORY_DEPTH });
    expect(JSON.stringify(result)).not.toContain('ghs_');
    expect(result.run.instruction).toContain(SOURCE.url);
    const context = r.e.sqlite.query(`SELECT run_context AS context FROM agent_runs WHERE id='run_seed'`).get() as { context: string };
    expect(JSON.parse(context.context).checkout).toEqual(result.run.repository);
    const response = await r.serve(new Request('https://s/worker/repository', {
      method: 'POST', headers: memberHeaders(r.owner.token), body: JSON.stringify({ projectId: 'proj_1', runId: 'run_seed', attemptId: r.attempt() }),
    }));
    expect(response.headers.get('cache-control')).toBe('no-store');
    const issued = r.github.state.issued.at(-1)!;
    // The runner's token reads contents of the one connected repository and nothing else.
    expect(issued.body).toEqual({ permissions: { contents: 'read', metadata: 'read' }, repository_ids: [GITHUB_SOURCE.id] });
    expect(await jsonBody(response)).toEqual({ persisted: true, held: true, repository: { ...SOURCE, remote: SOURCE_URL, expiresAt: expect.any(Number),
      credential: { username: 'x-access-token', token: issued.token } } });
    expect(JSON.stringify(r.e.sqlite.query('SELECT * FROM agent_runs').all())).not.toContain(issued.token);
    const denied = await worker.fetch(new Request('https://s/worker/repository', {
      method: 'POST', headers: memberHeaders(result.run.runToken), body: JSON.stringify({ projectId: 'proj_1', runId: 'run_seed', attemptId: r.attempt() }),
    }), r.e.env);
    expect(await jsonBody(denied)).toMatchObject({ error: 'unauthorized' });
    const legacy = await worker.fetch(new Request('https://s/runs/repository', {
      method: 'POST', headers: memberHeaders(result.run.runToken), body: JSON.stringify({ runId: 'run_seed', attemptId: r.attempt() }),
    }), r.e.env);
    expect(legacy.status).toBe(401);
    expect(await jsonBody(legacy)).toEqual({ error: 'unauthorized' });
  });

  it('pins once, reuses the first commit, and refuses a reconnected source', async () => {
    const r = await rig();
    await r.claim();
    const first = { ...SOURCE, commit: 'a'.repeat(40) };
    expect(await r.prepare(first)).toEqual({ persisted: true, held: true, pin: first });
    expect(await r.prepare({ ...SOURCE, commit: 'b'.repeat(40) })).toEqual({ persisted: true, held: true, pin: first });
    expect(await r.prepare()).toMatchObject({ repository: { ...SOURCE, commit: first.commit } });
    const connection = await r.repositories.describe('proj_1');
    await r.repositories.save('proj_1', { installationId: connection!.installationId, repositoryId: connection!.repositoryId, branch: 'release', revision: connection!.revision }, 'mem_worker', r.now + 1);
    expect(await r.prepare()).toEqual({ persisted: true, held: true, error: 'Repository connection changed. Start a new run.' });
  });

  it('revokes a token it cannot hand out: the lease lapsed or the connection changed while GitHub answered', async () => {
    const r = await rig();
    await r.claim();
    let at = r.now;
    r.intercept(path => { if (path.endsWith('/access_tokens')) at += WORKER_LEASE_MS + 1; });
    expect(await prepareWorkerRepository(r.env(), { worker: runnerWorker(r.owner.tokenId, 'm1'), clock: () => at }, { projectId: 'proj_1', runId: 'run_seed', attemptId: r.attempt(), body: {} }))
      .toEqual({ held: false, reason: 'the lease is no longer held' });
    const fresh = await rig();
    await fresh.claim();
    fresh.intercept(path => { if (path.endsWith('/access_tokens')) fresh.e.sqlite.run(`UPDATE project_repositories SET revision='moved' WHERE project_id='proj_1'`); });
    expect(await fresh.prepare()).toEqual({ persisted: true, held: true, error: 'Repository connection changed. Retry preparation.' });
    for (const github of [r.github, fresh.github]) expect(github.state.revoked).toContain(github.state.issued.at(-1)!.token);
  });

  it('revokes a token GitHub issued when the answer fails before it is complete: a later read fails, or the expiry is unreadable', async () => {
    const failing = await rig();
    await failing.claim();
    failing.intercept(path => { if (path.endsWith('/access_tokens')) failing.e.sqlite.run('DROP TABLE project_repositories'); });
    await expect(failing.prepare()).rejects.toThrow(/project_repositories/);
    const unreadable = await rig();
    await unreadable.claim();
    unreadable.github.state.expiresAt = 'not a time';
    expect(await unreadable.prepare()).toMatchObject({ held: true, error: expect.stringContaining('GitHub did not answer as expected') });
    for (const github of [failing.github, unreadable.github]) expect(github.state.revoked).toContain(github.state.issued.at(-1)!.token);
  });

  it('refuses other workers, other projects and expired leases before opening credentials', async () => {
    const r = await rig();
    await r.claim();
    expect(await r.prepare({}, r.other.tokenId)).toEqual({ held: false, reason: 'the lease is no longer held' });
    expect(await prepareWorkerRepository(r.e.serverEnv, { worker: runnerWorker(r.owner.tokenId, 'm1'), clock: () => r.now }, { projectId: 'proj_other', runId: 'run_seed', attemptId: r.attempt(), body: {} }))
      .toEqual({ held: false, reason: 'no run of that id' });
    r.e.sqlite.run(`UPDATE agent_runs SET lease_expires_at=? WHERE id='run_seed'`, [r.now - 1]);
    expect(await r.prepare()).toEqual({ held: false, reason: 'the lease is no longer held' });
    await expireLeases(r.e.serverEnv, r.now);
    const reclaimed = await r.claim(r.other.tokenId, r.now + 1);
    expect(reclaimed.claimed).toBe(true);
    expect(await r.prepare({ ...SOURCE, commit: 'c'.repeat(40) })).toEqual({ held: false, reason: 'the lease is no longer held' });
    expect(await r.prepare({}, r.other.tokenId, r.now + 2)).toMatchObject({ held: true, repository: SOURCE });
  });
});

describe('a worker reporting repository preparation failure', () => {
  const end = async (r: Awaited<ReturnType<typeof rig>>, body: Record<string, unknown>, token = r.owner.token) =>
    jsonBody(await worker.fetch(new Request('https://s/worker/end', {
      method: 'POST', headers: memberHeaders(token), body: JSON.stringify({ projectId: 'proj_1', runId: 'run_seed', attemptId: r.attempt(), status: 'failed', error: 'the worker failed while driving the run (repository_unprepared)', ...body }),
    }), r.e.env));

  it('persists a closed reason with sanitized summary under the lease and projects it to runs and work', async () => {
    const r = await rig();
    const claimed = await r.claim();
    expect(claimed.claimed).toBe(true);
    const secret = 'ghs_syntheticInstallationToken999';
    const basic = btoa('x-access-token:' + secret);
    const summary = `fatal: cannot open '/Users/private-user/Projects/customer/private.txt' or fetch https://reader:${secret}@github.com/example/source.git ${secret} Basic ${basic} ${basic} token=${secret}`;
    const body = { repositoryFailure: { code: 'fetch_failed', summary } };
    expect(await end(r, body, r.other.token)).toMatchObject({ persisted: true, ended: false });
    r.e.sqlite.run("UPDATE agent_runs SET lease_expires_at=? WHERE id='run_seed'", [r.now - 1]);
    expect(await end(r, body)).toMatchObject({ persisted: true, ended: false });
    r.e.sqlite.run("UPDATE agent_runs SET lease_expires_at=? WHERE id='run_seed'", [Date.now() + WORKER_LEASE_MS]);
    expect(await end(r, body)).toMatchObject({ persisted: true, ended: true });
    const record = r.e.sqlite.query("SELECT status, error_code, run_context FROM agent_runs WHERE id='run_seed'").get() as { status: string; error_code: string; run_context: string };
    expect(record.status).toBe('failed');
    expect(record.error_code).toBe('repository_unprepared');
    expect(record.run_context).toContain('fetch_failed');
    expect(record.run_context).not.toContain(secret);
    expect(record.run_context).not.toContain('reader:');
    expect(record.run_context).not.toContain(basic);
    expect(record.run_context).not.toContain('private-user');
    expect(record.run_context).toContain('<path>');
    const env = { ...r.e.env, ...OWNER_ENV };
    const headers = { cookie: await ownerCookie(r.e.db), 'cf-connecting-ip': '1.2.3.4' };
    const detail = await jsonBody(await worker.fetch(new Request('https://s/api/projects/proj_1/runs/run_seed', { headers }), env)) as any;
    expect(detail.run.repositoryFailure).toMatchObject({ code: 'fetch_failed', summary: expect.stringContaining('fatal:') });
    expect(JSON.stringify(detail)).not.toContain(secret);
    const work = await jsonBody(await worker.fetch(new Request(`https://s/api/work?since=${r.now - 1000}&until=${r.now + 10_000}`, { headers }), env)) as any;
    expect(work.timeline.find((run: any) => run.id === 'run_seed').failure.repositoryFailure).toEqual(detail.run.repositoryFailure);
    expect(JSON.stringify(work)).not.toContain(secret);
    r.e.sqlite.run("UPDATE agent_runs SET task='canopy-map',dispatch_spec=? WHERE id='run_seed'", [JSON.stringify({ actor: 'clock' })]);
    r.e.sqlite.run(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at,completed_at,error,error_code,run_context,dispatch_spec)
      SELECT project_id,'second-source-attempt',agent_id,task,status,started_at+1,completed_at+1,error,error_code,run_context,dispatch_spec FROM agent_runs WHERE id='run_seed'`);
    const attention = async () => jsonBody(await worker.fetch(new Request('https://s/api/attention?project=proj_1', { headers }), env)) as Promise<any>;
    expect((await attention()).items).toMatchObject([{ kind: 'repository_preparation_failed', projectId: 'proj_1', task: 'canopy-map', failures: 2 }]);
    const global = await jsonBody(await worker.fetch(new Request('https://s/api/attention', { headers }), env)) as any;
    expect(global.items.filter((item: any) => item.projectId === 'proj_1')).toMatchObject([{ kind: 'repository_preparation_failed' }]);
    const connection = await r.repositories.describe('proj_1');
    await r.repositories.save('proj_1', { installationId: connection!.installationId, repositoryId: connection!.repositoryId, branch: 'fixed', revision: connection!.revision }, 'mem_worker', r.now + 2000);
    expect((await attention()).items).toEqual([]);

  });

  it('accepts an App setup refusal without opening a per-Project secret', async () => {
    const r = await rig(); await r.claim();
    const unavailable = await prepareWorkerRepository(r.e.serverEnv, { worker: runnerWorker(r.owner.tokenId, 'm1'), clock: () => r.now }, { projectId: 'proj_1', runId: 'run_seed', attemptId: r.attempt(), body: {} });
    expect(unavailable).toMatchObject({ repositoryFailure: { code: 'app_not_configured' } });
    r.e.env.SECRET_WRAP_KEY = { get: async () => btoa('s'.repeat(32)) };
    expect(await end(r, { repositoryFailure: { code: 'app_not_configured', summary: 'error: cannot create /Users/Jane Smith/private: Permission denied' } })).toMatchObject({ ended: true });
    const stored = r.e.sqlite.query("SELECT status,run_context FROM agent_runs WHERE id='run_seed'").get() as any;
    expect(stored.status).toBe('failed');
    expect(JSON.parse(stored.run_context).repositoryFailureCode).toBe('app_not_configured');
    expect(stored.run_context).not.toContain('Jane');
  });

  it('accepts an older end without metadata and ignores unknown reasons', async () => {
    for (const repositoryFailure of [undefined, { code: 'unknown_reason', summary: 'private detail' }]) {
      const r = await rig();
      expect((await r.claim()).claimed).toBe(true);
      expect(await end(r, repositoryFailure === undefined ? {} : { repositoryFailure })).toMatchObject({ persisted: true, ended: true });
      const row = r.e.sqlite.query("SELECT run_context FROM agent_runs WHERE id='run_seed'").get() as { run_context: string };
      expect(row.run_context).not.toContain('repositoryFailureCode');
      if (repositoryFailure === undefined) {
        r.e.sqlite.run("UPDATE agent_runs SET error_code='run_failed' WHERE id='run_seed'");
        const env = { ...r.e.env, ...OWNER_ENV };
        const headers = { cookie: await ownerCookie(r.e.db), 'cf-connecting-ip': '1.2.3.4' };
        const detail = await jsonBody(await worker.fetch(new Request('https://s/api/projects/proj_1/runs/run_seed', { headers }), env)) as any;
        expect(detail.run.errorCode).toBe('repository_unprepared');
        expect(detail.run.repositoryFailure).toBeUndefined();
        const work = await jsonBody(await worker.fetch(new Request(`https://s/api/work?since=${r.now - 1000}&until=${r.now + 10_000}`, { headers }), env)) as any;
        expect(work.timeline.find((run: any) => run.id === 'run_seed').failure).toMatchObject({ code: 'repository_unprepared' });
      }
    }
  });
});
