import { storedConnection } from '../../myco-server/helpers/github-app.js';
import { releaseProvenance } from '@myco-server-worker/core/release-provenance.js';
import { issueMemberToken } from '../../myco-server/helpers/member-token.js';
import { expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { createRecoveryBundle } from '@myco/server/recovery-bundle.js';
import { restoreLocalDeployment } from '@myco/server/local-recovery.js';
import { LOCAL_SECRET_NAMES, resolveLocalPaths } from '@myco/server/local.js';
import { sqliteEnv } from '../../myco-server/helpers/fixtures.js';
import { legacyBlob } from '../../myco-server/helpers/d1.js';
import { configureSqliteLibrary } from '../../../packages/myco-server/src/platform/bun/sqlite-library.js';
import { sqliteVectorStore } from '../../../packages/myco-server/src/platform/bun/vectors.js';
import { deploymentSecretStore } from '../../../packages/myco-server/src/core/secrets.js';
import { wrappingKeyFromText } from '../../../packages/myco-server/src/platform/wrapping-key.js';
import { reconcileEmbedding } from '../../../packages/myco-server/src/core/embedding/reconcile.js';
import { prepareEmbeddingDue } from '../../../packages/myco-server/src/db/embeddings/work.js';
import { catchUpProjections } from '../../../packages/myco-server/src/db/projections/catchup.js';
import { createBackup, setBackupPinned } from '../../../packages/myco-server/src/core/backup.js';
import { cloudflareVectorStore } from '../../../packages/myco-server/src/platform/cloudflare/vectors.js';
import { indexFixture } from '../../myco-server/helpers/vector-index.js';
import { createHash } from 'node:crypto';
import { blobObjectKey } from '../../../packages/myco-server/src/core/blob-objects.js';
import { registeredObjectKeySql } from '../../../packages/myco-server/src/db/storage/registered-object-key.js';
import { migrateOnly, startDeployment } from '../../../packages/myco-server/src/platform/bun/server-main.js';
import { getBlob } from '../../../packages/myco-server/src/read/blobs.js';
import { publishTurnStatisticsFixtures } from '../../myco-server/helpers/turn-statistics-fixtures.js';
import { SERVER_SCHEMA_VERSION } from '../../../packages/myco-server/src/constants.js';
import { asSchema41, asHistoricalSchema } from '../legacy-recovery-fixture.js';
import { seedRecoveryAuthority } from '../recovery-authority-fixture.js';
import { V102_STATEMENTS } from '@myco-server-worker/db/schema-v102.js';
import { seedRecoveryBudget } from '../budget-recovery-fixture.js';

/** Where the fixture source holds the object an artifact key names. */
export async function sourceKeyOf(source: ReturnType<typeof sqliteEnv>, logical: string): Promise<string> {
  if (logical.startsWith('backups/')) return logical;
  const [projectId, key] = logical.split('/');
  return (source.sqlite.query(`SELECT ${registeredObjectKeySql('?', '?')} AS k`).get(projectId!, key!) as { k: string }).k;
}

/**
 * The restored volume as its own startup and server read it: migrations apply nothing, a second start applies nothing,
 * no lifecycle row survives from the source, every blob is registered under one generation, and each blob reads back
 * through the started server by the object its row names, with nothing left under its logical key.
 */
export async function assertServedAfterStartup(f: Awaited<ReturnType<typeof fixture>>): Promise<void> {
  expect(migrateOnly(f.paths.databasePath)).toBe(0);
  expect(migrateOnly(f.paths.databasePath)).toBe(0);
  const db = new Database(f.paths.databasePath, { readonly: true });
  try {
    expect(db.query("SELECT value FROM schema_meta WHERE key = 'version'").get()).toEqual({ value: String(SERVER_SCHEMA_VERSION) });
    // The restored volume carries the schema fence the migration applier created.
    expect((db.query("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'blobs' ORDER BY name").all() as { name: string }[]).map((row) => row.name))
      .toEqual(expect.arrayContaining(['blobs_release_through_journal', 'blobs_require_generation']));
    for (const table of ['object_releases', 'recovery_holds', 'blob_reservations', 'backup_release_candidates']) expect({ table, rows: db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() }).toEqual({ table, rows: { n: 0 } });
    const generations = db.query('SELECT DISTINCT generation FROM blobs').all() as { generation: string | null }[];
    expect(generations).toHaveLength(1);
    expect(generations[0]!.generation).toMatch(/^[0-9a-f-]{36}$/);
  } finally { db.close(); }
  const server = await startDeployment({ databasePath: f.paths.databasePath, blobDir: f.paths.blobDir, port: 0, sourceFrom: 'socket', transport: 'loopback' });
  try {
    for (const { key, text } of f.blobs) {
      const row = (await getBlob(server.env.db, { projectId: 'proj_1' }, key))!;
      expect(row.objectKey).toMatch(new RegExp(`^proj_1/${key}~[0-9a-f-]{36}$`));
      const object = await server.env.blobs.get(row.objectKey);
      expect(object === null ? null : await new Response(object.body).text()).toBe(text);
      expect(fs.existsSync(path.join(f.paths.blobDir, 'proj_1', key))).toBe(false);
    }
  } finally { await server.stop(); }
}

configureSqliteLibrary();

export const LEGACY_TEXT = 'legacy blob body';
export const legacyKey = createHash('sha256').update(LEGACY_TEXT).digest('hex');

/** A source whose database held one blob registered before generations: seeded before step 42, as it was. */
export const legacySource = () => sqliteEnv({ beforeStep42: (db) => legacyBlob(db, { projectId: 'proj_1', key: legacyKey, size: Buffer.byteLength(LEGACY_TEXT) }) });

/** Two stored blobs as a source holds them: the one registered before generations, and one under its own generation. */
export async function storedBlobs(source: ReturnType<typeof sqliteEnv>) {
  const held = [];
  for (const [text, generation] of [[LEGACY_TEXT, null], ['generation blob body', crypto.randomUUID()]] as const) {
    const bytes = new TextEncoder().encode(text);
    const key = createHash('sha256').update(bytes).digest('hex');
    if (generation !== null) source.sqlite.run(`INSERT INTO blobs (project_id, key, size, media_type, token_id, received_at, generation) VALUES ('proj_1', ?, ?, 'text/plain', 't', 1, ?)`, [key, bytes.byteLength, generation]);
    await source.bucket.put(blobObjectKey('proj_1', key, generation), new Response(bytes).body);
    held.push({ key, text });
  }
  return held;
}


/** Spores embedded into the native store through the write path, and calibrated until a stored page holds members' vectors. */
export async function seedSealedCalibration(source: ReturnType<typeof sqliteEnv>, modelKey: string) {
  for (let i = 0; i < 60; i++) {
    source.sqlite.run("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES ('proj_1',?,'user','fixture','decision',1)", [`seed-${String(i).padStart(3, '0')}`]);
  }
  while ((await catchUpProjections(source.db, { budget: { calls: 200, wallMs: 10_000 } })).more);
  while ((await prepareEmbeddingDue(source.db, 'proj_1', modelKey)).more);
  let call = 0;
  const provider = { modelKey, embed: async () => { call += 1; return [Math.cos(call * 0.1), Math.sin(call * 0.1)]; } };
  const context = { db: source.db, blobs: source.bucket, provider, vectors: sqliteVectorStore(source.sqlite) };
  for (let i = 0; i < 400; i++) {
    const step = await reconcileEmbedding(context, 'proj_1', 1000);
    if (step.processed === 0 && step.phase === 'settled') return;
  }
  throw new Error('fixture calibration did not settle');
}

export async function fixture(target: 'local' | 'cloudflare' = 'cloudflare',
  { legacy = false, configuration = {} as Record<string, unknown>, turnStatistics = false, authority = false,
    learningSource = null as 'paused' | 'pre-pause' | null, budgetSource = null as 'current'|'pre-budget'|null, thinRun = false, sealedCalibration = false, credentialConsumers = false } = {}) {
  const source = legacySource();
  const blobs = await storedBlobs(source);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-native-recovery-'));
  const artifact = path.join(root, 'artifact');
  const secretsFile = path.join(root, 'independent.env');
  const paths = resolveLocalPaths(path.join(root, 'destination'));
  const secrets = { SECRET_WRAP_KEY: Buffer.alloc(32, 9).toString('base64'), SESSION_SECRET: 'fixture-session-secret-with-thirty-two-bytes',
    GITHUB_CLIENT_ID: 'fixture-client', GITHUB_CLIENT_SECRET: 'fixture-client-secret' };
  fs.writeFileSync(secretsFile, Object.entries(secrets).map(([name, value]) => `${name}=${value}`).join('\n'), { mode: 0o600 });
  const key = wrappingKeyFromText(async () => secrets.SECRET_WRAP_KEY, 'fixture');
  await deploymentSecretStore(source.db, key).put('fixture', 'recovered-secret', 'fixture', 1);
  if (credentialConsumers) {
    const store = deploymentSecretStore(source.db, key);
    for (const name of ['openai', 'anthropic', 'single-turn']) await store.put(name, 'synthetic-credential', 'fixture', 1);
    source.sqlite.run(...storedConnection('proj_1'));
    await releaseProvenance(source.db).save('proj_1', { revision: null, enabled: true,
      productionRefs: ['refs/tags/v*'], integrationRefs: ['origin/main'], packageMap: [], includeUnknown: true, maxLookups: 50 }, 'fixture', 1);
  }
  source.sqlite.run("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES ('proj_1','memory','user','A durable architecture decision','decision',1)");
  // A switch building to a paid model, and a source embedding passes over, as the source Deployment held them.
  source.sqlite.run(`INSERT INTO embedding_switches (slot, id, provider, model, endpoint, model_key, from_model_key, estimated_tokens, estimated_sources, progressed_at, state, reason, retry_at, failures, started_at, started_by, updated_at)
    VALUES ('deployment', 'recovered-switch', 'workers-ai', '@cf/baai/bge-base-en-v1.5', NULL, 'k2', 'k1', 10, 1, 1, 'building', NULL, NULL, 0, 1, 'mem_machine_1', 1)`);
  source.sqlite.run(`INSERT INTO embedding_source_failures (project_id, type, record_id, model_key, revision, reason, recorded_at)
    VALUES ('proj_1', 'plan', 'gone', '', 'r1', 'its stored text is missing', 1)`);
  const provider = { modelKey: 'fixture-model', embed: async () => [1, 0] };
  await reconcileEmbedding({ db: source.db, blobs: source.bucket, provider,
    vectors: target === 'local' ? sqliteVectorStore(source.sqlite) : cloudflareVectorStore(indexFixture()) }, 'proj_1', 1000);
  if (turnStatistics) await publishTurnStatisticsFixtures(source.db, source.bucket, 'proj_1', key);
  const carriedToken = authority ? await issueMemberToken(source.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now()) : null;
  if (authority) seedRecoveryAuthority(source.sqlite);
  if(learningSource!==null) {
    source.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('agent.tasks',?,123,'owner')",
      [JSON.stringify({'extract-curate':{schedule:{enabled:false,memberRunsPerDay:7,intervalSeconds:60}}})]);
    source.sqlite.run("DELETE FROM schema_meta WHERE key='learning_paused_at'");
    if(learningSource==='paused') await source.db.batch(V102_STATEMENTS.map(sql=>source.db.prepare(sql)));
  }
  if(budgetSource) seedRecoveryBudget(source.sqlite,true,Date.now());
  if (sealedCalibration) await seedSealedCalibration(source, provider.modelKey);
  if (thinRun) {
    source.sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('thin','Thin','built-in',1,1)");
    source.sqlite.run("INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at) VALUES('proj_1','thin-held','thin','extract-curate','running',1)");
  }
  const backup = await createBackup(source.db, source.bucket, { producer: 'fixture', now: 1000 });
  await setBackupPinned(source.db, backup.id, true);
  await createRecoveryBundle(artifact, {
    source: { target, locator: 'fixture-source' },
    snapshot: async (file) => {
      source.sqlite.query('VACUUM INTO ?').run(file);
      if (legacy) asSchema41(file);
      if(learningSource==='pre-pause') asHistoricalSchema(file,101);
      if(learningSource==='paused') asHistoricalSchema(file,103);
      if(budgetSource==='pre-budget') asHistoricalSchema(file,102);
      return { configuration, credentialsRequired: [...LOCAL_SECRET_NAMES] };
    },
    blob: async (object) => {
      // A current snapshot names the object its row registered. A schema-41 snapshot names the logical key, and this
      // fixture's store holds the current layout, so the fixture resolves it the way a schema-41 store held it.
      if (!legacy) expect(object.source).toBe(await sourceKeyOf(source, object.key));
      const held = await source.bucket.get(legacy ? await sourceKeyOf(source, object.key) : object.source);
      if (held === null) throw new Error('missing fixture object');
      return held.body;
    },
  });
  return { source, root, artifact, secretsFile, paths, secrets, key, provider, backup, blobs, carriedToken,
    restore: (report?: (line: string) => void, tenantMode: 'replacement' | 'fork' = 'replacement') => restoreLocalDeployment({ sourceRetired: true, tenantMode, source: artifact, secretsFile, paths, port: 18901, ...(report === undefined ? {} : { report }) }),
    cleanup: () => { source.sqlite.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}
