import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { describe, expect, it } from 'bun:test';
import { memberPost, sqliteEnv } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { getRun } from '@myco-server-worker/db/runs/lifecycle.js';
import { renewRunLease } from '@myco-server-worker/db/runs/leases.js';
import { runDeadline } from '@myco-server-worker/core/run-deadline.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { changingAtStatement } from './helpers/store-faults.js';

const NOW = 4_000_000_000_000;
const SCOPE = { projectId: 'proj_1' };
const RUN = 'run_deadline';

async function rig(context: string | null = JSON.stringify({ timeoutSeconds: 60 }), resumedAt: number | null = null) {
  const e = sqliteEnv({ workerLogin: true });
  await ensureMember(e.db, 'mem_worker', NOW, 'admin', 'worker');
  const attemptId = (await issueMemberToken(e.db, { memberId: 'mem_worker', machineId: 'machine_worker' }, NOW)).tokenId;
  const worker = await runnerCredential(e.db, 'machine_worker', NOW);
  e.sqlite.run(`INSERT INTO agents (id,name,source,enabled,created_at) VALUES ('myco-agent','myco-agent','built-in',1,?)`, [NOW]);
  e.sqlite.run(`INSERT INTO agent_runs (project_id,id,agent_id,task,status,started_at,resumed_at,run_context,leased_runner_id,leased_runner_credential_id,lease_expires_at,dispatched_by)
    VALUES (?,?,'myco-agent','title-summary','running',?,?,?,?,?,?,?)`,
  [SCOPE.projectId, RUN, NOW, resumedAt, context, worker.principal.runnerId, worker.tokenId, NOW + 1_000_000, attemptId]);
  const deadline = runDeadline((await getRun(e.db, SCOPE, RUN))!);
  const expiry = () => (e.sqlite.query('SELECT lease_expires_at AS expiry FROM agent_runs WHERE id=?').get(RUN) as { expiry: number }).expiry;
  const renew = (at: number, expiresAt: number) => renewRunLease(e.db, SCOPE, RUN, runnerWorker(worker.tokenId, 'm1'), expiresAt, at, attemptId);
  return { e, deadline, expiry, renew, worker, attemptId };
}

describe('a worker lease is bounded by its run deadline', () => {
  for (const path of ['lease', 'end', 'repository']) it(`answers /worker/${path} as lost once the lease lapsed by the server's clock after the request arrived`, async () => {
    const r = await rig(), arrival = [NOW];
    try {
      r.e.sqlite.run('UPDATE agent_runs SET lease_expires_at=? WHERE id=?', [NOW + 1000, RUN]);
      const server = createServer({ now: () => arrival.pop() ?? NOW + 1000, sourceOf: () => '1.2.3.4', fetchImpl: fetch });
      const response = await server.handleRequest(memberPost(r.worker.token, { ...SCOPE, runId: RUN, attemptId: r.attemptId, status: 'failed' }, `/worker/${path}`), r.e.serverEnv);
      expect({ body: await response.json(), expiry: r.expiry() }).toEqual({ expiry: NOW + 1000, body: { persisted: true, [path === 'end' ? 'ended' : 'held']: false, reason: 'the lease is no longer held' } });
    } finally { r.e.sqlite.close(); }
  });

  for (const offset of [0, 1]) it(`refuses renewal ${offset}ms past the run deadline while the lease is live`, async () => {
    const r = await rig();
    try {
      const before = r.expiry();
      expect(await r.renew(r.deadline + offset, r.deadline + 90_000)).toBe(false);
      expect(r.expiry()).toBe(before);
    } finally { r.e.sqlite.close(); }
  });

  it('refuses a deadline computed from a row changed before the lease write', async () => {
    const defined = await rig();
    try { await defined.renew(NOW + 1, defined.deadline); } finally { defined.e.sqlite.close(); }
    const r = await rig();
    const raced = changingAtStatement(r.e.db, 'runs.renewLeaseRunnerAttempt', () => {
      r.e.sqlite.run(`UPDATE agent_runs SET run_context = '{"timeoutSeconds":1}' WHERE id=?`, [RUN]);
    });
    try {
      expect(await renewRunLease(raced.store, SCOPE, RUN, runnerWorker(r.worker.tokenId, 'm1'), r.deadline + 90_000, NOW + 125_000, r.attemptId)).toBe(false);
      expect(raced.landed()).toBe(true);
    } finally { r.e.sqlite.close(); }
  });
});
