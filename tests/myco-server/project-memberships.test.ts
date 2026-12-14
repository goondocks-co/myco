import { expect, it } from 'bun:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { backupSnapshot, BackupApplyError } from '@myco-server-worker/core/backup.js';
import { commit, refusalCode, refusalDetail } from '@myco-server-worker/db/index.js';
import { enrollmentMint, memberIdentityInsert } from '@myco-server-worker/db/identity/enrollment.js';
import { membershipChange, membershipUpgrade } from '@myco-server-worker/db/identity/project-memberships.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { NEXT_PROJECT_MEMBERSHIP } from '@myco-server-worker/db/schema-vNEXT-project-membership.js';
import { sqliteD1 } from './helpers/d1.js';
import { memoryBlobStore } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { restoreThroughJob } from './helpers/restore-through-job.js';
import { restoreArtifact } from './helpers/restore-artifact.js';
import { schemaD1Root, schemaSqlite } from './helpers/schema-template.js';

const through = NEXT_PROJECT_MEMBERSHIP - 1;
const step = SCHEMA_STEPS[through]!;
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
  await commit(db, memberIdentityInsert.bind(actorId, 'Creator', now, 'admin'), memberIdentityInsert.bind(memberId, 'Person', now, 'member'),
    enrollmentMint.bind(null, memberId, 'member', 'enroll', 'hash', now, now + 100, null));
  const { tokenId } = await issueMemberToken(db, { memberId, machineId: null }, now);
  for (const store of [db, target]) await store.batch(step.statements.map(sql => store.prepare(sql)));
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
  const earlier = await snapshot(db);
  const remove = { ...add, via: 'remove', revision: 1, startRevision: 1 } as const;
  expect(await change({ ...remove, revision: 0 }).catch(error => refusalDetail(error, refusalCode('stale_revision')))).toBe('1');
  await change(remove);
  await change({ ...create, projectId: 'proj_other', name: 'Other', revision: 1 });
  await commit(db, ...membershipUpgrade([projectId, 'proj_other'].map(projectId => ({ memberId, projectId, revision: 2 })), now));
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
  expect(await read(target)).toEqual(expected);

  const end = `INSERT INTO project_membership_history(member_id,revision,project_id,kind,via,actor_id,at,start_revision)
    VALUES (?1,5,?2,'end','remove',?3,?4,?5)`;
  await expect(db.prepare(end).bind(memberId, projectId, actorId, now, 3).run()).rejects.toThrow();
  await expect(db.prepare(end).bind(memberId, projectId, actorId, now, 2).run()).rejects.toThrow();
  await db.prepare(`${end}, (?1,4,?2,'start','add',?3,?4,4)`).bind(memberId, projectId, actorId, now, 4).run();
}

it('native SQLite upgrades existing identities and restores membership history without reviving an exit', async () => {
  const source = schemaSqlite({ through }), target = schemaSqlite({ through });
  try { await exercise(sqliteD1(source), sqliteD1(target)); }
  finally { source.close(); target.close(); }
}, 60_000);

it('D1 upgrades existing identities and restores membership history without reviving an exit', async () => {
  const ids = ['DB', 'TARGET'];
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default {fetch(){return new Response(null)}}',
    compatibilityDate: '2026-08-01', d1Databases: ids, resourcePersistencePath: await schemaD1Root(ids, through) }));
  try { await exercise(await mf.getD1Database('DB') as unknown as RelationalStore, await mf.getD1Database('TARGET') as unknown as RelationalStore); }
  finally { await mf.dispose(); }
}, 60_000);

it('resumes after publishing a member page and rejects divergent history before importing any parent', async () => {
  const source = schemaSqlite(), target = schemaSqlite(), fork = schemaSqlite();
  try {
    const db = sqliteD1(source), destination = sqliteD1(target), divergent = sqliteD1(fork);
    const people = Array.from({ length: 21 }, (_, n) => ({ memberId: `mem_${n}`, projectId, revision: 0 }));
    const seed = async (store: RelationalStore, pairs: typeof people, at: number) => {
      await commit(store, ...pairs.map(({ memberId }) => memberIdentityInsert.bind(memberId, memberId, now, 'member')));
      await store.prepare('INSERT INTO projects(project_id,name,created_at) VALUES (?,?,?)').bind(projectId, 'First', now).run();
      await commit(store, ...membershipUpgrade(pairs, at));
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
