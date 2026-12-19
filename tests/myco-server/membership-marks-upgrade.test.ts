/** A populated Deployment takes the step that narrows what a membership change moves, on both stores, while the release before it still writes. */
import { expect, it } from 'bun:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { backupSnapshot } from '@myco-server-worker/core/backup.js';
import { changeMembership } from '@myco-server-worker/db/identity/project-memberships.js';
import { ensureAgent, listAgents, upsertAgent } from '@myco-server-worker/db/runs/state.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { NEXT_MEMBERSHIP_MARKS } from '@myco-server-worker/db/schema-vNEXT-membership-marks.js';
import { sqliteD1 } from './helpers/d1.js';
import { memoryBlobStore } from './helpers/fixtures.js';
import { restoreArtifact } from './helpers/restore-artifact.js';
import { schemaD1Root, schemaSqlite } from './helpers/schema-template.js';

const through = NEXT_MEMBERSHIP_MARKS - 1;
const now = 1_000;
const PROJECTS = ['p_a', 'p_b', 'p_c', 'p_d'];

async function exercise(db: RelationalStore, target: RelationalStore) {
  const run = (sql: string, ...values: (string | number | null)[]) => db.prepare(sql).bind(...values).run();
  const all = async (sql: string) => (await db.prepare(sql).all()).results;
  for (const [id, role] of [['maker', 'member'], ['other', 'admin']] as const) {
    await run('INSERT INTO members(id,label,created_at,role) VALUES (?1,?1,1,?2)', id, role);
    await run("INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES ('m_'||?1,?1,1)", id);
    await run("INSERT INTO telemetry_keys(id,key_hash,label,created_by,created_at,ttl_days,expires_at) VALUES ('k_'||?1,?1,?1,?1,1,90,9999999999999)", id);
  }
  for (const [i, id] of PROJECTS.entries()) {
    await run('INSERT INTO projects(project_id,name,created_at) VALUES (?1,?1,1)', id);
    await run("INSERT INTO telemetry_spans(trace_id,span_id,key_id,name,kind,start_ns,end_ns,start_ms,end_ms,conversation_id,operation,attributes,status,received_at) VALUES (?1,'s','k_maker','n',3,'0','0',0,1,?2,'invoke_agent','{}',0,1)", `t${i}`, `in ${id}`);
  }
  await run("INSERT INTO agents(id,name,provider,source,enabled,created_at) VALUES ('brought','brought',NULL,'built-in',1,1),('ran','ran',NULL,'built-in',1,1),('given','given','codex','built-in',1,1),('myco-agent','myco-agent',NULL,'built-in',1,1),('key','key',NULL,'grant',1,1)");
  await run("INSERT INTO agent_runs(project_id,id,agent_id,task,status) VALUES ('p_b','r','ran','extract-curate','completed')");
  await run("INSERT INTO spores(project_id,id,agent_id,observation_type,status,content,created_at) VALUES ('p_a','n','brought','gotcha','active','x',1)");
  const earlier = new TextDecoder().decode((await backupSnapshot(db, memoryBlobStore(), { now, producer: 'test' })).bytes);
  for (const step of SCHEMA_STEPS.slice(through)) for (const store of [db, target]) await store.batch(step.statements.map(sql => store.prepare(sql)));
  await restoreArtifact(target, { text: earlier, authorization: { kind: 'recovery' }, allowForeignLineage: true, now });

  const listed = async (store: RelationalStore, ...projectIds: string[]) => (await listAgents(store, { kind: 'named', projectIds })).map(agent => agent.id);
  const own = ['given', 'myco-agent', 'ran', 'user'];
  for (const store of [db, target]) {
    expect(await listed(store, 'p_a')).toEqual(['brought', ...own]);
    expect(await listed(store, 'p_b', 'p_c')).toEqual(own);
    expect((await listAgents(store, { kind: 'unrestricted' })).map(agent => agent.id)).toContain('brought');
  }

  // One Project's reports are queued by each change, whatever else the creator has reported, and only for their own key.
  const queued = () => all('SELECT key_id,project_id FROM telemetry_requeue ORDER BY key_id,project_id');
  const revisions = async () => (await all('SELECT settings_revision AS at FROM machine_claims ORDER BY member_id')).map(row => Number(row.at));
  expect(await queued()).toEqual([]);
  const change = { actorId: 'other', memberId: 'maker', now } as const;
  const moves = [{ via: 'add', projectId: 'p_b', revision: 0 }, { via: 'add', projectId: 'p_c', revision: 1 }, { via: 'remove', projectId: 'p_b', revision: 2, startRevision: 1 }, { via: 'add', projectId: 'p_b', revision: 3 }] as const;
  let [settings, others] = await revisions();
  for (const move of moves) {
    await run('DELETE FROM telemetry_requeue');
    await run('UPDATE telemetry_totals SET work_due=NULL');
    await changeMembership(db, { ...change, ...move });
    expect(await queued()).toEqual([{ key_id: 'k_maker', project_id: move.projectId }]);
    expect(await all('SELECT work_due FROM telemetry_totals')).toEqual([{ work_due: 0 }]);
    expect(await revisions()).toEqual([++settings!, others!]);
  }
  for (const [sql, by] of [["UPDATE members SET role='admin' WHERE id='maker'", 1], ["UPDATE members SET label='New',role='admin' WHERE id='maker'", 0], ["UPDATE members SET revoked_at=1 WHERE id='maker'", 1]] as const) {
    await run(sql);
    expect(await revisions()).toEqual([settings = settings! + by, others!]);
  }

  // Declaring an imported agent, or running as it, makes it the server's own; an access key's agent stays that key's.
  await upsertAgent(db, { id: 'brought', name: 'Declared', provider: null, model: null, enabled: true }, now);
  await run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES ('later','later','imported',1,1)");
  for (const id of ['later', 'key']) await ensureAgent(db, { id, name: id, provider: null, model: null, enabled: true }, now);
  expect(await listed(db, 'p_d')).toEqual(['brought', ...own.slice(0, 1), 'later', ...own.slice(1)]);
}

it('SQLite: a membership change moves one Project’s reports and that person’s machines, and an imported agent is listed where its notes are', async () => {
  const source = schemaSqlite({ through }), target = schemaSqlite({ through });
  try { await exercise(sqliteD1(source), sqliteD1(target)); } finally { source.close(); target.close(); }
}, 60_000);

it('D1: a membership change moves one Project’s reports and that person’s machines, and an imported agent is listed where its notes are', async () => {
  const ids = ['DB', 'TARGET'];
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default {fetch(){return new Response(null)}}', compatibilityDate: '2026-08-01', d1Databases: ids, resourcePersistencePath: await schemaD1Root(ids, through) }));
  try { await exercise(await mf.getD1Database('DB') as unknown as RelationalStore, await mf.getD1Database('TARGET') as unknown as RelationalStore); } finally { await mf.dispose(); }
}, 60_000);
