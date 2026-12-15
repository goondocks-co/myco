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
import { deploymentDiagnostics, declaredWork } from '@myco-server-worker/core/diagnostics.js';
import { issueMemberToken } from './helpers/member-token.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { VECTOR_LOST_MS, VECTOR_REWRITE_LIMIT } from '@myco-server-worker/core/embedding/provider.js';
import { sqliteEnv, memberHeaders } from './helpers/fixtures.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { embeddingProviderFor } from '@myco-server-worker/core/embedding/configured-provider.js';
import { BUN_EMBEDDING_PLATFORM } from '@myco-server-worker/platform/bun/env.js';
import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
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

  it('serves its schema, capabilities, workers, queue and projects to an owner', async () => {
    const r = await rig();
    await ensureMember(r.db, 'mem_w1', NOW, 'admin', 'a worker');
    const credential = await runnerCredential(r.db, 'build-box', NOW);
    await reportRunnerContact(r.db, {
      credentialId: credential.tokenId, machineId: 'build-box',
      offers: [{ id: 'codex', authenticated: false }], capabilities: ['repository-checkout'], reason: 'no_harness', now: NOW,
    });
    r.sqlite.run(
      `INSERT INTO agent_runs (id, project_id, agent_id, task, status, queued_at, held_by)
       VALUES ('run_q', 'proj_1', 'myco-agent', 'title-summary', 'queued', ?, 'worker')`,
      [NOW],
    );

    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    expect(document).toMatchObject({ bundle: 'myco.deployment.diagnostics', store: 'readable' });
    expect(document.schema.matches).toBe(true);
    expect(document.workers?.runsQueued).toBe(1);
    expect(document.workers?.fleet[0]).toMatchObject({ machineId: 'build-box', lastReason: 'no_harness', recent: true });
    expect(document.queuedRuns?.[0]).toMatchObject({ runId: 'run_q', task: 'title-summary', heldBy: 'worker', launched: false });
    expect(document.projects?.some((p) => p.projectId === 'proj_1')).toBe(true);
    expect(document.projects?.find((p) => p.projectId === 'proj_1')).toMatchObject({
      lastActivityAt: null, archivedAt: null, unavailableFields: [],
    });
    expect(document.ingestBacklog).toMatchObject({ pendingTranscripts: 0, pendingImportedTranscripts: 0 });
    // No embedding model is configured, so nothing is calibrated and nothing is counted.
    expect(document.missingSporeVectors).toBeNull();
  });

  it('keeps diagnostics readable while run admission is building', async () => {
    const r = await rig();
    try {
      r.sqlite.run("INSERT INTO agent_runs(project_id,id,agent_id,task,status,queued_at) VALUES('proj_1','building-run','myco-agent','title-summary','queued',?)", [NOW]);
      const ready = await deploymentDiagnostics(r.serverEnv, NOW);
      r.sqlite.run("UPDATE projection_catchup SET done=0 WHERE projection='run_admission'");
      const building = await deploymentDiagnostics(r.serverEnv, NOW);
      expect(building.store).toBe('readable');
      expect(building.workers).toMatchObject({ state: 'building', workersBusy: null, runsQueued: null, fleet: ready.workers!.fleet });
      expect(building.queuedRuns).toEqual(ready.queuedRuns);
      expect(building.projects).toEqual(ready.projects);
      expect(building.projects?.some(project => project.projectId === 'proj_1')).toBe(true);
      expect(building.ingestBacklog).toEqual(ready.ingestBacklog);
      expect(building.ingestBacklog).not.toBeNull();
    } finally { r.sqlite.close(); }
  });

  it('counts the spores left out of relevance calibration under the configured model while the vector store does not return their vectors', async () => {
    const r = await rig();
    const receipt = (record: string, model: string, ready: number, rewrites: number, updatedAt: number) => {
      r.sqlite.run(`INSERT OR IGNORE INTO spores (project_id, id, agent_id, content, observation_type, created_at) VALUES ('proj_1', ?, 'myco-agent', ?, 'decision', 1)`, [record, `spore ${record}`]);
      r.sqlite.run(`INSERT INTO embedding_receipts (project_id, model_key, id, type, record_id, revision, ready, updated_at, rewrites)
        SELECT project_id, ?, ?, type, record_id, revision, ?, ?, ? FROM embedding_versions WHERE project_id = 'proj_1' AND type = 'spore' AND record_id = ?`,
      [model, `${model}-${record}`, ready, updatedAt, rewrites, record]);
    };
    r.sqlite.run(`INSERT INTO embedding_models (project_id, model_key, complete) VALUES ('proj_1', 'm', 1)`);
    receipt('calibrated', 'm', 1, 0, NOW);
    receipt('queued-again', 'm', 0, 1, NOW);
    receipt('due-again', 'm', 1, 1, NOW - VECTOR_LOST_MS);
    receipt('waited-on', 'm', 1, 1, NOW);
    receipt('given-up', 'm', 1, VECTOR_REWRITE_LIMIT, NOW - VECTOR_LOST_MS);
    receipt('claimed', 'm', -1, 1, NOW);
    receipt('given-up', 'old-model', 1, VECTOR_REWRITE_LIMIT, NOW - VECTOR_LOST_MS);
    const env = { ...r.serverEnv, vectors: {} as never, embeddingProviderFor: async () => ({ provider: { modelKey: 'm', embed: async () => [1] }, reason: null }) };
    const document = await deploymentDiagnostics(env, NOW);
    expect(document.missingSporeVectors).toEqual([{ projectId: 'proj_1', rewriting: 2, waiting: 1, abandoned: 1 }]);
    const sealedWith = (letter: string) => wrappingKeyFromText(async () => btoa(letter.repeat(32)), 'test');
    const chosen = { ...env, embeddingProviderFor: (choice?: Parameters<typeof embeddingProviderFor>[4]) =>
      embeddingProviderFor(r.db, sealedWith('b'), fetch, BUN_EMBEDDING_PLATFORM, choice) };
    expect((await deploymentDiagnostics(chosen, NOW)).missingSporeVectors).toBeNull();
    await deploymentSecretStore(r.db, sealedWith('a')).put('openai', 'a-stored-provider-key', 'operator', 1);
    for (const provider of ['openai', 'ollama']) {
      r.sqlite.run(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('embedding.provider', ?, 1, 'operator')`, [JSON.stringify(provider)]);
      expect(await deploymentDiagnostics(chosen, NOW)).toMatchObject({ store: 'readable', missingSporeVectors: { state: 'unavailable' } });
    }
    r.sqlite.run("UPDATE projection_catchup SET done=0 WHERE projection='embedding_calibration'");
    expect((await deploymentDiagnostics(env, NOW)).missingSporeVectors).toBeNull();
  });

  it('labels a nonempty backlog as a transcript count', async () => {
    const r = await rig();
    await ensureMember(r.db, 'mem_backlog', NOW, 'member', 'backlog member');
    const credential = await runnerCredential(r.db, 'machine', NOW);
    r.sqlite.run(`INSERT INTO transcripts(project_id,transcript_id,session_id,machine_id,size,first_received_at,last_received_at,token_id)
      VALUES ('proj_1','tx_pending','session_pending','machine',2048,?,?,?)`, [NOW, NOW, credential.tokenId]);
    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    expect(document.ingestBacklog).toMatchObject({ pendingTranscripts: 1, pendingImportedTranscripts: 0, pendingImportedBytes: 0 });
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

  it('carries a known reason and counts none unknown', async () => {
    const r = await rig();
    await ensureMember(r.db, 'mem_w1', NOW, 'admin', 'a worker');
    const credential = await runnerCredential(r.db, 'build-box', NOW);
    await reportRunnerContact(r.db, { credentialId: credential.tokenId, machineId: 'build-box', offers: [], capabilities: [], reason: 'no_harness', now: NOW });

    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    expect(document.workers?.fleet[0]).toMatchObject({ lastReason: 'no_harness', unknownReason: 0 });
  });

  it('records no reason for a lease holder that has never reported one', async () => {
    const r = await rig();
    await ensureMember(r.db, 'mem_w1', NOW, 'admin', 'a worker');
    const credential = await runnerCredential(r.db, 'legacy-box', NOW);
    r.sqlite.run(
      `INSERT INTO agent_runs (id, project_id, agent_id, task, status, queued_at, started_at, leased_runner_id, leased_runner_credential_id, lease_expires_at)
       VALUES ('run_held', 'proj_1', 'myco-agent', 'title-summary', 'running', ?, ?, ?, ?, ?)`,
      [NOW, NOW, credential.principal.runnerId, credential.tokenId, NOW + 90_000],
    );
    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    expect(document.workers?.fleet[0]).toMatchObject({ lastReason: null, unknownReason: null, lastSeenAt: 0 });
  });

  it('counts a queued row whose task and holder are outside their vocabularies, keeping the run id', async () => {
    const r = await rig();
    const rows: [string, string, string][] = [
      ['run_odd', 'exfiltrate /Users/dev/.ssh/id_ed25519', 'a reason the operator typed'],
      // A key every object inherits is not a declaration, and must not read as one.
      ['run_proto', 'constructor', '__proto__'],
      ['run_proto2', 'toString', 'constructor'],
    ];
    for (const [id, task, heldBy] of rows) {
      r.sqlite.run(
        `INSERT INTO agent_runs (id, project_id, agent_id, task, status, queued_at, held_by)
         VALUES (?, 'proj_1', 'myco-agent', ?, 'queued', ?, ?)`,
        [id, task, NOW, heldBy],
      );
    }
    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    for (const [id] of rows) {
      // The run id stays: it is what correlates the row with the queue.
      expect(document.queuedRuns?.find((row) => row.runId === id))
        .toMatchObject({ runId: id, task: null, unknownTask: 1, heldBy: null, unknownHeldBy: 1 });
    }
    expect(JSON.stringify(document)).not.toContain('id_ed25519');
    expect(JSON.stringify(document)).not.toContain('operator typed');
  });

  it('keeps a retained task and a holder the shared vocabulary names', async () => {
    const r = await rig();
    r.sqlite.run(
      `INSERT INTO agent_runs (id, project_id, agent_id, task, status, queued_at, held_by)
       VALUES ('run_ok', 'proj_1', 'myco-agent', 'title-summary', 'queued', ?, 'worker')`,
      [NOW],
    );
    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    expect(document.queuedRuns?.find((row) => row.runId === 'run_ok'))
      .toMatchObject({ task: 'title-summary', unknownTask: 0, heldBy: 'worker', unknownHeldBy: 0 });
  });

  it('names no task for a held run whose stored task the catalogue does not retain', async () => {
    const r = await rig();
    await ensureMember(r.db, 'mem_w1', NOW, 'admin', 'a worker');
    const credential = await runnerCredential(r.db, 'build-box', NOW);
    r.sqlite.run(
      `INSERT INTO agent_runs (id, project_id, agent_id, task, status, queued_at, started_at, leased_runner_id, leased_runner_credential_id, lease_expires_at)
       VALUES ('run_busy', 'proj_1', 'myco-agent', ?, 'running', ?, ?, ?, ?, ?)`,
      ['whatever the caller sent', NOW, NOW, credential.principal.runnerId, credential.tokenId, NOW + 90_000],
    );
    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    expect(document.workers?.fleet[0]?.busy).toMatchObject({ runId: 'run_busy', task: null, unknownTask: 1 });
    expect(JSON.stringify(document)).not.toContain('whatever the caller sent');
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

  it('answers what it is configured to run, and the work it declares, from the registry', async () => {
    const r = await rig();
    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    expect(document.declaredWork.length).toBe(declaredWork().length);
    expect(document.declaredWork.some((w) => w.kind === 'job')).toBe(true);
    expect(document.refusalVocabulary.length).toBeGreaterThan(0);
    expect(document.omissions.join(' ')).toContain('credentials');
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

describe('a store the handler could not question is not an empty Deployment', () => {
  it('preserves the schema version when a later diagnostic query fails', async () => {
    const r = await rig();
    r.sqlite.run("UPDATE schema_meta SET value = '43' WHERE key = 'version'");
    r.sqlite.run('DROP TABLE runner_contacts');
    const document = await deploymentDiagnostics(r.serverEnv, NOW);
    expect(document.store).toBe('unavailable');
    expect(document.schema).toMatchObject({ found: 43, matches: false });
    expect(document.workers).toBeNull();
    expect(document.ingestBacklog).toBeNull();
    expect(document.missingSporeVectors).toBeNull();
  });

  it('answers a named state with nulls, never zero workers and no projects', async () => {
    const r = await rig();
    const broken = {
      ...r.serverEnv,
      db: { prepare: () => { throw new Error('/var/data/myco.sqlite is not a database'); } } as unknown as typeof r.serverEnv.db,
    };
    const document = await deploymentDiagnostics(broken, NOW);
    expect(document.store).toBe('unavailable');
    expect(document.schema).toEqual({ expected: document.schema.expected, found: null, matches: false });
    expect(document.workers).toBeNull();
    expect(document.queuedRuns).toBeNull();
    expect(document.projects).toBeNull();
    expect(document.ingestBacklog).toBeNull();
    expect(document.missingSporeVectors).toBeNull();
    // The platform's message never travels; the state names the condition.
    expect(JSON.stringify(document)).not.toContain('myco.sqlite');
    // What this server is configured to do is still answered.
    expect(document.declaredWork.length).toBeGreaterThan(0);
  });
});

describe('the document is an owner surface', () => {
  it('returns unavailable without an attachment when live membership cannot be checked', async () => {
    const r = await rig();
    r.sqlite.run('DROP TABLE members');
    const res = await worker.fetch(await asOwner(r.db, '/api/diagnostics'), r.env);
    expect(res.status).toBe(503);
    expect(res.headers.get('content-disposition')).toBeNull();
    expect(await res.json() as { error: string }).toEqual({ error: 'unavailable' });
  });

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
