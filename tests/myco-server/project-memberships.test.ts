import { FOREIGN_LINEAGE_REVOKER, HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'bun:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { backupSnapshot, BackupApplyError } from '@myco-server-worker/core/backup.js';
import { acceptUploadedRestore, advanceRestore, restoreFailure, restoreJobProgress } from '@myco-server-worker/core/restore-job.js';
import { PROJECT_HEADER } from '@myco-server-worker/constants.js';
import worker from '@myco-server-worker/index.js';
import { restoreDocuments } from '@myco-server-worker/ingest/document-restore.js';
import { commit, refusalCode, refusalDetail } from '@myco-server-worker/db/index.js';
import { memberIdentityInsert } from '@myco-server-worker/db/identity/enrollment.js';
import { changeMemberRole } from '@myco-server-worker/db/identity/ownership.js';
import { finishPlacement, membershipChange, PLACED_SCHEMA, placeUnderOwnClaim, upgradeProjectMemberships } from '@myco-server-worker/db/identity/project-memberships.js';
import { claimGuard } from '@myco-server-worker/db/identity/placement-guard.js';
import { placementSummary, unresolvedPage } from '@myco-server-worker/db/identity/placement-review.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { prepareRecoveredDeployment } from '@myco-server-worker/platform/bun/recovered-deployment.js';
import { withPrivateRecoveryCopy } from '@myco-server-worker/platform/bun/private-recovery-copy.js';
import { NEXT_PROJECT_MEMBERSHIP } from '@myco-server-worker/db/schema-vNEXT-project-membership.js';
import { sqliteD1 } from './helpers/d1.js';
import { envelope, memberPost, memoryBlobStore, sqliteEnv } from './helpers/fixtures.js';
import { heldBefore, issueMemberToken } from './helpers/member-token.js';
import { changingAtStatement, dying } from './helpers/store-faults.js';
import { restoreThroughJob } from './helpers/restore-through-job.js';
import { restoreArtifact } from './helpers/restore-artifact.js';
import { schemaD1Root, schemaSqlite } from './helpers/schema-template.js';

const through = NEXT_PROJECT_MEMBERSHIP - 1;
const migrate = async (store: RelationalStore) => {
  for (const step of SCHEMA_STEPS.slice(through)) await store.batch(step.statements.map(sql => store.prepare(sql)));
};
const claim = { owner: 'test-updater', operation: 'update', claimed_at: 1200 };
const held = claimGuard(claim);
const take = (db: RelationalStore, value = claim) => db.prepare("INSERT OR REPLACE INTO schema_meta(key,value) VALUES ('maintenance_claim',?)").bind(JSON.stringify(value)).run();
const actorId = 'mem_creator';
const memberId = 'mem_person';
const projectId = 'proj_first';
const now = 1000;
const snapshot = async (db: RelationalStore) => new TextDecoder().decode((await backupSnapshot(db, memoryBlobStore(), { now, producer: 'test' })).bytes);
const read = async (store: RelationalStore) => ({
  members: (await store.prepare('SELECT id,membership_revision FROM members WHERE membership_revision>0 ORDER BY id').all()).results,
  history: (await store.prepare('SELECT * FROM project_membership_history ORDER BY member_id,revision').all()).results,
  current: (await store.prepare('SELECT * FROM project_memberships ORDER BY member_id,project_id').all()).results,
});

async function exercise(db: RelationalStore, target: RelationalStore) {
  await commit(db, memberIdentityInsert.bind(actorId, 'Creator', now, 'admin'), memberIdentityInsert.bind(memberId, 'Person', now, 'member'));
  await db.prepare("INSERT INTO enrollment_authorities(id,key_hash,created_at,expires_at,member_id) VALUES ('enroll','hash',?,?,?)").bind(now, now + 100, memberId).run();
  const tokenId = 'mt_before';
  await heldBefore(db, tokenId, memberId);
  for (const store of [db, target]) await migrate(store);
  expect(await db.prepare('SELECT label,role,membership_revision FROM members WHERE id=?').bind(memberId).first())
    .toEqual({ label: 'Person', role: 'member', membership_revision: 0 });
  expect(await db.prepare('SELECT purpose,revoked_at FROM enrollment_authorities WHERE id=?').bind('enroll').first()).toEqual({ purpose: null, revoked_at: null });
  expect(await db.prepare('SELECT purpose,revoked_at FROM member_credentials WHERE id=?').bind(tokenId).first()).toEqual({ purpose: null, revoked_at: null });

  expect(await db.prepare('SELECT generation,phase,completed_at FROM project_membership_upgrade').first())
    .toEqual({ generation: 0, phase: 'pending', completed_at: null });
  const change = async (input: Parameters<typeof membershipChange>[0]) => (await commit(db, ...membershipChange(input))).at(-1)!.results;
  const create = { via: 'create', actorId, memberId: actorId, projectId, revision: 0, now, name: 'First' } as const;
  await change(create);
  const add = { via: 'add', actorId, memberId, projectId, revision: 0, now } as const;
  await change(add);
  const earlier = (await snapshot(db)).replace(/"revoked_at":null(?=.*"purpose":null)/g, '"revoked_at":1');
  const remove = { ...add, via: 'remove', revision: 1, startRevision: 1 } as const;
  expect(await change({ ...remove, revision: 0 }).catch(error => refusalDetail(error, refusalCode('stale_revision')))).toBe('1');
  await change(remove);
  await change({ ...create, projectId: 'proj_other', name: 'Other', revision: 1 });
  await db.prepare("INSERT INTO project_remotes(remote,project_id,first_seen_at,bound_by) VALUES ('one',?,1,?),('two','proj_other',1,?)")
    .bind(projectId, memberId, memberId).run();
  await take(db);
  expect(await upgradeProjectMemberships(db, held)).toMatchObject({ people: 1, projects: 1, ended_credentials: 1, ended_codes: 1 });
  await db.prepare("DELETE FROM schema_meta WHERE key='maintenance_claim'").run();
  await expect(db.prepare("UPDATE member_credentials SET purpose='run' WHERE id=?").bind(tokenId).run()).rejects.toThrow();
  await expect(db.prepare("DELETE FROM project_memberships WHERE member_id=?").bind(memberId).run()).rejects.toThrow();
  await expect(db.prepare("UPDATE project_membership_history SET at=0 WHERE member_id=?").bind(memberId).run()).rejects.toThrow();
  await expect(db.prepare("DELETE FROM project_membership_history WHERE member_id=?").bind(memberId).run()).rejects.toThrow();
  await expect(db.prepare("UPDATE project_memberships SET added_at=0 WHERE member_id=?").bind(memberId).run()).rejects.toThrow();
  const pair = db.prepare("INSERT INTO project_memberships(member_id,project_id,added_by,added_at,via,start_revision) VALUES (?,?,?,?,'add',?)");
  await expect(pair.bind(memberId, projectId, actorId, now, 1).run()).rejects.toThrow();
  await expect(pair.bind(memberId, projectId, actorId, now, 3).run()).rejects.toThrow();
  await expect(pair.bind(memberId, projectId, actorId, now, 2).run()).rejects.toThrow();
  const expected = await read(db);
  expect(expected.history).toHaveLength(5);
  expect(expected.current).toHaveLength(3);
  const restore = (text: string) => restoreArtifact(target, { text, authorization: { kind: 'recovery' }, allowForeignLineage: true, now });
  const text = await snapshot(db);
  await restoreArtifact(db, { text, authorization: { kind: 'recovery' }, now });
  expect(await read(db)).toEqual(expected);
  await expect(restore(text.replace('"start_revision":1', '"start_revision":42'))).rejects.toBeInstanceOf(BackupApplyError);
  expect(await read(target)).toEqual({ members: [], history: [], current: [] });
  expect((await restore(text)).tables).toMatchObject({ project_membership_history: { inserted: 5 }, project_memberships: { inserted: 3 } });
  expect(await read(target)).toEqual(expected);
  await restore(earlier);
  await change({ ...remove, projectId: 'proj_other', revision: 3, startRevision: 3 });
  expect(await restore(await snapshot(db)).catch(restoreFailure)).toEqual({ code: 'membership_restore_ahead',
    message: 'The backup contains membership changes beyond this server’s history. Restore into a new server, or restore a backup taken on this server after the rewind.' });
  expect(await read(target)).toEqual(expected);

  const end = `INSERT INTO project_membership_history(member_id,revision,project_id,kind,via,actor_id,at,start_revision)
    VALUES (?1,6,?2,'end','remove',?3,?4,?5)`;
  await expect(db.prepare(end).bind(memberId, projectId, actorId, now, 3).run()).rejects.toThrow();
  await expect(db.prepare(end).bind(memberId, projectId, actorId, now, 2).run()).rejects.toThrow();
  await db.prepare(`${end}, (?1,5,?2,'start','add',?3,?4,5)`).bind(memberId, projectId, actorId, now, 5).run();
}

async function placement(db: RelationalStore, target: RelationalStore, copy?: () => () => RelationalStore) {
  const machine = 'mem_machine_a', run = HARNESS_MEMBER_ID;
  const sql = (text: string, ...values: (string | number)[]) => db.prepare(text).bind(...values).run();
  await commit(db, ...[actorId, memberId, machine, run, 'idle', 'revoked'].map(id =>
    memberIdentityInsert.bind(id, id, now, id === actorId ? 'admin' : 'member')));
  await sql("UPDATE members SET github_id='42' WHERE id=?", actorId);
  await sql("UPDATE members SET revoked_at=1 WHERE id='revoked'");
  await sql(`INSERT INTO projects(project_id,name,created_at) VALUES
    ('one','One',1),('two','Two',1),('three','Three',1),('four','Four',1),('five','Five',1),('none','None',1)`);
  await sql("UPDATE projects SET archived_at=1,archived_by=? WHERE project_id='five'", actorId);
  await sql(`INSERT INTO project_remotes(remote,project_id,first_seen_at,bound_by) VALUES
    ('a','five',1,?),('b','none',1,'revoked'),('c','none',1,NULL)`, memberId);
  const person = { tokenId: 'mt_person' };
  await heldBefore(db, person.tokenId, machine);
  await sql("INSERT INTO raw_credentials VALUES (?,NULL,'ambiguous')", person.tokenId);
  const sessions = 'INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)';
  await sql(`${sessions} VALUES ('one','prior',NULL,?1,1,1),('three','last',NULL,?1,1,1)`, person.tokenId);
  const text = await snapshot(db);
  await migrate(target);
  const prior = { actorId: machine, memberId: machine, projectId: 'one', now: 1 };
  await commit(target, memberIdentityInsert.bind(machine, machine, now, 'member'),
    ...membershipChange({ ...prior, via: 'create', revision: 0, name: 'One' }),
    ...membershipChange({ ...prior, via: 'leave', revision: 1, startRevision: 1 }));
  await target.prepare("INSERT INTO projects(project_id,name,created_at) VALUES ('none','None',1)").run();
  await target.prepare("INSERT INTO project_remotes(remote,project_id,first_seen_at,bound_by) VALUES ('local','none',1,?)").bind(machine).run();
  await restoreThroughJob(target, { text, allowForeignLineage: true, now });
  expect(await target.prepare('SELECT people,projects,phase FROM project_membership_upgrade').first()).toEqual({ people: 2, projects: 2, phase: 'complete' });
  const placed = await read(target);
  expect(placed.history).toContainEqual(expect.objectContaining({ member_id: machine, project_id: 'one', kind: 'end' }));
  expect(placed.current).toMatchObject([{ member_id: machine, project_id: 'three' }, { member_id: memberId, project_id: 'five' }]);
  expect(await target.prepare('SELECT revoked_at,revoked_by FROM members WHERE id=?').bind(memberId).first())
    .toEqual({ revoked_at: now, revoked_by: FOREIGN_LINEAGE_REVOKER });

  const tokenId = 'mt_root', modern = { tokenId: 'mt_modern' };
  for (const [id, member, on, before] of [[tokenId, memberId, 'm', null], ['mt_next', memberId, 'm', tokenId], ['mt_last', memberId, 'm', 'mt_next'], ['mt_run', run, null, null], [modern.tokenId, memberId, null, null]] as const) await heldBefore(db, id, member, on, before);
  await sql(`WITH RECURSIVE line(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM line WHERE n<138)
    INSERT INTO member_credentials(id,member_id,machine_id,token_hash,issued_at,expires_at,lineage_root,lineage_started_at)
    SELECT 'mt_line_'||n,?,'m','line'||n,1000,9999999999999,?,1000 FROM line`, memberId, tokenId);
  await sql("INSERT INTO raw_credentials VALUES ('ambiguous',?,'ambiguous'),('pruned',?,'recorded')", machine, actorId);
  await sql(`WITH RECURSIVE page(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM page WHERE n<124)
    ${sessions} SELECT 'one','s'||n,'m',?,1,1 FROM page`, tokenId);
  await sql(`${sessions}
    VALUES ('one','s','m',?,1,1),('none','deleted','m',?,1,1),('none','unknown','x','ambiguous',1,1)`, tokenId, tokenId);
  await sql("INSERT INTO session_tombstones(project_id,session_id,created_at,created_by) VALUES ('none','deleted',2,?)", actorId);
  await sql("INSERT INTO agents(id,name,source,enabled,created_at) VALUES ('agent','Agent','built-in',1,1)");
  await sql(`INSERT INTO spores(project_id,id,agent_id,author,observation_type,content,created_at,session_id)
    VALUES ('two','n','user',?,'gotcha','sample',1,NULL),('none','d','user',?,'gotcha','sample',1,'deleted'),
      ('none','auto','agent',?,'gotcha','sample',1,NULL),('one','grant','user','idle','gotcha','sample',1,NULL)`, machine, machine, actorId);
  await sql(`INSERT INTO plans(project_id,plan_key,session_id,event_id,machine_id,content_hash,status,created_at,updated_at,token_id,received_at)
    VALUES ('three','plan','s3','e','a','hash','active',1,1,'pruned',1),
      ('two','edited','s2','e2','first','hash','active',1,1,?,1)`, tokenId);
  await sql("INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES ('other',?1,1),('first',?2,1),('m',?2,1)", machine, memberId);
  await sql(`INSERT INTO machine_settings(machine_id,leaf,value,updated_at,updated_by)
    VALUES ('other','capture.auto_join_roots','[]',1,?1),('other','capture.connect_roots','{"aaaaaaaaaaaaaaaa":"four","bbbbbbbbbbbbbbbb":"","cccccccccccccccc":"five"}',1,?1)`, actorId);
  await sql(`INSERT INTO enrollment_authorities(id,key_hash,created_at,expires_at,project_id,used_at) VALUES
    ('project','hash1',1,9999,'one',NULL),('unused','hash2',1,9999,NULL,NULL),('spent','hash3',1,9999,NULL,2),('new','hash4',1,9999,NULL,NULL)`);
  await sql("INSERT INTO runners(id,name,created_at) VALUES ('rn_test','Runner',1)");
  await sql("INSERT INTO runner_credentials(id,runner_id,token_hash,epoch,issued_at,expires_at,lineage_root) VALUES ('rc_test','rn_test','r',1,1,9999,'rc_test')");
  await sql("INSERT INTO telemetry_keys(id,key_hash,label,created_by,created_at) VALUES ('t','t','Test',?,1)", actorId);
  await sql("INSERT INTO external_grants(id,project_id,key_hash,created_by,created_at) VALUES ('idle','one','g',?,1)", actorId);
  await migrate(db);
  await sql("UPDATE member_credentials SET purpose='person' WHERE id=?", modern.tokenId);
  await sql("UPDATE enrollment_authorities SET purpose='invite' WHERE id='new'");
  await take(db);
  await sql('UPDATE deployment_ownership SET member_id=? WHERE id=1', actorId);
  await sql("UPDATE members SET role='admin' WHERE id='idle'");
  const unplaced = copy?.();
  const partial = await upgradeProjectMemberships(db, held, { pages: 4 });
  expect(partial).toMatchObject({ phase: 'running', source: 'machine_settings', people: 3, projects: 3, unresolved: 1 });
  const demote = () => changeMemberRole(db, actorId, 'idle', 'member', '0', now);
  await expect(demote()).rejects.toMatchObject({ code: 'placement_unfinished' });
  expect(await db.prepare("SELECT role,role_revision FROM members WHERE id='idle'").first()).toEqual({ role: 'admin', role_revision: 0 });
  const other = { ...claim, owner: 'other' };
  await take(db, other);
  await expect(upgradeProjectMemberships(db, held)).rejects.toMatchObject({ code: 'membership_claim_lost' });
  expect(await upgradeProjectMemberships(db, claimGuard(other), { pages: 1 })).toMatchObject({ phase: 'running', generation: partial.generation });
  await take(db);
  const done = await upgradeProjectMemberships(db, held);
  expect(done).toMatchObject({ phase: 'complete', generation: partial.generation, people: 3, projects: 5,
    ended_credentials: 142, ended_codes: 2, unresolved: 2 });
  expect(await upgradeProjectMemberships(db, held)).toEqual(done);
  await demote();
  if (unplaced) await interrupted(unplaced);
  expect((await db.prepare('SELECT source,source_key FROM project_membership_upgrade_review ORDER BY source').all()).results)
    .toEqual([{ source: 'project_remotes', source_key: '["c"]' }, { source: 'sessions', source_key: '["none","unknown"]' }]);
  expect((await db.prepare('SELECT project_id,member_id FROM project_memberships ORDER BY project_id,member_id').all()).results)
    .toEqual([['five',machine],['five',memberId],['four',machine],['one',machine],['one',memberId],
      ['three',actorId],['three',machine],['two',machine],['two',memberId]].map(([project_id,member_id]) => ({ project_id, member_id })));
  expect((await db.prepare('SELECT member_id FROM member_credentials WHERE revoked_at IS NULL ORDER BY member_id').all()).results)
    .toEqual([{ member_id: run }, { member_id: memberId }]);
  expect((await db.prepare('SELECT id FROM enrollment_authorities WHERE revoked_at IS NULL ORDER BY id').all()).results)
    .toEqual([{ id: 'new' }, { id: 'spent' }]);
  expect(await db.prepare(`SELECT (SELECT revoked_at FROM runner_credentials) AS runner,(SELECT revoked_at FROM telemetry_keys) AS telemetry,
    (SELECT revoked_at FROM external_grants) AS grantRevoked,(SELECT role FROM members WHERE id='idle') AS idle,github_id,role FROM members WHERE id=?`)
    .bind(actorId).first()).toEqual({ runner: null, telemetry: null, grantRevoked: null, idle: 'member', github_id: '42', role: 'admin' });
}

const outcome = async (db: RelationalStore) => ({ ...await read(db), rest: await Promise.all([
  'SELECT * FROM project_membership_upgrade_review ORDER BY source,source_key', 'SELECT * FROM project_membership_upgrade_marks ORDER BY subject',
  'SELECT id,revoked_at,revoked_by FROM member_credentials ORDER BY id', 'SELECT id,revoked_at,revoked_by FROM enrollment_authorities ORDER BY id',
].map(async sql => (await db.prepare(sql).all()).results)),
record: { ...await db.prepare('SELECT * FROM project_membership_upgrade').first(), completed_at: null } });

/** A placement stopped before and after each call it makes, one whose every request is sent twice, and one whose evidence never settles. */
async function interrupted(unplaced: () => RelationalStore) {
  const whole = unplaced(), counted = dying(whole, Infinity, 'before');
  await finishPlacement(counted.store, held);
  const expected = await outcome(whole);
  expect(expected.record).toMatchObject({ phase: 'complete', ended_credentials: 142 });
  for (let at = 1; at <= counted.calls(); at++) for (const when of ['before', 'after'] as const) {
    const db = unplaced();
    await finishPlacement(dying(db, at, when).store, held).catch(() => undefined);
    await finishPlacement(db, held);
    expect(await outcome(db), `stopped ${when} call ${at}`).toEqual(expected);
  }
  const resent = unplaced();
  await finishPlacement({ prepare: sql => resent.prepare(sql), batch: async sent => { await resent.batch(sent); return resent.batch(sent); } }, held);
  expect(await outcome(resent)).toEqual(expected);
  const unsettled = unplaced();
  await expect(finishPlacement({ prepare: sql => unsettled.prepare(sql), batch: async sent => {
    await unsettled.prepare("UPDATE sessions SET machine_id=machine_id||'x' WHERE session_id='s'").run();
    return unsettled.batch(sent);
  } }, held)).rejects.toMatchObject({ code: 'membership_page_changed', at: expect.stringContaining('sessions') });
}

it('places only recorded evidence, resumes under its claim and preserves foreign holds on SQLite', async () => {
  const source = schemaSqlite({ through }), target = schemaSqlite({ through }), copies: Database[] = [];
  try {
    await placement(sqliteD1(source), sqliteD1(target), () => {
      const image = source.serialize();
      return () => { copies.at(-1)?.close(); copies.push(Database.deserialize(image)); return sqliteD1(copies.at(-1)!); };
    });
  }
  finally { source.close(); target.close(); copies.at(-1)?.close(); }
}, 60_000);

it('native SQLite upgrades existing identities and restores membership history without reviving an exit', async () => {
  const source = schemaSqlite({ through }), target = schemaSqlite({ through });
  try { await exercise(sqliteD1(source), sqliteD1(target)); }
  finally { source.close(); target.close(); }
}, 60_000);

it('D1 upgrades existing identities and restores membership history without reviving an exit', async () => {
  const ids = ['DB', 'TARGET', 'UPGRADE', 'FOREIGN'];
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default {fetch(){return new Response(null)}}',
    compatibilityDate: '2026-08-01', d1Databases: ids, resourcePersistencePath: await schemaD1Root(ids, through) }));
  const store = async (name: string) => await mf.getD1Database(name) as unknown as RelationalStore;
  try {
    await exercise(await store('DB'), await store('TARGET'));
    await placement(await store('UPGRADE'), await store('FOREIGN'));
  }
  finally { await mf.dispose(); }
}, 60_000);

it('resumes after publishing a member page and rejects divergent history before importing any parent', async () => {
  const source = schemaSqlite(), target = schemaSqlite(), fork = schemaSqlite();
  try {
    const db = sqliteD1(source), destination = sqliteD1(target), divergent = sqliteD1(fork);
    const people = Array.from({ length: 21 }, (_, n) => ({ memberId: `mem_${n}`, projectId, revision: 0 }));
    const seed = async (store: RelationalStore, pairs: typeof people, at: number) => {
      await commit(store, ...pairs.map(({ memberId }) => memberIdentityInsert.bind(memberId, memberId, now, 'admin')));
      await store.prepare('INSERT INTO projects(project_id,name,created_at) VALUES (?,?,?)').bind(projectId, 'First', now).run();
      for (const pair of pairs) await commit(store, ...membershipChange({ ...pair, via: 'add', actorId: pair.memberId, now: at }));
    };
    await seed(db, people, now);
    await seed(divergent, people.slice(-1), now + 1);
    const options = { text: await snapshot(db), allowForeignLineage: true, now };
    await expect(restoreArtifact(divergent, { ...options, authorization: { kind: 'recovery' } })).rejects.toThrow('divergent membership history');
    expect(await divergent.prepare('SELECT id FROM members WHERE id=?').bind(people[0]!.memberId).first()).toBeNull();
    const restored = await restoreThroughJob(destination, { ...options, rowsPerPass: 10 });
    expect(restored.tables.project_membership_history?.inserted).toBe(people.length);
    expect(await read(destination)).toEqual(await read(db));
  } finally { source.close(); target.close(); fork.close(); }
}, 60_000);

const LIVE_UNPURPOSED = `SELECT id FROM member_credentials WHERE revoked_at IS NULL AND purpose IS NULL AND member_id<>'${HARNESS_MEMBER_ID}'
  UNION ALL SELECT id FROM enrollment_authorities WHERE revoked_at IS NULL AND used_at IS NULL AND purpose IS NULL`;

it('ends every old sign-in and open code, past one page and while it runs, and none that says what it is for', async () => {
  const sqlite = schemaSqlite({ through }), db = sqliteD1(sqlite), many = 'WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<620)';
  try {
    await commit(db, memberIdentityInsert.bind(memberId, 'Person', now, 'member'));
    sqlite.run(`${many} INSERT INTO member_credentials(id,member_id,machine_id,token_hash,issued_at,expires_at,lineage_root,lineage_started_at) SELECT 'mt_'||i,?,'m','h'||i,1,9999999999999,'mt_'||i,1 FROM n`, [memberId]);
    await migrate(db);
    sqlite.run(`${many} INSERT INTO enrollment_authorities(id,key_hash,created_at,expires_at,revoked_at) SELECT 'code_'||i,'h'||i,1,9999999999999,1 FROM n`);
    sqlite.run('UPDATE enrollment_authorities SET revoked_at=NULL');
    const kept = await issueMemberToken(db, { memberId, machineId: 'm' }, Date.now());
    sqlite.run("INSERT INTO enrollment_authorities(id,key_hash,created_at,expires_at,purpose) VALUES ('invite','i',1,9999999999999,'invite')");
    await take(db);
    let late = false, p = await upgradeProjectMemberships(db, held, { pages: 0 });
    while (p.phase !== 'complete') {
      if (p.source === 'enrollment_authorities' && !late) { late = true; await heldBefore(db, 'mt_late', memberId); }
      p = await upgradeProjectMemberships(db, held, { pages: 1 });
    }
    expect([late, p.ended_credentials, p.ended_codes]).toEqual([true, 621, 620]);
    expect(sqlite.query('SELECT id FROM member_credentials WHERE revoked_at IS NULL UNION ALL SELECT id FROM enrollment_authorities WHERE revoked_at IS NULL').values()).toEqual([[kept.tokenId], ['invite']]);
    const unsaid = (id: string, revoked: number | null) => () => sqlite.run('INSERT INTO enrollment_authorities(id,key_hash,created_at,expires_at,revoked_at) VALUES (?1,?1,1,9,?2)', [id, revoked]);
    expect(unsaid('live', null)).toThrow('an open code says what it is for');
    expect(unsaid('ended', 2)).not.toThrow();
  } finally { sqlite.close(); }
}, 60_000);

it('tells a person who may yet be placed to ask again, on every way in, and only while an update places people', async () => {
  const e = sqliteEnv({ sqlite: schemaSqlite() }), { db, sqlite } = e, remote = 'github.com/acme/held';
  try {
    await commit(db, memberIdentityInsert.bind(memberId, 'Person', now, 'member'));
    sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES ('one','One',1)");
    sqlite.run("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES (?,'one',1)", [remote]);
    const { token } = await issueMemberToken(db, { memberId, machineId: 'm' }, Date.now());
    const ask = async (path: string, body: unknown) => {
      const response = await worker.fetch(memberPost(token, body, path, { [PROJECT_HEADER]: 'one' }), e.env);
      return { status: response.status, retry: response.headers.has('retry-after'), text: await response.text() };
    };
    const ways = () => Promise.all([
      ask('/events', envelope({ eventId: crypto.randomUUID(), payload: { promptId: crypto.randomUUID(), text: 'hi', origin: 'user' } })),
      ask('/members/projects/resolve', { rootKey: 'a'.repeat(16), label: 'held', remote: `https://${remote}` }),
      ask('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_spores', arguments: { op: 'list', project: 'one' } } })]);
    const phase = (to: string) => sqlite.run('UPDATE project_membership_upgrade SET phase=?,restore_digest=NULL', [to]);
    phase('running');
    const [capture, resolve, tool] = await ways();
    expect([capture, resolve]).toMatchObject([{ status: 503, retry: true }, { status: 503, retry: true }]);
    expect(tool.text).toContain('Myco is placing people in projects; ask again once that is done');
    phase('complete');
    const settled = await ways();
    expect(settled.map(({ status }) => status)).toEqual([200, 200, 200]);
    for (const { text } of settled) expect(text).not.toContain('ask again');
  } finally { sqlite.close(); }
});

it('leaves another operation’s claim alone and says what to finish, and lists the work of a person an earlier restore holds', async () => {
  const sqlite = schemaSqlite(), db = sqliteD1(sqlite), other = JSON.stringify({ owner: 'other', operation: 'update', claimed_at: 1 });
  try {
    await commit(db, memberIdentityInsert.bind(memberId, 'Person', now, 'member'));
    await heldBefore(db, 'mt_before', memberId, 'm');
    sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES ('one','One',1)");
    sqlite.run("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES ('one','work','m','mt_before',1,1)");
    sqlite.run('UPDATE members SET revoked_at=1,revoked_by=? WHERE id=?', [FOREIGN_LINEAGE_REVOKER, memberId]);
    sqlite.run("UPDATE project_membership_upgrade SET phase='pending'");
    sqlite.run("INSERT INTO schema_meta(key,value) VALUES ('maintenance_claim',?)", [other]);
    for (let start = 0; start < 2; start++) await expect(placeUnderOwnClaim(db, now)).rejects.toThrow('Finish the server update or rollback that holds them, then start again.');
    expect(sqlite.query("SELECT value FROM schema_meta WHERE key='maintenance_claim'").values()).toEqual([[other]]);
    sqlite.run("DELETE FROM schema_meta WHERE key='maintenance_claim'");
    expect(await placeUnderOwnClaim(db, now)).toMatchObject({ phase: 'complete', people: 0, unresolved: 1 });
    expect((await unresolvedPage(db, 'sessions', {}))!.rows.map(row => row.key)).toEqual([['one', 'work']]);
  } finally { sqlite.close(); }
});

it('has the people of a server created before the switch placed from the first schema whose backups say who is where', () => {
  const sqlite = schemaSqlite({ through: PLACED_SCHEMA - 1 }), phase = () => sqlite.query('SELECT phase FROM project_membership_upgrade').values();
  try {
    sqlite.run("INSERT INTO members(id,label,created_at) VALUES ('mem_person','Person',1)");
    expect(phase()).toEqual([['fresh']]);
    for (const sql of SCHEMA_STEPS.find(step => step.version === PLACED_SCHEMA)!.statements) sqlite.run(sql);
    expect(phase()).toEqual([['pending']]);
  } finally { sqlite.close(); }
});

it('places the people of a recovered copy before it becomes a server, and imports nothing into a server not yet placed', async () => {
  const source = schemaSqlite({ through }), root = fs.mkdtempSync(join(tmpdir(), 'myco-recovered-'));
  try {
    const db = sqliteD1(source), file = join(root, 'source.sqlite');
    await commit(db, memberIdentityInsert.bind(memberId, 'Person', now, 'member'));
    await heldBefore(db, 'mt_before', memberId, 'm');
    source.run("INSERT INTO projects(project_id,name,created_at) VALUES ('one','One',1)");
    source.run("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES ('one','work','m','mt_before',1,1)");
    const text = await snapshot(db);
    fs.writeFileSync(file, source.serialize());
    await withPrivateRecoveryCopy(file, async () => {}, async copy => {
      await prepareRecoveredDeployment(copy, { tenantMode: 'replacement', source: 'local', destination: 'cloudflare', credentials: 'discard' });
      using placed = new Database(copy.databasePath);
      expect(placed.query('SELECT phase,people,ended_credentials FROM project_membership_upgrade').values()).toEqual([['complete', 1, 1]]);
      expect(placed.query('SELECT member_id,project_id FROM project_memberships').values()).toEqual([[memberId, 'one']]);
      expect(placed.query("SELECT 1 FROM schema_meta WHERE key='maintenance_claim'").values()).toEqual([]);
    });
    await migrate(db);
    using settled = schemaSqlite();
    for (const [to, held, sent, says] of [[db, source, text, 'Run myco server update; a self-hosted server also does it when it starts. Then import the same export again.'],
      [db, source, await snapshot(sqliteD1(settled)), 'This server has not placed its own people'], [sqliteD1(settled), settled, await snapshot(db), 'take a new export there, then import that one']] as const) {
      const people = () => held.query("SELECT id FROM members WHERE id<>'mem_restore_owner' ORDER BY id").values(), before = people();
      const refusal = await restoreThroughJob(to, { text: sent, allowForeignLineage: true, now }).catch((error: Error) => error.message);
      expect(refusal).toContain(says);
      expect([people(), held.query('SELECT 1 FROM restore_jobs').values()]).toEqual([before, []]);
    }
  } finally { source.close(); fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

/** A backup of work done before anybody was a member, taken at a schema that already counted marks and purposes. */
it.each(['an empty server', 'a server in use'])('places the people of a backup from before membership in %s', async where => {
  const source = schemaSqlite({ through: 902 }), e = sqliteEnv({ sqlite: schemaSqlite() }), { db, sqlite } = e, inUse = where === 'a server in use';
  try {
    const before = sqliteD1(source), machine = 'machine_p', root = 'a'.repeat(16), elsewhere = 'b'.repeat(16);
    await commit(before, memberIdentityInsert.bind(memberId, 'Person', now, 'admin'));
    await heldBefore(before, 'mt_before', memberId, machine);
    source.run("INSERT INTO enrollment_authorities(id,key_hash,created_at,expires_at) VALUES ('code','hash',1,9999)");
    source.run("INSERT INTO projects(project_id,name,created_at) VALUES ('one','One',1)");
    source.run("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES ('one','work',?,'mt_before',1,1)", [machine]);
    source.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES ('helper','Helper','built-in',1,1)");
    source.run("INSERT INTO agent_runs(project_id,id,agent_id,task,status,queued_at,completed_at) VALUES ('one','run','helper','title-summary','completed',1,2)");
    const text = await snapshot(before), { deploymentId } = JSON.parse(text.slice(0, text.indexOf('\n'))) as { deploymentId: string };
    sqlite.run("UPDATE schema_meta SET value=? WHERE key='deployment_id'", [deploymentId]);
    await commit(db, memberIdentityInsert.bind(actorId, 'Creator', now, 'admin'));
    sqlite.run("UPDATE members SET github_id='42' WHERE id=?", [actorId]);
    sqlite.run('UPDATE deployment_ownership SET member_id=? WHERE id=1', [actorId]);
    if (inUse) {
      await commit(db, memberIdentityInsert.bind(memberId, 'Person', now, 'admin'));
      sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES ('helper','helper','imported',1,1)");
      sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES ('other','Other',1)");
      sqlite.run('INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES (?,?,1)', [machine, memberId]);
      sqlite.run(`UPDATE project_membership_upgrade SET phase='complete',completed_at=1,generation=1,unresolved=1,unresolved_by_source='{"sessions":1}'`);
      sqlite.run(`INSERT INTO project_membership_upgrade_review(generation,source,source_key) VALUES (1,'sessions','["other","earlier"]')`);
      sqlite.run("INSERT INTO machine_settings(machine_id,leaf,value,updated_at,updated_by) VALUES (?,'capture.connect_roots',?,1,?)", [machine, JSON.stringify({ [root]: 'one', [elsewhere]: 'other' }), actorId]);
    }
    const signedIn = inUse ? await issueMemberToken(db, { memberId, machineId: machine }, Date.now()) : null;
    const capture = () => worker.fetch(memberPost(signedIn!.token, envelope({ eventId: crypto.randomUUID(), payload: { promptId: crypto.randomUUID(), text: 'hi', origin: 'user' } }), '/events', { [PROJECT_HEADER]: 'one' }), e.env);
    const connected = () => JSON.parse((sqlite.query("SELECT value FROM machine_settings WHERE leaf='capture.connect_roots'").get() as { value: string }).value) as unknown;
    const demote = () => changeMemberRole(db, actorId, memberId, 'member', '0', now);
    if (inUse) expect(await (await capture()).json()).toMatchObject({ persisted: false, code: 'no_project' });

    const env = { db, blobs: memoryBlobStore() }, documents = restoreDocuments(env);
    const { id } = await acceptUploadedRestore(env, text, { allowForeignLineage: false, memberId: actorId, now, documents });
    // Landing once the restore has begun and before its first row.
    const begun = changingAtStatement(db, 'projection.reset', async () => {
      if (!inUse) return;
      expect((await capture()).status).toBe(503);
      await expect(demote()).rejects.toMatchObject({ code: 'placement_unfinished' });
      expect(connected()).toEqual({ [root]: 'one', [elsewhere]: 'other' });
    });
    for (let at = 0; at < 500 && (await restoreJobProgress(env, id))?.state === 'running'; at++) {
      await advanceRestore({ ...env, db: begun.store }, now, 1, documents);
      expect(sqlite.query(LIVE_UNPURPOSED).values(), `after pass ${at}`).toEqual([]);
    }
    expect(begun.landed()).toBe(true);
    expect(await restoreJobProgress(env, id)).toMatchObject({ state: 'complete', phase: 'done' });
    expect(await placementSummary(db)).toMatchObject({ phase: 'complete', people: 1, projects: 1, endedSignIns: 1, endedCodes: 1, unresolved: inUse ? 1 : 0 });
    expect((await unresolvedPage(db, 'sessions', {}))!.rows.map(row => row.key)).toEqual(inUse ? [['other', 'earlier']] : []);
    expect((await read(db)).current).toMatchObject([{ member_id: memberId, project_id: 'one', via: 'upgrade' }]);
    expect(sqlite.query("SELECT revoked_at FROM member_credentials WHERE id='mt_before' UNION ALL SELECT revoked_at FROM enrollment_authorities WHERE id='code'").values()).toEqual([[now], [now]]);
    expect(sqlite.query("SELECT source FROM agents WHERE id='helper'").get()).toEqual({ source: 'built-in' });
    if (inUse) {
      expect(await (await capture()).json()).toMatchObject({ persisted: true });
      await demote();
      expect(connected()).toEqual({ [root]: 'one' });
    }
  } finally { source.close(); sqlite.close(); }
}, 60_000);
