import { expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { readLocalRecord, readLocalSecrets } from '@myco/server/local.js';
import { uuid } from '../myco-server/helpers/fixtures.js';
import { sqliteRelationalStore } from '../../packages/myco-server/src/platform/bun/sqlite.js';
import { sqliteVectorStore } from '../../packages/myco-server/src/platform/bun/vectors.js';
import { diskBlobStore } from '../../packages/myco-server/src/platform/bun/blobs.js';
import { deploymentSecretStore } from '../../packages/myco-server/src/core/secrets.js';
import { reconcileEmbedding, type EmbeddingContext } from '../../packages/myco-server/src/core/embedding/reconcile.js';
import { reconcileHubness } from '../../packages/myco-server/src/core/embedding/hubness.js';
import { calibrationHasWork } from '../../packages/myco-server/src/db/embeddings/calibration.js';
import { hasEmbeddingWork } from '../../packages/myco-server/src/core/embedding/work.js';
import { catchUpProjections } from '../../packages/myco-server/src/db/projections/catchup.js';
import { searchDeployment } from '../../packages/myco-server/src/core/search.js';
import type { ServerEnv } from '../../packages/myco-server/src/core/adapters.js';
import { migrateOnly } from '../../packages/myco-server/src/platform/bun/server-main.js';
import { storeEnv, turnStatisticsView, viewDifferences } from '../myco-server/helpers/turn-statistics-fixtures.js';
import { SERVER_SCHEMA_VERSION } from '../../packages/myco-server/src/constants.js';
import { RECOVERED_SWITCH } from '../../packages/myco-server/src/core/embedding/switch-store.js';
import { assertRecoveryBudget } from './budget-recovery-fixture.js';
import { assertServedAfterStartup, fixture } from './helpers/local-recovery.js';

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
