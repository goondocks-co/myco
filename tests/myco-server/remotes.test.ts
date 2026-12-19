import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { first } from '@myco-server-worker/db/index.js';
import { remoteProject } from '@myco-server-worker/db/storage/project-remotes.js';
import { MAX_REMOTE_CHARS, normalizeRemote } from '@goondocks/myco-shared/member-protocol';
import { backupSnapshot } from '@myco-server-worker/core/backup.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { NEXT_PROJECT_REMOTE_NAMES } from '@myco-server-worker/db/schema-vNEXT-project-remote-names.js';
import { memoryBlobStore } from './helpers/fixtures.js';
import { restoreArtifact } from './helpers/restore-artifact.js';
import { schemaSqlite } from './helpers/schema-template.js';

const projectForRemote = async (db: RelationalStore, remote: string) => (await first(db, remoteProject(remote)))?.projectId ?? null;

describe('normalizeRemote', () => {
  it('maps every written form of one repository to one name', () => {
    const forms = [
      'git@github.com:goondocks/myco.git',
      'git@github.com:goondocks/myco',
      'ssh://git@github.com/goondocks/myco.git',
      'https://github.com/goondocks/myco.git',
      'https://github.com/goondocks/myco',
      'https://github.com/goondocks/myco/',
      'http://github.com/goondocks/myco.git',
      'git://github.com/goondocks/myco.git',
      'https://user:token@github.com/goondocks/myco.git',
      'ssh://git@github.com:22/goondocks/myco.git',
      'HTTPS://GitHub.com/goondocks/myco.git',
    ];
    expect(forms.map(normalizeRemote)).toEqual(forms.map(() => 'github.com/goondocks/myco'));
  });

  it('keeps path case in the member protocol', () => {
    expect(normalizeRemote('git@github.com:goondocks/Myco.git')).toBe('github.com/goondocks/Myco');
    expect(normalizeRemote('git@github.com:goondocks/myco.git')).toBe('github.com/goondocks/myco');
  });

  it('keeps two hosts apart, so different remotes never merge', () => {
    expect(normalizeRemote('git@gitlab.com:goondocks/myco.git')).toBe('gitlab.com/goondocks/myco');
    expect(normalizeRemote('git@github.com:goondocks/myco.git')).toBe('github.com/goondocks/myco');
  });

  it('answers null for anything that is not a remote', () => {
    const notRemotes = [
      '',
      '   ',
      'proj_0123456789abcdef0123456789abcdef',
      'myco',
      '/Users/chris/Repos/myco',
      'https://github.com',
      'https://github.com/',
      'ftp://github.com/goondocks/myco.git',
      'not a remote at all',
      `https://github.com/${'a'.repeat(MAX_REMOTE_CHARS)}`,
      // Local paths on Windows, by drive letter, forward slashes, or a share.
      'C:\\Users\\chris\\upstream.git',
      'c:\\Users\\chris\\upstream',
      'C:/Users/chris/upstream.git',
      'D:repos/upstream.git',
      '\\\\server\\share\\upstream.git',
      'git@host:repos\\upstream.git',
      'file:///Users/chris/upstream.git',
    ];
    expect(notRemotes.map(normalizeRemote)).toEqual(notRemotes.map(() => null));
  });
});

it('carries existing remote bindings through schema upgrade and portable restore', async () => {
  using before = schemaSqlite({ through: NEXT_PROJECT_REMOTE_NAMES - 1 });
  using restored = schemaSqlite();
  const db = sqliteRelationalStore(before);
  const destination = sqliteRelationalStore(restored);
  before.run(`INSERT INTO projects(project_id,name,created_at) VALUES ('engine','Engine',1),('duplicate','Duplicate',2)`);
  before.run(`INSERT INTO sessions(project_id,session_id,created_by_token_id,first_received_at,last_received_at)
    VALUES ('duplicate','retained','token',1,2)`);
  for (const [remote, project] of [
    ['ssh.github.com/Acme/Engine', 'engine'],
    ['github.com/Acme/Tools', 'duplicate'],
    ['github.com/acme/tools', 'engine'],
    ['gitlab.example/Acme/Tools', 'duplicate'],
  ] as const) before.run('INSERT INTO project_remotes(remote,project_id,first_seen_at,bound_by) VALUES (?,?,12,?)', [remote, project, 'binder']);

  const blobs = memoryBlobStore();
  const snapshot = await backupSnapshot(db, blobs, { producer: 'test', now: 12 });
  for (const step of SCHEMA_STEPS.filter(step => step.version >= NEXT_PROJECT_REMOTE_NAMES))
    await db.batch(step.statements.map(sql => db.prepare(sql)));
  const bindings = (sqlite: Database) => sqlite.query('SELECT remote,project_id,first_seen_at,bound_by FROM project_remotes ORDER BY remote').all();
  const expected = [
    ['github.com/Acme/Tools', 'duplicate'], ['github.com/acme/engine', 'engine'],
    ['github.com/acme/tools', 'engine'], ['gitlab.example/Acme/Tools', 'duplicate'],
  ].map(([remote, project_id]) => ({ remote, project_id, first_seen_at: 12, bound_by: 'binder' }));
  expect(bindings(before)).toEqual(expected);
  expect(before.query('SELECT project_id FROM projects ORDER BY project_id').all()).toEqual([{ project_id: 'duplicate' }, { project_id: 'engine' }]);
  expect(before.query('SELECT project_id,session_id FROM sessions').all()).toEqual([{ project_id: 'duplicate', session_id: 'retained' }]);
  for (const remote of ['github.com/Acme/Engine', 'ssh.github.com/acme/engine', 'github.com/Acme/Tools'])
    expect(await projectForRemote(db, remote)).toBe('engine');
  expect(await projectForRemote(db, 'gitlab.example/acme/tools')).toBeNull();

  const restore = () => restoreArtifact(destination, { authorization: { kind: 'recovery' }, text: new TextDecoder().decode(snapshot.bytes), allowForeignLineage: true, blobs });
  expect((await restore()).tables.project_remotes).toEqual({ rows: 4, inserted: 4 });
  expect(bindings(restored)).toEqual(expected);
  expect((await restore()).tables.project_remotes).toEqual({ rows: 4, inserted: 0 });
});
