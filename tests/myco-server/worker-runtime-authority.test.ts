import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { describe, expect, it } from 'bun:test';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { issueMemberToken } from './helpers/member-token.js';
import { applyRunUpdate } from '@myco-server-worker/db/runs/change.js';
import { insertReport } from '@myco-server-worker/db/runs/evidence.js';
import { runWriteStore, RunWriteExpired } from '@myco-server-worker/core/run-write-store.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { sqliteEnv } from './helpers/fixtures.js';

async function fixture() {
  const f = sqliteEnv();
  const now = Date.now();
  await ensureMember(f.db, 'mem_worker', now, 'admin', 'worker');
  await ensureMember(f.db, HARNESS_MEMBER_ID, now, 'member', 'harness');
  const worker = await runnerCredential(f.db, 'worker-machine', now);
  const harness = await issueMemberToken(f.db, { memberId: HARNESS_MEMBER_ID, machineId: 'harness-machine' }, now);
  f.sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','Myco','built-in',1,0)");
  f.sqlite.run(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,queued_at,started_at,leased_runner_id,leased_runner_credential_id,lease_expires_at,dispatched_by)
    VALUES('proj_1','dual-authority','myco-agent','vault-seed','running',?,?,?,?,?,?)`,
  [now, now, worker.principal.runnerId, worker.tokenId, now + 10_000, harness.tokenId]);
  const lease = { worker: runnerWorker(worker.tokenId, 'm1'), dispatchedBy: harness.tokenId, now };
  const caller = { tokenId: harness.tokenId, now, deadline: now + 5_000 };
  const update = () => applyRunUpdate(f.db, { projectId: 'proj_1' }, 'dual-authority', { tokens_used: 42 }, lease, 'run_failed', undefined, caller);
  return { ...f, now, worker, harness, lease, caller, update };
}

describe('worker lease and dispatched runtime authority', () => {
  it('binds all caller parameters after the separate lease lineage parameters', async () => {
    const f = await fixture();
    try {
      expect(f.worker.tokenId).not.toBe(f.harness.tokenId);
      expect(await f.update()).toBe(1);
      expect(f.sqlite.query("SELECT tokens_used FROM agent_runs WHERE id='dual-authority'").get()).toEqual({ tokens_used: 42 });
    } finally { f.sqlite.close(); }
  });

  for (const refusal of ['worker-lineage', 'worker-expiry', 'dispatch', 'dispatch-revocation', 'deadline'] as const) {
    it(`keeps both guards when refusing ${refusal}`, async () => {
      const f = await fixture();
      try {
        if (refusal === 'worker-lineage') f.lease.worker = runnerWorker(f.harness.tokenId, 'm1');
        if (refusal === 'worker-expiry') f.sqlite.run('UPDATE runner_credentials SET expires_at=? WHERE id=?', [f.now, f.worker.tokenId]);
        if (refusal === 'dispatch') f.caller.tokenId = f.worker.tokenId;
        if (refusal === 'dispatch-revocation') f.sqlite.run('UPDATE member_credentials SET revoked_at=? WHERE id=?', [f.now, f.harness.tokenId]);
        if (refusal === 'deadline') f.caller.deadline = f.now;
        expect(await f.update()).toBe(0);
        expect(f.sqlite.query("SELECT tokens_used FROM agent_runs WHERE id='dual-authority'").get()).toEqual({ tokens_used: null });
      } finally { f.sqlite.close(); }
    });
  }

  for (const change of ['none', 'another attempt', 'runner removed'] as const) {
    it(`${change === 'none' ? 'commits' : 'refuses'} a leased run's own write under the attempt it was admitted to: ${change}`, async () => {
      const f = await fixture();
      try {
        const own = runWriteStore(f.db, 'proj_1', 'dual-authority', { ...f.caller, attempt: f.now });
        if (change === 'another attempt') f.sqlite.run('UPDATE agent_runs SET resumed_at = ?', [f.now + 1]);
        if (change === 'runner removed') f.sqlite.run("UPDATE runners SET state = 'removed', removed_at = ?, credential_epoch = credential_epoch + 1", [f.now]);
        const landed = await insertReport(own, { projectId: 'proj_1' }, { runId: 'dual-authority', agentId: 'myco-agent', action: 'seed', summary: 'done', details: null, audit: null, createdAt: f.now })
          .catch(error => error instanceof RunWriteExpired ? 'refused' : Promise.reject(error));
        expect(landed).toBe(change === 'none' ? true : 'refused');
        expect(f.sqlite.query('SELECT COUNT(*) AS n FROM agent_reports').get()).toEqual({ n: change === 'none' ? 1 : 0 });
      } finally { f.sqlite.close(); }
    });
  }
});
