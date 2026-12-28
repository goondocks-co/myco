import { afterEach, describe, expect, it } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';
import { indexFixture } from './helpers/vector-index.js';
import { cloudflareVectorStore } from '@myco-server-worker/platform/cloudflare/vectors.js';
import { cloudflareEmbeddingProvider, EMBEDDING_MODEL } from '@myco-server-worker/platform/cloudflare/embedding.js';
import { prepareEmbeddingDue } from '@myco-server-worker/db/embeddings/work.js';
import { switchComplete } from '@myco-server-worker/db/embeddings/switch.js';
import { heldPartitions, writeSwitchedEmbedding } from '@myco-server-worker/core/settings.js';
import { calibrationPending } from '@myco-server-worker/core/embedding/hubness.js';
import { readSwitch } from '@myco-server-worker/core/embedding/switch-store.js';
import { withEmbeddingStore } from './helpers/embedding-work-store.js';
import type { RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';

const MODEL = JSON.stringify(['cloudflare', EMBEDDING_MODEL]);
const NOW = 10 ** 12;
const opened: ReturnType<typeof sqliteEnv>[] = [];
afterEach(() => { for (const f of opened.splice(0)) f.sqlite.close(); });

const environment = (base: ServerEnv, db: RelationalStore, launched: string[] = []): ServerEnv => ({
  ...base, db, origin: 'https://myco.example', vectors: cloudflareVectorStore(indexFixture()),
  embeddingProvider: async () => cloudflareEmbeddingProvider({ run: async () => ({ data: [[1, 0]] }) }, { model: EMBEDDING_MODEL, modelKey: MODEL }),
  harnessLaunch: async (spec) => { launched.push(spec.runId); },
});

function fixture() {
  const f = sqliteEnv(); opened.push(f);
  const launched: string[] = [];
  f.sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('agent','agent','built-in',1,1)");
  const project = (id: string) => f.sqlite.query('INSERT INTO projects(project_id,name,created_at) VALUES(?,?,1)').run(id, id);
  const spore = (projectId: string, id: string) => f.sqlite.query(`INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at)
    VALUES(?,?,'agent','architecture knowledge','decision',1)`).run(projectId, id);
  const plan = (projectId: string, id: string) => f.sqlite.query(`INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,content,content_hash,status,created_at,updated_at,token_id,received_at)
    VALUES(?,?,'session','event','machine','the plan','hash','active',1,1,'token',1)`).run(projectId, id);
  /** A captured session awaiting its title: ineligible for embedding until it has a summary. */
  const untitled = (projectId: string, id: string) => f.sqlite.query(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
    VALUES(?,?,'machine','token',1,1)`).run(projectId, id);
  const built = (projectId: string) => f.sqlite.query(`INSERT OR IGNORE INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at)
    SELECT project_id,?,record_id,type,record_id,revision,1,1 FROM embedding_versions WHERE project_id=?`).run(MODEL, projectId);
  const initialize = async (projectId: string) => { while ((await prepareEmbeddingDue(f.db, projectId, MODEL)).more); };
  return { ...f, launched, env: environment(f.serverEnv, f.db, launched), project, spore, plan, untitled, built, initialize };
}

describe('held vector partitions', () => {
  it('holds a model while any of its receipts awaits a confirmed deletion, and releases it once confirmed', async () => {
    const f = fixture();
    f.project('a'); f.spore('a', 'a-1'); f.built('a');
    f.sqlite.query(`INSERT INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at) VALUES('a','old-model','x','spore','a-1','r',-1,1)`).run();
    expect((await heldPartitions(f.db)).map(p => p.label).sort()).toHaveLength(2);
    f.sqlite.run("DELETE FROM embedding_receipts WHERE model_key='old-model'");
    expect(await heldPartitions(f.db)).toHaveLength(1);
  });
});

const SWITCHED = JSON.stringify(['cloudflare', '@cf/baai/bge-large-en-v1.5']);

/** One Project `p` with `plans` current plans built and initialized under the model search uses and, while `standing`, a switch's model with the switch. */
async function switching(db: RelationalStore, plans = 1, standing = true) {
  await db.prepare("INSERT OR IGNORE INTO agents(id,name,source,enabled,created_at) VALUES('agent','agent','built-in',1,1)").run();
  for (let i = 0; i < plans; i++) await db.prepare(`INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,content,content_hash,status,created_at,updated_at,token_id,received_at)
    VALUES('p',?,'session','event','machine','the plan','hash','active',1,1,'token',1)`).bind(`plan-${i}`).run();
  for (const model of standing ? [MODEL, SWITCHED] : [MODEL]) {
    await db.prepare(`INSERT OR IGNORE INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at)
      SELECT project_id,?,record_id||?,type,record_id,revision,1,1 FROM embedding_versions WHERE project_id='p'`).bind(model, model).run();
    while ((await prepareEmbeddingDue(db, 'p', model)).more);
  }
  if (standing) await db.prepare(`INSERT INTO embedding_switches(slot,id,provider,model,endpoint,model_key,from_model_key,estimated_tokens,estimated_sources,state,reason,progressed_at,started_at,started_by,updated_at)
    VALUES('deployment','sw','workers-ai','@cf/baai/bge-large-en-v1.5',NULL,?,?,0,0,'building',NULL,1,1,'owner',1)`).bind(SWITCHED, MODEL).run();
}

describe.each(['native', 'D1'])('%s embedding scheduling and switch authority', (target) => {

  it('refuses to complete a switch when calibration moves after its check, keeping the switch and search\'s model', async () => {
    await withEmbeddingStore(target, async (db) => {
      await switching(db);
      expect(await calibrationPending(db, 'p', SWITCHED, NOW)).toBe(false);
      const sw = (await readSwitch(db))!;
      expect(await switchComplete(db, sw, NOW)).toBe(true);
      // Two current spores land, built under both models, so every source is still accounted for; neither is calibrated.
      for (const id of ['late-1', 'late-2']) await db.prepare("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES('p',?,'agent','late knowledge','decision',1)").bind(id).run();
      for (const model of [MODEL, SWITCHED]) await db.prepare(`INSERT OR IGNORE INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at)
        SELECT project_id,?,record_id||?,type,record_id,revision,1,1 FROM embedding_versions WHERE project_id='p' AND type='spore'`).bind(model, model).run();
      expect(await switchComplete(db, sw, NOW)).toBe(true);
      expect(await writeSwitchedEmbedding(db, { 'embedding.provider': 'workers-ai', 'embedding.model': sw.model }, 'owner', NOW, sw)).toBe(false);
      expect(await readSwitch(db)).toMatchObject({ id: 'sw', state: 'building' });
      expect(await calibrationPending(db, 'p', SWITCHED, NOW)).toBe(true);
    });
  }, 60_000);
});
