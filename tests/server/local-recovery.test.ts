import { expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { readLocalRecord, readLocalSecrets } from '@myco/server/local.js';
import { uuid, memberHeaders } from '../myco-server/helpers/fixtures.js';
import { sqliteRelationalStore } from '../../packages/myco-server/src/platform/bun/sqlite.js';
import { sqliteVectorStore } from '../../packages/myco-server/src/platform/bun/vectors.js';
import { diskBlobStore } from '../../packages/myco-server/src/platform/bun/blobs.js';
import { deploymentSecretStore } from '../../packages/myco-server/src/core/secrets.js';
import { reconcileEmbedding, type EmbeddingContext } from '../../packages/myco-server/src/core/embedding/reconcile.js';
import { reconcileHubness } from '../../packages/myco-server/src/core/embedding/hubness.js';
import { calibrationHasWork } from '../../packages/myco-server/src/db/embeddings/calibration.js';
import { hasEmbeddingWork } from '../../packages/myco-server/src/core/embedding/work.js';
import { catchUpProjections } from '../../packages/myco-server/src/db/projections/catchup.js';
import { searchDeployment } from '../myco-server/helpers/search-fixture.js';
import { migrateOnly, startDeployment } from '../../packages/myco-server/src/platform/bun/server-main.js';
import { storeEnv, turnStatisticsView, viewDifferences } from '../myco-server/helpers/turn-statistics-fixtures.js';
import { SERVER_SCHEMA_VERSION } from '../../packages/myco-server/src/constants.js';
import { RECOVERED_SWITCH } from '../../packages/myco-server/src/core/embedding/switch-store.js';
import { assertRecoveryBudget } from './budget-recovery-fixture.js';
import { assertServedAfterStartup, fixture } from './helpers/local-recovery.js';
import { machineEntry } from '../myco-server/helpers/agents-list.js';
import { prepareDispatch } from '@myco-server-worker/core/harness.js';
import { run as serverCommand } from '@myco/cli/server.js';
import { releaseProvenance } from '@myco-server-worker/core/release-provenance.js';
import { providerCredentialReady } from '@myco-server-worker/core/provider-credentials.js';
import { sealedLoginUsable } from '@myco-server-worker/core/secrets.js';
import { serve } from '@myco-server-worker/entry/bun.js';
import { issueMemberToken } from '../myco-server/helpers/member-token.js';
import { signSession, SESSION_COOKIE } from '@myco-server-worker/auth/owner/cookie.js';
import { restoreLocalDeployment } from '@myco/server/local-recovery.js';
import { wrappingKeyFromText } from '../../packages/myco-server/src/platform/wrapping-key.js';
import { recoveryAuthoritySnapshot, assertRecoveredAuthority } from './recovery-authority-fixture.js';
import fs from 'node:fs';
import path from 'node:path';
import type { ServerEnv } from '../../packages/myco-server/src/core/adapters.js';

for(const budgetSource of ['current','pre-budget'] as const) {
  it(`retains all attempt prices through a full native recovery and repeated startup migration (${budgetSource})`,async()=>{
    const f=await fixture('local',{budgetSource});
    try {
      await f.restore();
      expect(migrateOnly(f.paths.databasePath)).toBe(0);
      expect(migrateOnly(f.paths.databasePath)).toBe(0);
      const db=new Database(f.paths.databasePath);
      try{await assertRecoveryBudget(db,budgetSource==='current',Date.now());}finally{db.close();}
    }finally{f.cleanup();}
  }, 90_000);
}

for(const learningSource of ['paused','pre-pause'] as const) {
  it(`recovers paused learning preferences and migrates a snapshot lacking the pause state (${learningSource})`, async () => {
    const f=await fixture('local',{learningSource});
    try {
      await f.restore();
      const restored=new Database(f.paths.databasePath,{readonly:true});
      try {
        expect(restored.query("SELECT value FROM schema_meta WHERE key='learning_paused_at'").get())
          .toBeNull();
        const live=restored.query("SELECT value FROM deployment_settings WHERE leaf='agent.tasks'").get() as {value:string};
        expect(JSON.parse(live.value)).toEqual({'extract-curate':{enabled:false,memberRunsPerDay:7}});
        const retired=restored.query("SELECT value,updated_at,updated_by FROM retired_deployment_settings WHERE leaf='agent.tasks.extract-curate.schedule'").get();
        expect(retired).toEqual({value:JSON.stringify({'extract-curate':{schedule:{enabled:false,memberRunsPerDay:7,intervalSeconds:60}}}),
          updated_at:123,updated_by:'owner'});
      } finally {restored.close();}
    } finally {f.cleanup();}
  }, 90_000);
}

it('recovers hosted data, independently wrapped credentials and pinned artifacts into a fresh native volume', async () => {
  const f = await fixture();
  try {
    const original = fs.readFileSync(path.join(f.artifact, 'myco.sqlite'));
    const sourceRows = f.source.sqlite.query('SELECT * FROM spores').all();
    expect(await f.restore()).toMatchObject({ rebuildEmbeddings: true });
    expect(fs.readFileSync(path.join(f.artifact, 'myco.sqlite'))).toEqual(original);
    expect(readLocalRecord(f.paths)).toMatchObject({ port: 18901, sourceFrom: 'socket' });
    expect(readLocalSecrets(f.paths)).toEqual(f.secrets);
    const db = new Database(f.paths.databasePath);
    try {
      const store = sqliteRelationalStore(db);
      expect(db.query('SELECT * FROM spores').all()).toEqual(sourceRows);
      expect(await deploymentSecretStore(store, f.key).get('fixture')).toBe('recovered-secret');
      expect(db.query('SELECT pinned FROM backups WHERE id=?').get(f.backup.id)).toEqual({ pinned: 1 });
      expect(fs.readFileSync(path.join(f.paths.blobDir, f.backup.key)))
        .toEqual(fs.readFileSync(path.join(f.artifact, 'blobs', f.backup.key)));
      // The switch waits for an admin here, and what the rebuilt index passes over is found again.
      expect(db.query('SELECT state, reason, retry_at FROM embedding_switches').all()).toEqual([{ state: 'paused', reason: RECOVERED_SWITCH, retry_at: null }]);
      expect(db.query('SELECT COUNT(*) AS n FROM embedding_resets').get()).toEqual({ n: (db.query('SELECT COUNT(*) AS n FROM projects').get() as { n: number }).n });
      while ((await catchUpProjections(store, { budget: { calls: 200, wallMs: 10_000 } })).more);
      expect(db.query('SELECT COUNT(*) AS n FROM embedding_source_failures').get()).toEqual({ n: 0 });
      expect(await hasEmbeddingWork(store, 'proj_1', f.provider.modelKey, 2000)).toBe(true);
      const vectors = sqliteVectorStore(db);
      expect(await reconcileEmbedding({ db: store, blobs: diskBlobStore(f.paths.blobDir), provider: f.provider, vectors }, 'proj_1', 2000))
        .toEqual({ phase: 'missing', processed: 1 });
      const search = await searchDeployment({ db: store, vectors, embeddingProvider: async () => f.provider } as unknown as ServerEnv, { projectId: 'proj_1' }, { query: 'architecture', mode: 'semantic' }, 'member:test');
      expect(search.hits.map((row) => row.id)).toEqual(['memory']);
    } finally { db.close(); }
    await assertServedAfterStartup(f);
    expect(fs.readFileSync(path.join(f.artifact, 'myco.sqlite'))).toEqual(original);
    await expect(f.restore()).rejects.toThrow('fresh local Deployment directory');
  } finally { f.cleanup(); }
});

it('a native recovery drops members naming stored pages it did not carry and calibrates again from the carried vectors', async () => {
  const f = await fixture('local', { sealedCalibration: true });
  try {
    const memberRows = (sqlite: Database) => sqlite.query('SELECT id,n,mean,m2 FROM embedding_hubness_members ORDER BY id').all();
    const before = memberRows(f.source.sqlite);
    expect(before).toHaveLength(61);
    expect(f.source.sqlite.query("SELECT COUNT(*) AS n FROM embedding_hubness_members WHERE page_id IS NOT NULL AND vector=''").get()).toEqual({ n: 50 });
    const carried = (f.source.sqlite.query('SELECT COUNT(*) AS n FROM local_vectors').get() as { n: number }).n;
    expect(await f.restore()).toMatchObject({ rebuildEmbeddings: false });
    const db = new Database(f.paths.databasePath);
    try {
      expect(db.query('SELECT COUNT(*) AS n FROM embedding_vector_pages').get()).toEqual({ n: 0 });
      expect(db.query('SELECT COUNT(*) AS n FROM embedding_hubness_members').get()).toEqual({ n: 0 });
      expect(db.query('SELECT COUNT(*) AS n FROM local_vectors').get()).toEqual({ n: carried });
      const store = sqliteRelationalStore(db);
      const context = { db: store, blobs: diskBlobStore(f.paths.blobDir), provider: f.provider, vectors: sqliteVectorStore(db) } as unknown as EmbeddingContext;
      expect(await calibrationHasWork(store, 'proj_1', f.provider.modelKey, 1000)).toBe(true);
      let phases = new Set<string>();
      for (let i = 0; i < 40; i++) {
        const step = await reconcileHubness(context, 'proj_1', 1000);
        phases = phases.add(step.phase);
        if (step.processed === 0) break;
      }
      expect(phases.has('vector-page')).toBe(false);
      expect(await calibrationHasWork(store, 'proj_1', f.provider.modelKey, 1000)).toBe(false);
      expect(memberRows(db)).toEqual(before);
    } finally { db.close(); }
  } finally { f.cleanup(); }
}, 120_000);

it('preserves a native snapshot and its vectors without resetting their ready receipts', async () => {
  const f = await fixture('local');
  try {
    const original = fs.readFileSync(path.join(f.artifact, 'myco.sqlite'));
    expect(await f.restore()).toMatchObject({ rebuildEmbeddings: false });
    const db = new Database(f.paths.databasePath, { readonly: true });
    try {
      expect(db.query('SELECT ready FROM embedding_receipts').all()).toEqual([{ ready: 1 }]);
      // The kept index keeps what it passes over; the switch still waits for an admin here.
      expect(db.query('SELECT COUNT(*) AS n FROM embedding_source_failures').get()).toEqual({ n: 1 });
      expect(db.query('SELECT state, reason FROM embedding_switches').all()).toEqual([{ state: 'paused', reason: RECOVERED_SWITCH }]);
    }
    finally { db.close(); }
    // No embedding rebuild is needed, and the object lifecycle is still reset and the objects named for this volume.
    await assertServedAfterStartup(f);
    expect(fs.readFileSync(path.join(f.artifact, 'myco.sqlite'))).toEqual(original);
  } finally { f.cleanup(); }
});

it('recovers every turn statistic, Myco activity, spilled tool input and turn reader of its sessions through a full native recovery', async () => {
  const f = await fixture('local', { turnStatistics: true });
  try {
    const now = Date.now(), source = await turnStatisticsView(storeEnv(f.source.db, f.source.bucket), 'proj_1', now);
    expect([(source.turn_detail![`overflow|${uuid(200)}`] as any).tools.mycoActivity.overflow, Object.keys(source.tool_inputs!)]).toEqual([4, [`late-failure|${uuid(301)}`]]);
    f.source.bucket.objects.clear();
    await f.restore();
    const db = new Database(f.paths.databasePath);
    try { expect(viewDifferences(source, await turnStatisticsView(storeEnv(sqliteRelationalStore(db), diskBlobStore(f.paths.blobDir)), 'proj_1', now))).toEqual([]); }
    finally { db.close(); }
  } finally { f.cleanup(); }
});

it('recovers a schema-41 artifact through the one migration applier, then starts and serves it', async () => {
  const f = await fixture('local', { legacy: true });
  try {
    const original = fs.readFileSync(path.join(f.artifact, 'myco.sqlite'));
    const legacy = new Database(path.join(f.artifact, 'myco.sqlite'), { readonly: true });
    try { expect(legacy.query("SELECT 1 FROM pragma_table_info('blobs') WHERE name = 'generation'").get()).toBeNull(); }
    finally { legacy.close(); }
    // The result names the published volume's schema, and the source artifact keeps the schema it was captured at.
    expect(await f.restore()).toMatchObject({ schemaVersion: SERVER_SCHEMA_VERSION });
    expect(JSON.parse(fs.readFileSync(path.join(f.paths.root, 'recovered-from.json'), 'utf8')).snapshot.schemaVersion).toBe(41);
    await assertServedAfterStartup(f);
    expect(fs.readFileSync(path.join(f.artifact, 'myco.sqlite'))).toEqual(original);
  } finally { f.cleanup(); }
}, 90_000);

it('refuses an unreadable wrapping key or corrupted artifact without publishing a destination', async () => {
  const f = await fixture();
  try {
    const originalSecrets = fs.readFileSync(f.secretsFile);
    fs.writeFileSync(f.secretsFile, originalSecrets.toString().replace(f.secrets.SECRET_WRAP_KEY, Buffer.alloc(32, 8).toString('base64')));
    await expect(f.restore()).rejects.toThrow('cannot open all stored credentials');
    expect(fs.existsSync(f.paths.root)).toBe(false);
    expect(fs.readdirSync(path.dirname(f.paths.root))).toEqual(['local.lock']);
    fs.writeFileSync(f.secretsFile, originalSecrets);
    const object = path.join(f.artifact, 'blobs', f.backup.key);
    const bytes = fs.readFileSync(object);
    fs.writeFileSync(object, 'damaged artifact');
    await expect(f.restore()).rejects.toThrow('completed recovery blob no longer matches');
    expect(fs.existsSync(f.paths.root)).toBe(false);
    fs.writeFileSync(object, bytes);
    expect(await f.restore()).toMatchObject({ rebuildEmbeddings: true });
  } finally { f.cleanup(); }
});

it('carries a recorded fleet into the restored native record, leaves its network settings as they were, and says what it carried', async () => {
  const f = await fixture('local', { configuration: { port: 8787, origin: 'https://source.example.test', sourceFrom: 'header', trustedHeader: 'x-forwarded-for', trustedHops: 1, fleet: 3 } });
  try {
    const lines: string[] = [];
    await f.restore((line) => lines.push(line));
    // Only the fleet is carried; the network settings stay this Deployment's own defaults, as native restore published before.
    expect(readLocalRecord(f.paths)).toEqual({ port: 18901, sourceFrom: 'socket', fleet: 3 });
    expect(lines).toContain('Recorded fleet 3 carried to the restored Deployment.');
  } finally { f.cleanup(); }
});

it('refuses a recorded fleet that is not a whole number of runtimes without publishing a destination', async () => {
  const f = await fixture('local', { configuration: { port: 8787, fleet: 'local' } });
  try {
    await expect(f.restore()).rejects.toThrow('not a whole number of runtimes');
    expect(fs.existsSync(f.paths.root)).toBe(false);
  } finally { f.cleanup(); }
});

/**
 * A Deployment that holds no sign-in credentials is still recoverable.
 *
 * `--new-signin` asks for a fresh session secret and only the wrapping key the artifact was sealed under, which is
 * what a self-hosted Deployment that never configured GitHub sign-in has to supply. Without it, such a Deployment
 * could take automatic backups it could never restore.
 */
it('recovers with a fresh sign-in from the wrapping key alone, for a Deployment holding no sign-in credentials', async () => {
  const f = await fixture();
  try {
    // Only the wrapping key, as an owner who configured no GitHub sign-in holds.
    fs.writeFileSync(f.secretsFile, `SECRET_WRAP_KEY=${f.secrets.SECRET_WRAP_KEY}\n`, { mode: 0o600 });
    await expect(restoreLocalDeployment({ sourceRetired: true, source: f.artifact, secretsFile: f.secretsFile, paths: f.paths, port: 18902 }))
      .rejects.toThrow('recovery requires independently supplied SESSION_SECRET');

    const restored = await restoreLocalDeployment({ sourceRetired: true,
      source: f.artifact, secretsFile: f.secretsFile, paths: f.paths, port: 18902, newSignIn: true,
    });
    expect(restored.schemaVersion).toBeGreaterThan(0);
    // The volume is published with a session secret of its own and no sign-in credentials carried over.
    const published = fs.readFileSync(f.paths.secretsFile, 'utf8');
    expect(published).toContain('SECRET_WRAP_KEY=');
    expect(published).toContain('SESSION_SECRET=');
    expect(published).not.toContain('GITHUB_CLIENT_ID=');
  } finally { f.cleanup(); }
});

for (const tenantMode of ['replacement', 'fork'] as const) {
  it(`native ${tenantMode} publishes the approved tenant and copied-authority contract`, async () => {
    const f = await fixture('local', { authority: true });
    try {
      const original = fs.readFileSync(path.join(f.artifact, 'myco.sqlite'));
      const sourceId = f.source.sqlite.query("SELECT value FROM schema_meta WHERE key='deployment_id'").get() as { value: string };
      const history = f.source.sqlite.query('SELECT * FROM spores').all();
      const authorities = recoveryAuthoritySnapshot(f.source.sqlite);
      await f.restore(undefined, tenantMode);
      const db = new Database(f.paths.databasePath, { readonly: true });
      try {
        const destinationId = db.query("SELECT value FROM schema_meta WHERE key='deployment_id'").get() as { value: string };
        if (tenantMode === 'replacement') expect(destinationId).toEqual(sourceId);
        else expect(destinationId.value).not.toBe(sourceId.value);
        expect(db.query('SELECT * FROM spores').all()).toEqual(history);
        assertRecoveredAuthority(db, authorities, tenantMode);
        const published = readLocalSecrets(f.paths);
        if (tenantMode === 'fork') expect(published.SESSION_SECRET).not.toBe(f.secrets.SESSION_SECRET);
        else expect(published.SESSION_SECRET).toBe(f.secrets.SESSION_SECRET);
      } finally { db.close(); }
      const started = await serve({ databasePath: f.paths.databasePath, blobDir: f.paths.blobDir,
        port: 0, bind: 'loopback', transport: 'loopback', sourceFrom: 'socket', wakeLoop: false, ...readLocalSecrets(f.paths) });
      try {
        const origin = `http://127.0.0.1:${started.port}`;
        const oldSession = await signSession(f.secrets.SESSION_SECRET, { aud: sourceId.value, sub: '583231', login: 'fixture', iat: Date.now(), exp: Date.now() + 60_000 });
        expect((await fetch(`${origin}/api/projects`, { headers: { cookie: `${SESSION_COOKIE}=${oldSession}` } })).status)
          .toBe(tenantMode === 'fork' ? 401 : 200);
        expect((await fetch(`${origin}/members/status`, { method: 'POST', headers: memberHeaders(f.carriedToken!.token), body: '{}' })).status)
          .toBe(tenantMode === 'fork' ? 401 : 200);
        const current = await issueMemberToken(started.env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
        expect((await fetch(`${origin}/members/status`, { method: 'POST', headers: memberHeaders(current.token), body: '{}' })).status).toBe(200);
      } finally { await started.stop(); }
      expect(fs.readFileSync(path.join(f.artifact, 'myco.sqlite'))).toEqual(original);
      await assertServedAfterStartup(f);
    } finally { f.cleanup(); }
  });
}

/** Claude Code on the key stored as `anthropic`. */
const STORED = { ...machineEntry('claude-code'), login: { ...machineEntry('claude-code').login, kind: null, sealedName: 'anthropic' } };

it('restores without held wrapping material, starts the server and names each credential to enter again', async () => {
  const f = await fixture('local', { credentialConsumers: true });
  try {
    expect(await sealedLoginUsable(f.source.db, f.key)(STORED)).toBe(true);
    await expect(restoreLocalDeployment({ sourceRetired: true, source: f.artifact, paths: f.paths, secretsFile: f.secretsFile, newCredentials: true })).rejects.toThrow('both --new-credentials and SECRET_WRAP_KEY');
    fs.writeFileSync(f.secretsFile, Object.entries(f.secrets).filter(([name]) => name !== 'SECRET_WRAP_KEY').map(([name, value]) => `${name}=${value}`).join('\n'));
    await expect(f.restore()).rejects.toThrow('--new-credentials');
    const lines: string[] = [];
    const previousHome = process.env.MYCO_HOME;
    const previousLog = console.log;
    try {
      process.env.MYCO_HOME = path.dirname(path.dirname(f.paths.root));
      console.log = line => { lines.push(String(line)); };
      await serverCommand(['restore', '--target', 'local', '--from', f.artifact, '--secrets-from', f.secretsFile,
        '--new-credentials', '--source-retired', '--yes']);
    } finally { process.env.MYCO_HOME = previousHome; console.log = previousLog; }
    const secrets = readLocalSecrets(f.paths);
    expect(secrets.SECRET_WRAP_KEY !== f.secrets.SECRET_WRAP_KEY).toBe(true);
    const server = await startDeployment({ databasePath: f.paths.databasePath, blobDir: f.paths.blobDir, port: 0,
      sourceFrom: 'socket', transport: 'loopback' });
    try {
      const key = wrappingKeyFromText(async () => secrets.SECRET_WRAP_KEY, 'fixture');
      const store = deploymentSecretStore(server.env.db, key);
      expect(await store.list()).toEqual([]);
      // The connection is kept as configuration; reading it waits for the App key, which is generated again and imported.
      expect(await prepareDispatch(server.env, 'canopy-map', 'proj_1')).toEqual({ ok: false, refusal: 'repository_unavailable' });
      expect((await releaseProvenance(server.env.db).describe('proj_1')).repository).toEqual({ url: 'https://github.com/example/source', branch: 'main' });
      expect(await providerCredentialReady(server.env.db, key, 'openai')).toBe(false);
      expect(await sealedLoginUsable(server.env.db, key)(STORED)).toBe(false);
      expect(await deploymentSecretStore(server.env.db, key).get('single-turn')).toBeNull();
      expect(lines.join('\n')).toContain('OpenAI: Settings → Connections');
      expect(lines.join('\n')).not.toMatch(/repository:|release-provenance:|proj_1/);
      expect(lines.join('\n')).toContain('Settings → Connections');
      expect(lines.join('\n').includes(secrets.SECRET_WRAP_KEY!)).toBe(false);
    } finally { await server.stop(); }
  } finally { f.cleanup(); }
});
