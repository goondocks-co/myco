import { afterEach, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { settingsWriter, settingsRevisions, CURATION_DAILY_LIMIT_LEAF } from '@myco-server-worker/core/settings.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import type { PreparedStatement, RelationalStore } from '@myco-server-worker/core/adapters.js';
import { seededSqlite } from './helpers/d1.js';
import worker from '@myco-server-worker/index.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { asOwner, asOwnerPut, OWNER_ENV } from './helpers/owner.js';

const handles: Database[] = [];
afterEach(() => { for (const handle of handles.splice(0)) handle.close(); });
function rig() {
  const sqlite = seededSqlite();
  handles.push(sqlite);
  return { sqlite, db: sqliteRelationalStore(sqlite) };
}
const isWrite = (statements: PreparedStatement[]) => statements.some(statement =>
  Reflect.get(statement, 'sql')?.includes('$[settings_revision_conflict]'));

it('keeps concurrent sibling task switches through the real writer and native store', async () => {
  const r = rig();
  let arrivals = 0;
  let release!: () => void;
  const bothRead = new Promise<void>(resolve => { release = resolve; });
  const db: RelationalStore = { ...r.db, batch: async statements => {
    if (isWrite(statements) && arrivals < 2) {
      if (++arrivals === 2) release();
      await bothRead;
    }
    return r.db.batch(statements);
  } };
  const writer = settingsWriter(db);
  const results = await Promise.all([
    writer.setTaskSwitch('title-summary', true, 'one', 1),
    writer.setTaskSwitch('canopy-map', true, 'two', 1),
  ]);
  expect(arrivals).toBe(2);
  expect(results).toEqual([{ applied: true }, { applied: true }]);
  expect((await writer.leaves())['agent.tasks']?.value).toEqual({
    'title-summary': { schedule: { enabled: true } }, 'canopy-map': { schedule: { enabled: true } },
  });
});

it('asserts Project activity inside the settings commit and writes no override after archival', async () => {
  const r = rig();
  let archived = false;
  const db: RelationalStore = { ...r.db, batch: async statements => {
    if (isWrite(statements)) {
      archived = true;
      r.sqlite.run("UPDATE projects SET archived_at=1 WHERE project_id='proj_1'");
    }
    return r.db.batch(statements);
  } };
  expect(await settingsWriter(db).setProjectLeaf('proj_1', CURATION_DAILY_LIMIT_LEAF, 3, 'owner', 1)).toEqual({
    applied: false, refusal: { reason: 'invalid_value', leaf: CURATION_DAILY_LIMIT_LEAF, detail: 'Project is not active' },
  });
  expect(archived).toBe(true);
  expect(r.sqlite.query('SELECT * FROM project_settings').all()).toEqual([]);
  expect(await settingsRevisions(r.db, 'proj_1')).toEqual({});
});

it('rolls back a multi-leaf retention write when its observed sibling revision changes', async () => {
  const r = rig();
  let raced = false;
  const db: RelationalStore = { ...r.db, batch: async statements => {
    if (isWrite(statements) && !raced) {
      raced = true;
      await settingsWriter(r.db).setLeaf('retention.transcripts', 0, 'winner', 1);
    }
    return r.db.batch(statements);
  } };
  expect(await settingsWriter(db).setLeaf('retention.raw_days', 30, 'loser', 1)).toMatchObject({ applied: false, refusal: { reason: 'conflict' } });
  expect(r.sqlite.query('SELECT leaf,value,updated_by FROM deployment_settings').all()).toEqual([
    { leaf: 'retention.transcripts', value: '0', updated_by: 'winner' },
  ]);
});

it('answers a stale API edit with 409, its current revision, and the current read', async () => {
  const e = sqliteEnv();
  const env = { ...e.env, ...OWNER_ENV };
  const path = '/api/settings/instructions.template';
  const stale = await asOwnerPut(e.db, path, { value: 'loser' });
  stale.headers.set('if-match', '0');
  expect((await worker.fetch(await asOwnerPut(e.db, path, { value: 'winner' }), env)).status).toBe(200);
  const refused = await worker.fetch(stale, env);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ applied: false, reason: 'conflict', leaf: 'instructions.template', actual: 1, expected: 0, next: expect.stringContaining('If-Match: 1') });
  const current = await worker.fetch(await asOwner(e.db, '/api/settings'), env);
  const answer = await current.json() as { leaves: { leaf: string; value: unknown; revision: string }[] };
  expect(answer.leaves.find(row => row.leaf === 'instructions.template')).toMatchObject({ value: 'winner', revision: '1' });
  e.sqlite.close();
});

it('refuses an edit that does not say which revision it read, and writes nothing', async () => {
  const e = sqliteEnv();
  const env = { ...e.env, ...OWNER_ENV };
  for (const [path, body] of [['/api/settings/instructions.template', { value: 'blind' }], ['/api/projects/proj_1/capabilities/canopy', { enabled: false }], ['/api/embedding', { provider: 'workers-ai' }]] as const) {
    const blind = await asOwnerPut(e.db, path, body);
    blind.headers.delete('if-match');
    const refused = await worker.fetch(blind, env);
    expect([path, refused.status, (await refused.json() as { reason: string }).reason]).toEqual([path, 428, 'revision_required']);
  }
  expect(e.sqlite.query('SELECT leaf FROM deployment_settings').all()).toEqual([]);
  e.sqlite.close();
});

it('refuses setup consent when another machine binds between the consent check and its commit', async () => {
  const r = rig();
  r.sqlite.run(`INSERT INTO server_operator (id,machine_id,member_id,bound_at,generation,fingerprint,serving_version,serving_release)
    VALUES (1,'machine_a','mem_a',0,'first','proof_a','v1','2.0.0')`);
  const consenting = { machineId: 'machine_a', memberId: 'mem_a', fingerprint: 'proof_a' };
  const db: RelationalStore = { ...r.db, batch: async statements => {
    if (statements.some(statement => Reflect.get(statement, 'sql')?.includes('$[settings_operator_changed]')))
      r.sqlite.run("UPDATE server_operator SET machine_id='machine_b',member_id='mem_b',fingerprint='proof_b',generation='second' WHERE id=1");
    return r.db.batch(statements);
  } };
  expect(await settingsWriter(db).setServerUpdatesAsOperator(consenting, true, 'mem_a', 1, 0)).toEqual({ applied: false, refusal: { reason: 'unauthorized', leaf: 'server.update.automatic' } });
  expect((await settingsWriter(r.db).leaves())['server.update.automatic']).toBeUndefined();
  expect(await settingsWriter(r.db).setServerUpdatesAsOperator({ machineId: 'machine_b', memberId: 'mem_b', fingerprint: 'proof_b' }, true, 'mem_b', 2, 0)).toEqual({ applied: true });
  expect(await settingsWriter(r.db).setServerUpdatesAsOperator({ machineId: 'machine_b', memberId: 'mem_b', fingerprint: 'proof_b' }, false, 'mem_b', 3, 1)).toEqual({ applied: true });
  expect((await settingsWriter(r.db).leaves())['server.update.automatic']?.value).toBe(false);
});
