import { reportRunnerContact, runnerCredential } from './helpers/worker-principal.js';
/**
 * What the Deployment's diagnostics document may say.
 *
 * It is built from the producers the Status page reads, served to an owner and
 * to nobody else, and it carries no free text: a store this handler could not
 * question is reported by a named state rather than by the error it raised, and
 * a refusal is a term from the closed vocabulary. The store-unusable branch is
 * the one that matters most — zeros there would read as "nothing attached" on the
 * one surface whose job is to say that nothing is known.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { deploymentDiagnostics } from '@myco-server-worker/core/diagnostics.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { sqliteEnv, memberHeaders } from './helpers/fixtures.js';
import { asOwner, OWNER_ENV } from './helpers/owner.js';

const NOW = 1_800_000_000_000;

async function rig() {
  const fixture = sqliteEnv();
  fixture.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
  // `fixture.env` is what a request is served with; the pipeline binds the store
  // per request, so a direct call is handed one.
  return { ...fixture, env: { ...fixture.env, ...OWNER_ENV }, serverEnv: { ...fixture.env, ...OWNER_ENV, db: fixture.db } };
}

describe('the Deployment names what it is configured to do', () => {
  it('omits text stored in timestamp columns and identifies unknown project dates', async () => {
    const r = await rig();
    const privateText = 'PRIVATE_TIMESTAMP_CONTENT';
    await ensureMember(r.db, 'mem_dates', NOW, 'admin', 'worker');
    const credential = await runnerCredential(r.db, 'build-box', NOW);
    r.sqlite.run(`INSERT INTO agent_runs (id, project_id, agent_id, task, status, queued_at)
      VALUES ('run_bad_date', 'proj_1', 'myco-agent', 'title-summary', 'queued', ?)`, [privateText]);
    r.sqlite.run(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,holds_content)
      VALUES ('proj_1','session_bad_date','build-box',?,?,?,1)`, [credential.tokenId, NOW, privateText]);
    r.sqlite.run('UPDATE projects SET archived_at = ? WHERE project_id = ?', [privateText, 'proj_1']);

    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    expect(document.store).toBe('readable');
    expect(document.queuedRuns?.find((row) => row.runId === 'run_bad_date')?.queuedAt).toBeNull();
    expect(document.projects?.find((row) => row.projectId === 'proj_1')).toMatchObject({
      lastActivityAt: null, archivedAt: null, unavailableFields: ['lastActivityAt', 'archivedAt'],
    });
    expect(JSON.stringify(document)).not.toContain(privateText);
  });

  it('keeps invalid worker timestamps and their derived recency unknown', async () => {
    const r = await rig();
    await ensureMember(r.db, 'mem_dates', NOW, 'admin', 'worker');
    const credential = await runnerCredential(r.db, 'build-box', NOW);
    await reportRunnerContact(r.db, { credentialId: credential.tokenId, machineId: 'build-box', offers: [], capabilities: [], reason: 'no_work', now: NOW });
    r.sqlite.run('UPDATE runner_contacts SET last_seen_at = ? WHERE runner_id = ?', ['invalid timestamp', credential.principal.runnerId]);
    r.sqlite.run(`INSERT INTO agent_runs (id, project_id, agent_id, task, status, queued_at, started_at, leased_runner_id, leased_runner_credential_id, lease_expires_at)
      VALUES ('run_bad_lease', 'proj_1', 'myco-agent', 'title-summary', 'running', ?, ?, ?, ?, ?)`, [NOW, NOW, credential.principal.runnerId, credential.tokenId, 1e20]);

    const worker = (await deploymentDiagnostics(r.serverEnv, NOW)).workers?.fleet[0];
    expect(worker).toMatchObject({ lastSeenAt: null, recent: null, busy: { runId: 'run_bad_lease', leaseExpiresAt: null } });
  });

  it('counts a stored claim reason outside the vocabulary rather than carrying its text', async () => {
    const r = await rig();
    await ensureMember(r.db, 'mem_w1', NOW, 'admin', 'a worker');
    const credential = await runnerCredential(r.db, 'build-box', NOW);
    await reportRunnerContact(r.db, { credentialId: credential.tokenId, machineId: 'build-box', offers: [], capabilities: [], reason: 'no_work', now: NOW });
    // The column carries no constraint, so an older or damaged writer can leave any
    // string where a reason belongs. This is that row.
    r.sqlite.run(`UPDATE runner_contacts SET last_reason = ? WHERE runner_id = ?`,
      ['refused: /Users/dev/.myco/secrets.env could not be read', credential.principal.runnerId]);

    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    expect(document.workers?.fleet[0]).toMatchObject({ lastReason: null, unknownReason: 1 });
    expect(JSON.stringify(document)).not.toContain('secrets.env');
    expect(JSON.stringify(document)).not.toContain('refused:');
  });

  it('carries only the fields it declares for a worker, so a producer growing one does not widen the document', async () => {
    const r = await rig();
    await ensureMember(r.db, 'mem_w1', NOW, 'admin', 'a worker');
    const credential = await runnerCredential(r.db, 'build-box', NOW);
    await reportRunnerContact(r.db, { credentialId: credential.tokenId, machineId: 'build-box', offers: [], capabilities: [], reason: 'no_work', now: NOW });
    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    expect(Object.keys(document.workers!.fleet[0]!).sort())
      .toEqual(['busy', 'capabilities', 'credentialId', 'eligible', 'lastReason', 'lastSeenAt', 'machineId', 'offers', 'recent', 'unknownCapabilities', 'unknownOffers', 'unknownReason']);
  });

  it('carries no capability name it does not know, so a worker cannot place its own text in the document', async () => {
    const r = await rig();
    await ensureMember(r.db, 'mem_w1', NOW, 'admin', 'a worker');
    const credential = await runnerCredential(r.db, 'build-box', NOW);
    // A worker reports whatever it likes; the endpoint stores every string it is given.
    await reportRunnerContact(r.db, {
      credentialId: credential.tokenId, machineId: 'build-box', offers: [],
      capabilities: ['repository-checkout', 'mt_thisisaverysecrettokenvalue', 'whatever-it-calls-itself'],
      reason: 'no_work', now: NOW,
    });

    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    const worker = document.workers!.fleet[0]!;
    expect(worker.capabilities).toEqual(['repository-checkout']);
    expect(worker.unknownCapabilities).toBe(2);
    expect(JSON.stringify(document)).not.toContain('mt_thisisaverysecrettokenvalue');
  });

  it('counts unknown worker offers without exporting their supplied identifiers', async () => {
    const r = await rig();
    await ensureMember(r.db, 'mem_w1', NOW, 'admin', 'a worker');
    const credential = await runnerCredential(r.db, 'build-box', NOW);
    await reportRunnerContact(r.db, {
      credentialId: credential.tokenId, machineId: 'build-box', capabilities: [], reason: 'no_work', now: NOW,
      offers: [{ id: 'codex', authenticated: true }, { id: 'sk_synthetic_private_value', authenticated: false }],
    });
    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    expect(document.workers?.fleet[0]).toMatchObject({ offers: [{ id: 'codex', authenticated: true }], unknownOffers: 1 });
    expect(JSON.stringify(document)).not.toContain('sk_synthetic_private_value');
  });
});

describe('the document is an owner surface', () => {
  it('downloads an unavailable-store document when a diagnostic query fails after admission', async () => {
    const r = await rig();
    r.sqlite.run('DROP TABLE runner_contacts');
    const res = await worker.fetch(await asOwner(r.db, '/api/diagnostics'), r.env);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toContain('attachment; filename="myco-diagnostics-');
    const document = await res.json() as { store: string; schema: { found: number }; workers: unknown };
    expect(document.store).toBe('unavailable');
    expect(document.schema.found).toBeGreaterThan(0);
    expect(document.workers).toBeNull();
  });

  it('is served to an owner as a downloadable attachment', async () => {
    const r = await rig();
    const res = await worker.fetch(await asOwner(r.db, '/api/diagnostics'), r.env);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('content-disposition')).toContain('attachment; filename="myco-diagnostics-');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await res.json() as { bundle: string }).bundle).toBe('myco.deployment.diagnostics');
  });

  it('is refused to a member credential, which is not the owner path', async () => {
    const r = await rig();
    await ensureMember(r.db, 'mem_m1', NOW, 'member', 'a member');
    const credential = await runnerCredential(r.db, 'laptop', NOW);
    const res = await worker.fetch(new Request('https://s/api/diagnostics', { headers: memberHeaders(credential.token) }), r.env);
    expect(res.status).not.toBe(200);
  });
});
