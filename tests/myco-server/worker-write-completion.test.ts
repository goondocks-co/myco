import { expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { memberHeaders, sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { workerRunLeaseExpiry } from '@myco-server-worker/db/runs/leases.js';
import { changingAtStatement, failingStatement } from './helpers/store-faults.js';

const ACTOR = 'mem_machine_2';

it('lease renewal returns its committed expiry without a later fallible read', async () => {
  const f = sqliteEnv({ workerLogin: true });
  try {
    const now = Date.now();
    f.sqlite.run("UPDATE members SET role='admin' WHERE id=?", [ACTOR]);
    turnOnGatedCapabilities(f.sqlite);
    const issued = await runnerCredential(f.db, 'worker-machine', now);
    f.sqlite.run("INSERT INTO agents (id,name,source,enabled,created_at) VALUES ('myco-agent','myco-agent','built-in',1,?)", [now]);
    f.sqlite.run(`INSERT INTO agent_runs (project_id,id,agent_id,task,status,queued_at,held_by,dispatch_spec,run_context,instruction)
      VALUES ('proj_1','renewal-run','myco-agent','title-summary','queued',?,'worker',?,'{}','do it')`, [now, JSON.stringify({ params: { session_id: 'fixture-session', mode: 'claim' }, serverUrl: 'https://s', actor: ACTOR, timeoutSeconds: 300 })]);
    const request = (path: string, body: unknown) => worker.fetch(new Request(`https://s/worker/${path}`, { method: 'POST', headers: memberHeaders(issued.token), body: JSON.stringify(body) }), f.env);
    const claim = await (await request('claim', { harnesses: [offeredHarness('claude-code')] })).json() as { claimed: boolean; run: { attemptId: string } };
    expect(claim.claimed).toBe(true);
    const attemptId = claim.run.attemptId;
    // A renewal that had to read the expiry back would die here; the answer is the row the renewal stored.
    await workerRunLeaseExpiry(f.db, { projectId: 'proj_1' }, 'renewal-run', runnerWorker(issued.tokenId, 'worker-machine'), now, attemptId);
    const expiry = failingStatement(f.db, 'runs.leaseExpiryRunnerAttempt', { error: () => new Error('injected post-renewal read failure') });
    f.env.MYCO_DB = expiry.store;
    const answer = await (await request('lease', { projectId: 'proj_1', runId: 'renewal-run', attemptId })).json() as { persisted: boolean; held: boolean; expiresAt: number };
    expect(expiry.failures()).toBe(0);
    expect(answer).toMatchObject({ persisted: true, held: true });
    expect(f.sqlite.query("SELECT lease_expires_at AS expiresAt FROM agent_runs WHERE id='renewal-run'").get()).toEqual({ expiresAt: answer.expiresAt });
  } finally { f.sqlite.close(); }
});
