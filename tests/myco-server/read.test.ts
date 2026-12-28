import { legacyBlob } from './helpers/d1.js';

import { describe, it, expect } from 'bun:test';
import { sqliteEnv } from './helpers/fixtures.js';

import { archiveProject } from '@myco-server-worker/db/storage/s2a3.js';
import { sessions_getSession as getSession, sessions_listProjects as listProjects, sessions_listSessions as listSessions } from '@myco-server-worker/read/catalog/sessions.js';
import { unarchiveProject } from '@myco-server-worker/db/storage/projects.js';

function seedSessions(sqlite: import('bun:sqlite').Database) {
  sqlite.run(`INSERT OR REPLACE INTO projects (project_id, name, created_at) VALUES ('proj_1','One',1), ('proj_2','Two',2)`);
  sqlite.run(`INSERT INTO sessions (holds_content, project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at)
              VALUES (1, 'proj_1','s1','m1','tok_1',1,10), (1, 'proj_1','s2','m1','tok_2',2,30), (1, 'proj_1','s3','m2','tok_1',3,20),
                     (1, 'proj_2','other','m9','tok_9',5,99)`);
  sqlite.run(`UPDATE sessions SET agent = 'claude-code', branch = 'main', started_at = first_received_at, origin_path = '/repo' WHERE project_id = 'proj_1'`);
}

describe('read/sessions', () => {

  it('names the member and runtime kind behind each session, never its machine, lists a session whose credential is gone, and keeps the order', async () => {
    const { db, sqlite } = sqliteEnv();
    seedSessions(sqlite);
    sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at) VALUES ('mem_a', 'chris', 1)`);
    sqlite.run(`INSERT INTO member_credentials (purpose,id, member_id, token_hash, machine_id, runtime_label, runtime_kind, issued_at, expires_at, lineage_root, lineage_started_at)
                VALUES ('person','tok_1', 'mem_a', 'h', 'm1', 'laptop', 'host', 1, 99, 'tok_1', 1)`);
    const { rows } = await listSessions(db, { projectId: 'proj_1' });
    // A read names no machine: a facade names the viewer's own (`nameOwnMachines`).
    expect(rows.map((r) => [r.sessionId, r.memberLabel, r.runtimeLabel, r.runtimeKind])).toEqual([
      ['s3', 'chris', null, 'host'], ['s2', null, null, null], ['s1', 'chris', null, 'host'],
    ]);
    expect((await getSession(db, { projectId: 'proj_1' }, 's2'))?.memberId).toBeNull();
  });

  it('never returns a session outside the scope', async () => {
    const { db, sqlite } = sqliteEnv();
    seedSessions(sqlite);
    expect(await getSession(db, { projectId: 'proj_1' }, 'other')).toBeNull();
    expect((await getSession(db, { projectId: 'proj_2' }, 'other'))?.sessionId).toBe('other');
  });

  it('hides an archived project by default, lists it on request with who archived it, and restores it', async () => {
    const { db, sqlite } = sqliteEnv();
    seedSessions(sqlite);
    expect(await archiveProject(db, 'proj_1', 'mem_a', 50)).toBe('archived');
    expect(await archiveProject(db, 'proj_1', 'mem_b', 51)).toBe('already_archived');
    expect(await archiveProject(db, 'absent', 'mem_a', 52)).toBe('absent');
    expect((await listProjects(db, { kind: 'unrestricted' })).map((p) => p.projectId)).toEqual(['proj_2']);
    const all = await listProjects(db, { kind: 'unrestricted' }, { includeArchived: true, archivedBy: true });
    expect(all.map((p) => [p.projectId, p.archivedAt, p.archivedBy])).toEqual([['proj_2', null, null], ['proj_1', 50, 'mem_a']]);
    expect(await unarchiveProject(db, 'proj_2')).toBe('not_archived');
    expect(await unarchiveProject(db, 'proj_1')).toBe('restored');
    expect((await listProjects(db, { kind: 'unrestricted' })).map((p) => p.projectId)).toEqual(['proj_2', 'proj_1']);
  });
});

import { listCredentials } from '@myco-server-worker/read/credentials.js';

describe('read/credentials', () => {

  it('lists one member\'s credentials alone where it is asked for them, and every member\'s where it is not (#1491)', async () => {
    const { db } = sqliteEnv();
    const { issueMemberToken } = await import('./helpers/member-token.js');
    await issueMemberToken(db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, 1_000);
    await issueMemberToken(db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, 1_000);
    const owners = async (opts: { memberId?: string }) => [...new Set((await listCredentials(db, 1_000, opts)).rows.map((r) => r.memberId))].sort();
    expect({ one: await owners({ memberId: 'mem_machine_2' }), all: await owners({}) }).toEqual({ one: ['mem_machine_2'], all: ['mem_machine_1', 'mem_machine_2'] });
  });
});

describe('read/blobs', () => {
  it('reads a blob record inside the scope and refuses one outside it', async () => {
    const key = 'f'.repeat(64);
    // A row registered before generations existed names its legacy object.
    const { db, sqlite } = sqliteEnv({ beforeStep42: (seed) => legacyBlob(seed, { projectId: 'proj_1', key, size: 12, mediaType: 'image/png', tokenId: 't1' }) });
    const { getBlob } = await import('@myco-server-worker/read/blobs.js');
    expect(await getBlob(db, { projectId: 'proj_1' }, key)).toEqual({ size: 12, mediaType: 'image/png', objectKey: `proj_1/${key}` });
    const generation = crypto.randomUUID();
    sqlite.run(`UPDATE blobs SET generation = ? WHERE key = ?`, [generation, key]);
    expect(await getBlob(db, { projectId: 'proj_1' }, key)).toEqual({ size: 12, mediaType: 'image/png', objectKey: `proj_1/${key}~${generation}` });
    expect(await getBlob(db, { projectId: 'proj_2' }, key)).toBeNull();
  });
});

describe('paging is stable under live capture', () => {
  it('returns every session even when one receives events between pages', async () => {
    const { db, sqlite } = sqliteEnv();
    for (let i = 1; i <= 6; i++) {
      sqlite.run(`INSERT INTO sessions (holds_content, project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at)
                  VALUES (1, 'proj_1','s${i}','m','t',${i},${i})`);
    }
    const first = await listSessions(db, { projectId: 'proj_1' }, { limit: 3 });
    // The oldest-started session becomes the most recently active mid-page, the way a live
    // capture rewrites last_received_at while an owner is paging.
    sqlite.run(`UPDATE sessions SET last_received_at = 9999 WHERE session_id = 's1'`);
    const second = await listSessions(db, { projectId: 'proj_1' }, { limit: 3, cursor: first.cursor! });
    const seen = [...first.rows, ...second.rows].map((r) => r.sessionId).sort();
    expect(seen).toEqual(['s1', 's2', 's3', 's4', 's5', 's6']);
  });
});
