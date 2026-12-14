import { expect, it } from 'bun:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { backupSnapshot, BackupApplyError } from '@myco-server-worker/core/backup.js';
import { commit, refused } from '@myco-server-worker/db/index.js';
import { enrollmentMint, memberIdentityInsert } from '@myco-server-worker/db/identity/enrollment.js';
import { membershipChange, MEMBERSHIP_CONFLICT } from '@myco-server-worker/db/identity/project-memberships.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { NEXT_PROJECT_MEMBERSHIP } from '@myco-server-worker/db/schema-vNEXT-project-membership.js';
import { sqliteD1 } from './helpers/d1.js';
import { memoryBlobStore } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { restoreArtifact } from './helpers/restore-artifact.js';
import { schemaD1Root, schemaSqlite } from './helpers/schema-template.js';

const through = NEXT_PROJECT_MEMBERSHIP - 1;
const step = SCHEMA_STEPS[through]!;
const actorId = 'mem_creator';
const memberId = 'mem_person';
const projectId = 'proj_first';
const now = 1000;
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
  const conflict = (error: unknown) => refused(error, MEMBERSHIP_CONFLICT);
  expect(await change({ ...create, revision: 1 }).catch(conflict)).toBe(true);
  await change(create);
  await change({ ...create, projectId: 'proj_other', name: 'Other', revision: 1 });
  const add = { via: 'add', actorId, memberId, projectId, revision: 0, now } as const;
  const first = await change(add);
  expect(first).toMatchObject([{ startRevision: 1, revision: 1, addedBy: actorId }]);
  expect(await change({ ...add, now: now + 1 })).toEqual(first);
  const other = { ...add, projectId: 'proj_other' };
  expect(await change(other).catch(conflict)).toBe(true);
  expect(await commit(db, ...membershipChange({ ...other, revision: 1 }),
    ...membershipChange({ ...add, actorId: memberId })).catch(conflict)).toBe(true);
  const remove = { ...add, via: 'remove', revision: 1, startRevision: 1 } as const;
  expect(await change({ ...remove, startRevision: 2 }).catch(conflict)).toBe(true);
  const snapshot = async () => new TextDecoder().decode((await backupSnapshot(db, memoryBlobStore(), { now, producer: 'test' })).bytes);
  const earlier = await snapshot();
  const afterExit = await change(remove);
  expect(afterExit).toMatchObject([{ revision: 2, startRevision: null }]);
  expect(await change(remove)).toEqual(afterExit);
  await change({ ...create, projectId: 'proj_third', name: 'Third', revision: 2 });
  const pairs = ['proj_third', projectId, 'proj_other'].map(projectId => ({ memberId, projectId, revision: 2 }));
  expect(await change({ via: 'upgrade', now, pairs })).toMatchObject([
    { startRevision: null }, { startRevision: 3 }, { startRevision: 4 },
  ]);
  const read = async (store: RelationalStore) => ({
    members: (await store.prepare('SELECT id,membership_revision FROM members WHERE membership_revision>0 ORDER BY id').all()).results,
    history: (await store.prepare('SELECT * FROM project_membership_history ORDER BY member_id,revision').all()).results,
    current: (await store.prepare('SELECT * FROM project_memberships ORDER BY member_id,project_id').all()).results,
  });
  const expected = await read(db);
  expect(expected.history).toHaveLength(7);
  expect(expected.current).toHaveLength(5);
  const restore = (text: string) => restoreArtifact(target, { text, authorization: { kind: 'recovery' }, allowForeignLineage: true, now });
  const text = await snapshot();
  await expect(restore(text.replace('"start_revision":1', '"start_revision":42'))).rejects.toBeInstanceOf(BackupApplyError);
  expect(await read(target)).toEqual({ members: [], history: [], current: [] });
  expect((await restore(text)).tables).toMatchObject({ project_membership_history: { inserted: 7 }, project_memberships: { inserted: 5 } });
  expect(await read(target)).toEqual(expected);
  await restore(earlier);
  expect(await read(target)).toEqual(expected);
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
