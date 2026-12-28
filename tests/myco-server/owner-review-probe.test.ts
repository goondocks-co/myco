import { expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';

import { sqliteEnv } from './helpers/fixtures.js';

import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { issueIdentityLinkAuthority, spendIdentityLinkAuthority } from '@myco-server-worker/auth/identity-link.js';

import { renameMachine } from '@myco-server-worker/auth/enrollment.js';
import { schemaSqlite } from './helpers/schema-template.js';
import { changingAtStatement } from './helpers/store-faults.js';

const OWNER = 'mem_machine_1';
const ADMIN = 'mem_machine_2';
const MEMBER = 'mem_machine_3';

it('schema 73 preserves an established owner with two live admins', () => {
  const sqlite = new Database(':memory:');
  try {
    for (const step of SCHEMA_STEPS.filter(step => step.version < 73)) for (const sql of step.statements) sqlite.exec(sql);
    sqlite.run("INSERT INTO members(id,role,github_id,created_at) VALUES (?,'admin','9001',0),(?,'admin','9002',0)", [OWNER, ADMIN]);
    sqlite.run('UPDATE deployment_ownership SET member_id=?,revision=1 WHERE id=1', [OWNER]);
    sqlite.run('INSERT INTO deployment_ownership_audit(revision,member_id,actor_id,created_at) VALUES (1,?,?,0)', [OWNER, OWNER]);
    for (const sql of SCHEMA_STEPS.find(step => step.version === 73)!.statements) sqlite.exec(sql);
    expect(sqlite.query('SELECT member_id,revision,bootstrap_mode FROM deployment_ownership').get()).toEqual({ member_id: OWNER, revision: 1, bootstrap_mode: 'selection' });
    expect(sqlite.query('SELECT role,role_revision FROM members ORDER BY id').all()).toEqual([{ role: 'admin', role_revision: 0 }, { role: 'admin', role_revision: 0 }]);
    expect(sqlite.query('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally { sqlite.close(); }
});

it('two fresh authenticated links produce exactly one linked owner and receipt', async () => {
  const sqlite = schemaSqlite({ foreignKeys: false });
  try {
    sqlite.run("INSERT INTO members(id,role,created_at) VALUES (?,'admin',0),(?,'admin',0)", [OWNER, ADMIN]);
    const db = sqliteRelationalStore(sqlite);
    const now = Date.now();
    const first = (await issueIdentityLinkAuthority(db, OWNER, now))!;
    const second = (await issueIdentityLinkAuthority(db, ADMIN, now))!;
    const results = await Promise.all([spendIdentityLinkAuthority(db, first.key, '9001', now), spendIdentityLinkAuthority(db, second.key, '9002', now)]);
    expect(results.filter(result => result.ok)).toHaveLength(1);
    const linked = sqlite.query('SELECT id FROM members WHERE github_id IS NOT NULL').all() as { id: string }[];
    expect(linked).toHaveLength(1);
    expect(sqlite.query('SELECT member_id,revision FROM deployment_ownership').get()).toEqual({ member_id: linked[0]!.id, revision: 1 });
    expect(sqlite.query('SELECT COUNT(*) AS n FROM deployment_ownership_audit').get()).toEqual({ n: 1 });
  } finally { sqlite.close(); }
});

it('a demoted admin loses authority before a foreign machine rename commits', async () => {
  const f = sqliteEnv();
  try {
    f.sqlite.run("UPDATE members SET role='admin' WHERE id=?", [ADMIN]);
    f.sqlite.run('INSERT INTO machine_claims(machine_id,member_id,claimed_at,label) VALUES (?,?,0,?)', ['rename_race', MEMBER, 'Original']);
    const raced = changingAtStatement(f.db, 'enrollment.machineRename', () => {
      f.sqlite.run("UPDATE members SET role='member',role_revision=role_revision+1 WHERE id=?", [ADMIN]);
    });
    expect(await renameMachine(raced.store, { memberId: ADMIN }, 'rename_race', 'Forbidden')).toBe(false);
    expect(raced.landed()).toBe(true);
    expect(f.sqlite.query("SELECT label FROM machine_claims WHERE machine_id='rename_race'").get()).toEqual({ label: 'Original' });
  } finally { f.sqlite.close(); }
});

for (const state of ['admin', 'member-own', 'member-foreign', 'revoked'] as const) {
  it(`machine rename resolves ${state} authority at its conditional write`, async () => {
    const f = sqliteEnv();
    try {
      f.sqlite.run("UPDATE members SET role=?,revoked_at=? WHERE id=?", [state === 'admin' ? 'admin' : 'member', state === 'revoked' ? 1 : null, ADMIN]);
      f.sqlite.run('INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES (?,?,0)', ['rename_scope', state === 'member-own' || state === 'revoked' ? ADMIN : MEMBER]);
      expect(await renameMachine(f.db, { memberId: ADMIN }, 'rename_scope', 'Renamed')).toBe(state === 'admin' || state === 'member-own');
    } finally { f.sqlite.close(); }
  });
}
