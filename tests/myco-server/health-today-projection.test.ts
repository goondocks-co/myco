import { describe, expect, it } from 'bun:test';
import { passedOverHealth } from '@myco-server-worker/db/embeddings/health.js';
import { passedOverTriggers } from '@myco-server-worker/db/embeddings/passed-over.js';
import { todayMarks } from '@myco-server-worker/db/meta/marks.js';
import { catchUpProjections } from '@myco-server-worker/db/projections/catchup.js';
import { V712_STATEMENTS } from '@myco-server-worker/db/schema-v712.js';
import { recordQueueHolder } from '@myco-server-worker/db/runs/queue.js';
import { sqliteEnv } from './helpers/fixtures.js';

const NOW = 1_800_000_000_000;
function fixture() {
  const f = sqliteEnv();
  f.sqlite.run("INSERT OR IGNORE INTO agents(id,name,source,enabled,created_at) VALUES('a','a','built-in',1,0)");
  const source = (id: string) => f.sqlite.run("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,summary) VALUES('proj_1',?,'machine_1','tok_1',1,1,'source')", [id]);
  const fail = (id: string, model = 'm', at = NOW, reason = 'refused') => f.sqlite.run(`INSERT INTO embedding_source_failures(project_id,type,record_id,model_key,revision,reason,recorded_at)
    SELECT project_id,type,record_id,?,revision,?,? FROM embedding_versions WHERE project_id='proj_1' AND type='session' AND record_id=?
    ON CONFLICT(project_id,type,record_id,model_key) DO UPDATE SET revision=excluded.revision,reason=excluded.reason,recorded_at=excluded.recorded_at`, [model, reason, at, id]);
  const run = (id: string, status: string, at = NOW, task = 'extract-curate') => f.sqlite.run(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,queued_at,started_at,completed_at,error)
    VALUES('proj_1',?,'a',?,?,?, ?,?,'stored failure')`, [id, task, status, at, status === 'queued' ? null : at, status === 'failed' || status === 'completed' ? at : null]);
  return { ...f, source, fail, run };
}

describe('maintained Health and Today contracts', () => {
  it('preserves source rows through installation and rebuilds late versions and proof eligibility', async () => {
    const f = fixture();
    try {
      f.source('s'); f.fail('s');
      const tables = ['sessions','embedding_versions','embedding_source_failures','plans','agent_runs','spore_curation_changes'];
      const snapshot = () => tables.map(table => f.sqlite.query(`SELECT * FROM ${table}`).all());
      const before = snapshot();
      const changeMarks = f.sqlite.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'change_mark_%'").all();
      for (const { name } of [...passedOverTriggers(), ...changeMarks]) f.sqlite.run(`DROP TRIGGER ${name}`);
      f.sqlite.run('DROP TABLE embedding_passed_over');
      f.sqlite.run('DROP TABLE change_marks');
      f.sqlite.run("DELETE FROM projection_catchup WHERE projection='passed_over'");
      for (const sql of V712_STATEMENTS) f.sqlite.run(sql);
      expect(snapshot()).toEqual(before);
      expect(await passedOverHealth(f.db, ['m'], NOW)).toEqual({ state: 'building' });
      await catchUpProjections(f.db, { budget: { calls: 200, wallMs: 10_000 } });
      expect(await passedOverHealth(f.db, ['m'], NOW)).toMatchObject({ state: 'ready', count: 1 });
      const version = f.sqlite.query("SELECT * FROM embedding_versions WHERE record_id='s'").get() as Record<string, string | number>;
      f.sqlite.run("DELETE FROM embedding_versions WHERE record_id='s'");
      expect(await passedOverHealth(f.db, ['m'], NOW)).toMatchObject({ count: 0 });
      f.sqlite.run(`INSERT INTO embedding_versions(${Object.keys(version).join(',')}) VALUES(${Object.keys(version).map(() => '?').join(',')})`, Object.values(version));
      expect(await passedOverHealth(f.db, ['m'], NOW)).toMatchObject({ count: 1 });
      f.sqlite.run("INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,title,content,blob_key,content_hash,status,created_at,updated_at,token_id,received_at) VALUES('proj_1','p','s','e','m','p',NULL,'proof-blob','h','active',1,1,'tok_1',1)");
      f.sqlite.run("INSERT INTO embedding_source_failures(project_id,type,record_id,model_key,revision,reason,recorded_at) SELECT project_id,type,record_id,'',revision,'unreadable',1 FROM embedding_versions WHERE type='plan' AND record_id='p'");
      f.sqlite.run("INSERT OR IGNORE INTO processed_resources(project_id,kind,resource_id,blob_key,source_token_id,event_id) VALUES('proj_1','plan','p','proof-blob','tok_1','e')");
      expect(await passedOverHealth(f.db, ['m'], NOW)).toMatchObject({ count: 2 });
      f.sqlite.run("DELETE FROM processed_resources WHERE kind='plan' AND resource_id='p'");
      expect(await passedOverHealth(f.db, ['m'], NOW)).toMatchObject({ count: 1 });
    } finally { f.sqlite.close(); }
  });

  it('preserves the queue holder and marks on replay while accepting a changed quote', async () => {
    const f = fixture();
    try {
      f.run('q', 'queued');
      await recordQueueHolder(f.db, { projectId: 'proj_1' }, 'q', 'worker');
      const before = f.sqlite.query("SELECT * FROM agent_runs WHERE id='q'").get();
      const marks = await todayMarks(f.db, { kind: 'unrestricted' });
      await recordQueueHolder(f.db, { projectId: 'proj_1' }, 'q', 'worker');
      expect(f.sqlite.query("SELECT * FROM agent_runs WHERE id='q'").get()).toEqual(before);
      expect(await todayMarks(f.db, { kind: 'unrestricted' })).toEqual(marks);
      f.sqlite.run("UPDATE agent_runs SET status=status,held_by=held_by,completed_at=completed_at WHERE id='q'");
      expect(await todayMarks(f.db, { kind: 'unrestricted' })).toEqual(marks);
      f.sqlite.run("INSERT INTO agent_runs(project_id,id,agent_id,task,status,origin) VALUES('proj_1','budget','a','extract-curate','queued','automatic')");
      await recordQueueHolder(f.db, { projectId: 'proj_1' }, 'budget', 'budget', { usd: 1, at: NOW });
      const budgetMarks = await todayMarks(f.db, { kind: 'unrestricted' });
      await recordQueueHolder(f.db, { projectId: 'proj_1' }, 'budget', 'budget', { usd: 2, at: NOW + 1 });
      expect(await todayMarks(f.db, { kind: 'unrestricted' })).toEqual(budgetMarks);
      expect(f.sqlite.query("SELECT json_extract(run_context,'$.budgetEstimateUsd') AS usd FROM agent_runs WHERE id='budget'").get()).toEqual({ usd: 2 });
    } finally { f.sqlite.close(); }
  });

});
