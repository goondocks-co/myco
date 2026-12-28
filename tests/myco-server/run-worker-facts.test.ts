/** Current worker leases and credential purpose through canonical reads. */
import { claimedEntry } from './helpers/agents-list.js';
import { runnerCredential } from './helpers/worker-principal.js';
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { applyRunUpdate } from '@myco-server-worker/db/runs/change.js';
import { claimQueuedRun } from '@myco-server-worker/core/worker-claim.js';
import { lapsedLeases, settleLapsedLease } from '@myco-server-worker/db/runs/leases.js';

import { getRunDetail } from '@myco-server-worker/read/runs.js';
import { listCredentials } from '@myco-server-worker/read/credentials.js';

import { issueMemberToken } from './helpers/member-token.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { asOwner, OWNER_ENV } from './helpers/owner.js';

const NOW = 4_000_000_000_000;
const LEASE_UNTIL = NOW + 90_000;
const SCOPE = { projectId: 'proj_1' };
const CANDIDATE = { projectId: 'proj_1', id: 'run_1', task: 'title-summary', instruction: 'do the thing', dispatchSpec: null };

async function rig() {
  const fixture = sqliteEnv();
  const env = { ...fixture.env, ...OWNER_ENV };
  fixture.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
  fixture.sqlite.run(
    `INSERT INTO agent_runs (id, project_id, agent_id, task, status, queued_at, instruction)
     VALUES ('run_1', 'proj_1', 'myco-agent', 'title-summary', 'queued', ?, 'do the thing')`,
    [NOW],
  );
  await ensureMember(fixture.db, 'mem_worker', NOW, 'admin', 'the worker machine');
  await ensureMember(fixture.db, 'mem_harness', NOW, 'member', 'harness runtime');
  const runner = await runnerCredential(fixture.db, 'sirkirby-mbp', NOW);
  const workerCredential = await issueMemberToken(fixture.db, { memberId: 'mem_worker', machineId: 'sirkirby-mbp' }, NOW);
  const runCredential = {tokenId:''};
  const claim = async () => { const result=await claimQueuedRun(fixture.serverEnv, CANDIDATE, {
    worker: runner.principal, leaseExpiresAt: LEASE_UNTIL, harness: 'codex', entry: claimedEntry('codex'), now: NOW,
    profile: { tier: 'low', model: 'gpt-fixture', effort: 'low', sources: { tier: 'task', model: 'configured' } },
  }); if(result!==null)runCredential.tokenId=result.issued.tokenId; return result?.row ?? null; };
  const get = async (path: string): Promise<Record<string, unknown>> => {
    const res = await worker.fetch(await asOwner(fixture.db, path), env);
    return await res.json() as Record<string, unknown>;
  };
  return { ...fixture, env, claim, get, runner, workerCredential, runCredential };
}

describe('a run names the worker holding it', () => {

  it('ends the lease, and keeps the worker it ran on, when the server ends the run without the worker\'s lease', async () => {
    const r = await rig();
    await r.claim();
    // A launch failure and the owner's own close both end a run with no lease argument.
    expect(await applyRunUpdate(r.db, SCOPE, 'run_1', { status: 'failed', completed_at: NOW + 500, error: 'the runtime refused to start' })).toBe(1);

    const row = r.sqlite.query(`SELECT leased_runner_credential_id, lease_expires_at FROM agent_runs WHERE id = 'run_1'`).get() as Record<string, unknown>;
    expect(row).toMatchObject({ leased_runner_credential_id: r.runner.tokenId, lease_expires_at: null });
    expect((await getRunDetail(r.db, SCOPE, 'run_1', Date.now(), 'mem_viewer'))?.run).toMatchObject({ leasedBy: null, leaseExpiresAt: null });
    // The sweep takes running rows only, so a terminal row keeping a lease would never be swept.
    expect(await lapsedLeases(r.db, LEASE_UNTIL + 1, 10)).toEqual([]);
  });
});

describe('a credential says what it was minted for', () => {

  it('leaves a member credential that registered a run of its own a member runtime', async () => {
    const r = await rig();
    // The member run route records the caller's own credential as the dispatcher.
    r.sqlite.run(
      `INSERT INTO agent_runs (id, project_id, agent_id, task, status, started_at, dispatched_by)
       VALUES ('run_member', 'proj_1', 'myco-agent', 'digest', 'running', ?, ?)`,
      [NOW, r.workerCredential.tokenId],
    );
    const page = await listCredentials(r.db, NOW);
    expect(page.rows.find((row) => row.id === r.workerCredential.tokenId)?.purpose).toBe('person');
  });

  it('keeps a run credential a run credential once the run stops naming it', async () => {
    const r = await rig();
    await r.claim();
    expect(await settleLapsedLease(r.db, SCOPE, 'run_1', r.runner.principal, r.runCredential.tokenId, LEASE_UNTIL + 1)).toBe(true);
    const page = await listCredentials(r.db, NOW);
    expect(page.rows.find((row) => row.id === r.runCredential.tokenId)?.purpose).toBe('run');
  });
});
