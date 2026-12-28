import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { expect, it } from 'bun:test';
import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { cloudflareSourceOf } from '@myco-server-worker/platform/cloudflare/source.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { memberWriteStore } from '@myco-server-worker/auth/member-write-store.js';
import { dispatchTask, claimNextRun } from '@myco-server-worker/core/harness.js';
import { prepareWorkerRepository } from '@myco-server-worker/core/worker-repository.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { memberHeaders, sqliteEnv } from './helpers/fixtures.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { changingAt, storingCall } from './helpers/store-faults.js';
import { APP_SECRETS, connectRepository, githubFixture, SOURCE_URL, withApp } from './helpers/github-app.js';

const SOURCE = { url: SOURCE_URL, branch: 'main' };
const COMMIT = 'a'.repeat(40);
const MEMBER = 'mem_worker';

async function rig() {
  const e = sqliteEnv({ workerLogin: true });
  e.env.SECRET_WRAP_KEY = { get: async () => btoa('r'.repeat(32)) };
  const now = Date.now();
  await ensureMember(e.db, MEMBER, now, 'admin', 'worker');
  const credential = await runnerCredential(e.db, 'm1', now);
  e.sqlite.run(`INSERT OR IGNORE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by)
    VALUES ('proj_1', 'canopy', 1, ?, 'test')`, [now]);
  const github = githubFixture();
  const appEnv = () => withApp(e.serverEnv, github);
  await connectRepository(appEnv(), 'proj_1', { actor: MEMBER, now });
  const dispatch = await dispatchTask(appEnv(), MAP_TASK, 'proj_1', { serverUrl: 'https://s', actor: MEMBER }, now);
  if (!dispatch.dispatched) throw new Error('fixture map run was not dispatched');
  const claimed = await claimNextRun(e.serverEnv, { principal: runnerWorker(credential.tokenId, 'm1'), harnesses: [offeredHarness('claude-code')], capabilities: WORKER_CAPABILITIES, now });
  if (!claimed.claimed) throw new Error('fixture map run was not claimed');
  const server = createServer({ now: Date.now, sourceOf: cloudflareSourceOf, fetchImpl: github.fetchImpl });
  const request = (body: Record<string, unknown>) => server.handleRequest(new Request('https://s/worker/repository', {
    method: 'POST', headers: memberHeaders(credential.token), body: JSON.stringify({ projectId: 'proj_1', runId: claimed.run.id, attemptId: claimed.run.attemptId, ...body }),
  }), { ...serverEnvFromBindings({ ...e.env, ...APP_SECRETS } as never), outbound: github.fetchImpl });
  const state = () => e.sqlite.query('SELECT run_context AS context, lease_expires_at AS lease FROM agent_runs WHERE id = ?').get(claimed.run.id) as { context: string; lease: number };
  return { e, appEnv, github, request, state, credential, attemptId: claimed.run.attemptId, runId: claimed.run.id };
}

type Rig = Awaited<ReturnType<typeof rig>>;

function revokeRunnerCredential(rig: Rig) {
  rig.e.sqlite.run("UPDATE runner_credentials SET revoked_at=1, revoked_by='test' WHERE id=?", [rig.credential.tokenId]);
}

function restoreRun(r: Rig, before: { context: string; lease: number }) {
  r.e.sqlite.run('UPDATE agent_runs SET run_context = ?, lease_expires_at = ? WHERE id = ?', [before.context, before.lease, r.runId]);
}

/** The call of `operation` that changes what `read` returns. The row is put back so the measured call can run again. */
async function storingAt(r: Rig, operation: (store: RelationalStore) => Promise<unknown>, read: () => unknown) {
  const before = r.state();
  const at = await storingCall(r.e.db, operation, read);
  restoreRun(r, before);
  if (at < 1) throw new Error('the pin stored nothing');
  return at;
}

for (const change of ['revocation'] as const) {
  it(`refuses a map pin before its guarded write after ${change}, leaving the pin and lease untouched`, async () => {
    const r = await rig();
    try {
      const before = r.state();
      const pin = (store: RelationalStore) => { r.e.env.MYCO_DB = store; return r.request({ ...SOURCE, commit: COMMIT }); };
      const at = await storingAt(r, pin, () => r.state().context);
      const raced = changingAt(r.e.db, at, () => revokeRunnerCredential(r));
      const response = await pin(raced.store);
      expect(raced.landed()).toBe(true);
      expect(await response.json()).toMatchObject({ persisted: false, code: 'refused' });
      expect(r.state()).toEqual(before);
    } finally { r.e.sqlite.close(); }
  });
}

it('checks the database clock at the pin write after a stale worker clock passed initial lease admission', async () => {
  const r = await rig();
  try {
    r.e.sqlite.run("UPDATE agent_runs SET task='vault-seed' WHERE id=?", [r.runId]);
    const stale = Date.now() - 60_000;
    const prepare = (store: RelationalStore) => prepareWorkerRepository(
      { ...r.appEnv(), db: memberWriteStore(store, MEMBER, 'admin') },
      { worker: runnerWorker(r.credential.tokenId, 'm1'), clock: () => stale },
      { projectId: 'proj_1', runId: r.runId, attemptId: r.attemptId, body: { ...SOURCE, commit: COMMIT } },
    );
    const before = r.state();
    const expire = () => { r.e.sqlite.run('UPDATE agent_runs SET lease_expires_at = ? WHERE id = ?', [Date.now() - 1_000, r.runId]); };
    const raced = changingAt(r.e.db, await storingAt(r, prepare, () => r.state().context), expire);
    const result = await prepare(raced.store);
    expect(raced.landed()).toBe(true);
    expect(result).toMatchObject({ persisted: true, held: false, pin: null });
    expect(r.state().context).toBe(before.context);
    expect(r.state().lease).toBeLessThan(Date.now());
  } finally { r.e.sqlite.close(); }
});

it('withholds a repository credential when revocation precedes its final authority write', async () => {
  const r = await rig();
  try {
    const before = r.state();
    const at = await storingAt(r, async (store) => {
      r.e.env.MYCO_DB = store;
      await r.request({});
    }, () => r.state().lease);
    const raced = changingAt(r.e.db, at, () => { revokeRunnerCredential(r); });
    r.e.env.MYCO_DB = raced.store;
    const response = await r.request({});
    expect(raced.landed()).toBe(true);
    expect(await response.json()).toMatchObject({ persisted: false, code: 'refused' });
    expect(r.state()).toEqual(before);
    expect(r.github.state.revoked).toContain(r.github.state.issued.at(-1)!.token);
  } finally { r.e.sqlite.close(); }
});
