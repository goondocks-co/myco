import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { recordProjectRemote } from '@myco-server-worker/core/remotes.js';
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

/**
 * The binding itself, executed.
 *
 * `remote` is the primary key, so one remote naming at most one Project is a
 * property of the table rather than a rule a writer keeps. These read the rows
 * back rather than asserting the call's answer: `recordProjectRemote` answers
 * false both for a collision and for a repeat, and only the stored row says
 * which Project the name still points at.
 */
describe('binding a remote to a Project', () => {
  const NOW = 1_700_000_000_000;
  const A = 'proj_one';
  const B = 'proj_two';

  function store(): { db: RelationalStore; sqlite: Database } {
    const sqlite = schemaSqlite();
    for (const p of [A, B]) sqlite.query(`INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)`).run(p, p, NOW);
    return { db: sqliteRelationalStore(sqlite), sqlite };
  }

  it('binds on first sight and answers the Project the remote names', async () => {
    const { db } = store();
    const remote = normalizeRemote('git@github.com:goondocks/myco.git')!;
    expect(await projectForRemote(db, remote)).toBeNull();
    expect(await recordProjectRemote(db, A, remote, NOW, null)).toBe(true);
    expect(await projectForRemote(db, remote)).toBe(A);
  });

  it('answers false for the same Project sending the same remote again, and rebinds nothing', async () => {
    const { db, sqlite } = store();
    const remote = normalizeRemote('https://github.com/goondocks/myco')!;
    expect(await recordProjectRemote(db, A, remote, NOW, null)).toBe(true);
    expect(await recordProjectRemote(db, A, remote, NOW + 1000, null)).toBe(false);
    expect(sqlite.query(`SELECT project_id AS p, first_seen_at AS t FROM project_remotes`).all())
      .toEqual([{ p: A, t: NOW }]);
  });

  /**
   * The collision is the one-remote-one-Project rule doing its job. The second
   * Project is not told, and the ignored write is emitted so an owner can see a
   * repository resolving to someone else's Project rather than wonder why.
   */
  it('leaves a bound remote with the Project that claimed it, and emits the ignored write', async () => {
    const { db, sqlite } = store();
    const remote = normalizeRemote('git@github.com:goondocks/myco.git')!;
    await recordProjectRemote(db, A, remote, NOW, null);

    const emitted: string[] = [];
    const log = console.log;
    console.log = (line: string) => { emitted.push(line); };
    try {
      expect(await recordProjectRemote(db, B, remote, NOW + 1, null)).toBe(false);
    } finally {
      console.log = log;
    }
    expect(await projectForRemote(db, remote)).toBe(A);
    expect(sqlite.query(`SELECT COUNT(*) AS n FROM project_remotes`).get()).toEqual({ n: 1 });
    expect(emitted.map((l) => JSON.parse(l) as Record<string, unknown>).filter((event) => event.kind === 'remote_bound'))
      .toEqual([{ kind: 'remote_bound', remote, projectId: B, status: 'held' }]);
  });

  it('keeps two spellings of one repository on one row, and two repositories apart', async () => {
    const { db, sqlite } = store();
    for (const written of ['git@github.com:goondocks/myco.git', 'https://github.com/goondocks/myco']) {
      await recordProjectRemote(db, A, normalizeRemote(written)!, NOW, null);
    }
    await recordProjectRemote(db, B, normalizeRemote('git@gitlab.com:goondocks/myco.git')!, NOW, null);
    expect(sqlite.query(`SELECT remote, project_id AS p FROM project_remotes ORDER BY remote`).all())
      .toEqual([{ remote: 'github.com/goondocks/myco', p: A }, { remote: 'gitlab.com/goondocks/myco', p: B }]);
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
