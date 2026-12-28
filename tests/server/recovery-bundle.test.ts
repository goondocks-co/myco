import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { drainObjectReleases } from '@myco-server-worker/core/object-release.js';
import { acquireRecoveryHold, releaseRecoveryHold } from '@myco-server-worker/db/recovery/holds.js';
import { importUploadUnfinished } from '@myco-server-worker/db/recovery/restore-jobs.js';
import { tombstoneSession } from '@myco-server-worker/core/tombstones.js';
import { advanceSessionDeletions, deletionProgress } from '@myco-server-worker/db/sessions/deletion.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import {
  copyRecoveryObjects, createRecoveryBundle, preparedObjectKeys, snapshotObjectFacts, verifyRecoveryBundle,
  type RecoveryAdapter, type RecoveryObjectDestination,
} from '@myco/server/recovery-bundle.js';
import { sqliteEnv } from '../myco-server/helpers/fixtures.js';
import { legacyBlob, migrateAndSeed } from '../myco-server/helpers/d1.js';
import { schemaSqlite } from '../myco-server/helpers/schema-template.js';
import { runningImport } from '../myco-server/helpers/stored-export.js';
import { idleAt, seedLegacyPack, sessionPackFixture } from '../myco-server/helpers/session-pack.js';

const NOW = 1_800_000_000_000;
const LEGACY_BODIES = ['first content', 'second content'] as const;

function legacyBodies(): Map<string, string> {
  const bodies = new Map<string, string>();
  for (const body of LEGACY_BODIES) bodies.set(`proj_1/${createHash('sha256').update(body).digest('hex')}`, body);
  return bodies;
}

/** The current schema with the two pre-generation blobs, migrated once and copied per case. */
let recoveryImage: Uint8Array | null = null;
function recoverySqlite(): Database {
  if (recoveryImage === null) {
    const built = migrateAndSeed(new Database(':memory:'), { beforeStep42: (db) => {
      for (const [logical, body] of legacyBodies()) {
        legacyBlob(db, { projectId: 'proj_1', key: logical.split('/')[1]!, size: Buffer.byteLength(body), tokenId: 'mt_fixture' });
      }
    } });
    recoveryImage = built.serialize();
    built.close();
  }
  const sqlite = Database.deserialize(recoveryImage);
  sqlite.exec('PRAGMA foreign_keys = ON');
  return sqlite;
}

function fixture() {
  const bodies = legacyBodies();
  const source = sqliteEnv({ sqlite: recoverySqlite() });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-recovery-'));
  const destination = path.join(root, 'backup');
  let snapshots = 0;
  const reads: string[] = [];
  const adapter: RecoveryAdapter = {
    source: { target: 'local', locator: 'fixture-source' },
    snapshot: async (file) => {
      snapshots += 1;
      source.sqlite.query('VACUUM INTO ?').run(file);
      return { configuration: { port: 8787 }, credentialsRequired: ['SECRET_WRAP_KEY'] };
    },
    blob: async (blob) => {
      reads.push(blob.key);
      const body = bodies.get(blob.key);
      if (body === undefined) throw new Error('fixture content unavailable');
      return new Response(body).body!;
    },
  };
  return { source, root, destination, bodies, adapter, reads, snapshots: () => snapshots,
    manifest: () => JSON.parse(fs.readFileSync(path.join(destination, 'recovery.json'), 'utf8')),
    cleanup: () => { source.sqlite.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}

const digestOf = (body: string): string => createHash('sha256').update(body).digest('hex');

/** A catalogued backup; `recorded: false` is a row written before backups recorded their digest. */
function addBackup(f: ReturnType<typeof fixture>, id = 'pinned', { recorded = true } = {}) {
  const key = `backups/lineage__1__bk_${id}.jsonl`;
  const body = JSON.stringify({ format: 'myco-backup/1', deployment_id: 'lineage' });
  f.source.sqlite.run(`INSERT INTO backups (id, key, created_at, size_bytes, counts_json, schema_version, producer, pinned, sha256)
    VALUES (?,?,1,?,'{}',13,'fixture',1,?)`, [id, key, Buffer.byteLength(body), recorded ? digestOf(body) : null]);
  f.bodies.set(key, body);
  return { key, body, bytes: Buffer.byteLength(body) };
}

/** The same number of bytes as `body` with different content. */
const sameLengthSubstitute = (body: string): string => body.replace('lineage', 'LINEAGE');

describe('verified recovery artifacts', () => {
  // Two whole bundle copies and a verification: about 10 s on a laptop and 24 s on a CI runner, so it declares its own limit.
  it('carries the upload of an import an update cut short, held through a release, and completes without it only while the import never finished', async () => {
    const f = fixture();
    try {
      const { id, key, body } = await runningImport(f.source.sqlite, f.source.bucket);
      const hold = 'fixture-recovery-hold';
      expect(await acquireRecoveryHold(f.source.db, hold, NOW)).toBe(true);
      await createRecoveryBundle(f.destination, {
        ...f.adapter,
        snapshot: async (file, workDir) => {
          const captured = await f.adapter.snapshot(file, workDir);
          f.source.sqlite.run("INSERT INTO object_releases(physical,kind,created_at) VALUES(?,'upload',1)", [key]);
          await drainObjectReleases(f.source.serverEnv, NOW + 2);
          return captured;
        },
        blob: async (object, workDir) => object.key === key ? (await f.source.bucket.get(key))?.body ?? null : f.adapter.blob(object, workDir),
      });
      const file = path.join(f.destination, 'blobs', key);
      expect(fs.readFileSync(file, 'utf8')).toBe(body);
      expect(await releaseRecoveryHold(f.source.db, hold, NOW + 3, 'closed')).toBe(true);
      await drainObjectReleases(f.source.serverEnv, NOW + 4);
      expect(await f.source.bucket.head(key)).toBeNull();
      fs.unlinkSync(file);
      await expect(verifyRecoveryBundle(f.destination)).rejects.toThrow(key);
      const missing = (object: Parameters<RecoveryAdapter['blob']>[0], workDir: string) =>
        object.key === key ? Promise.resolve(null) : f.adapter.blob(object, workDir);
      const snapshot = (file: string) => {
        fs.copyFileSync(path.join(f.destination, 'myco.sqlite'), file);
        return Promise.resolve({ configuration: {}, credentialsRequired: [] });
      };
      const without = (name: string) => createRecoveryBundle(path.join(f.root, name), {
        ...f.adapter, snapshot, blob: missing, importUnfinished: key => importUploadUnfinished(f.source.db, key),
      });
      const omitted = { status: 'complete', uncopiedObjects: [{ key, reason: 'restore_ended' }] };
      expect(await without('cut-short')).toMatchObject(omitted);
      f.source.sqlite.run("UPDATE restore_jobs SET state='failed',completed_at=2 WHERE id=?", [id]);
      expect(await without('failed')).toMatchObject(omitted);
      f.source.sqlite.run("UPDATE restore_jobs SET state='complete' WHERE id=?", [id]);
      await expect(without('finished')).rejects.toThrow(key);
    } finally { f.cleanup(); }
  }, 60_000);

  it('reports a missing pack proof during recovery and keeps the recovery complete', async () => {
    const f = fixture();
    try {
      const packs = await sessionPackFixture(f.source.db, 'proj_1');
      const { env } = packs;
      await seedLegacyPack(packs, { partCount: 2 });
      const pack = f.source.sqlite.query<{ pack_id: string; state: string }, []>('SELECT pack_id,state FROM session_packs').get()!;
      expect(pack.state).toBe('verified');
      f.source.sqlite.run(`DELETE FROM registered_content_proofs WHERE source_kind='session-pack'
        AND source_id=(SELECT source_id FROM session_pack_parts WHERE part_no=0)`);
      expect(f.source.sqlite.query("SELECT count(*) AS n FROM registered_content_proofs WHERE source_kind='session-pack'").get()).toEqual({ n: 1 });
      const reports: string[] = [];
      const recovered = await createRecoveryBundle(f.destination, { ...f.adapter, blob: async (object, workDir) =>
        (await env.blobs.get(object.source))?.body ?? await f.adapter.blob(object, workDir) }, line => reports.push(line));
      expect(recovered.status).toBe('complete');
      expect(reports).toContainEqual(expect.stringContaining('has a part without its pack or registered proof'));
    } finally { f.cleanup(); }
  });

  it('accepts a recovery snapshot while a tombstoned pack still has proof rows awaiting deletion', async () => {
    const f = fixture();
    try {
      const packs = await sessionPackFixture(f.source.db, 'proj_1');
      const { env, key } = packs;
      await seedLegacyPack(packs);
      const part = f.source.sqlite.query<{ blob_key: string }, []>('SELECT blob_key FROM session_pack_parts').get()!;
      const now = idleAt + 3;
      await tombstoneSession(env, { projectId: key.project_id }, key.session_id, 'test', now);
      for (let wake = 0; wake < 20 && f.source.sqlite.query('SELECT part_no FROM session_pack_parts').get() !== null; wake++) {
        await advanceSessionDeletions(f.source.db, now, 1);
      }
      expect(f.source.sqlite.query('SELECT part_no FROM session_pack_parts').all()).toEqual([]);
      expect(f.source.sqlite.query("SELECT key FROM registered_content_proofs WHERE source_kind='session-pack'").all())
        .toEqual([{ key: part.blob_key }]);
      const file = path.join(f.root, 'mid-deletion.sqlite');
      f.source.sqlite.query('VACUUM INTO ?').run(file);
      const reports: string[] = [];
      expect([...snapshotObjectFacts(file, line => reports.push(line)).values()]).toContainEqual(expect.objectContaining({ sha256: part.blob_key }));
      expect(reports).toEqual([]);
      for (let wake = 0; wake < 10 && (await advanceSessionDeletions(f.source.db, now)).more; wake++) { /* drain */ }
      expect(await deletionProgress(f.source.db, key.project_id, key.session_id, now)).toMatchObject({ state: 'complete', failure: null });
      expect(f.source.sqlite.query('SELECT pack_id FROM session_packs').get()).toBeNull();
      expect(f.source.sqlite.query("SELECT key FROM registered_content_proofs WHERE source_kind='session-pack'").get()).toBeNull();
    } finally { f.cleanup(); }
  });

  it.each(['attachments','registered_content_proofs'])('requires reference table %s in a current-schema snapshot', async table => {
    const f = fixture();
    try {
      f.source.sqlite.exec(`DROP TABLE ${table}`);
      await expect(createRecoveryBundle(f.destination, f.adapter)).rejects.toThrow(`recovery database is missing reference table ${table}`);
    } finally { f.cleanup(); }
  });

  it('reads each blob from the object its snapshot row registered, keeps artifact paths logical, and refuses a row outside the stored grammar', async () => {
    const f = fixture();
    try {
      const [legacy, current] = [...f.bodies.keys()].map((logical) => logical.split('/')[1]!);
      const generation = crypto.randomUUID();
      f.source.sqlite.run('UPDATE blobs SET generation = ? WHERE key = ?', [generation, current]);
      const sources: string[] = [];
      const adapter: RecoveryAdapter = { ...f.adapter, blob: async (object) => { sources.push(object.source); return f.adapter.blob(object, ''); } };
      await createRecoveryBundle(f.destination, adapter);
      expect(sources.sort()).toEqual([`proj_1/${legacy}`, `proj_1/${current}~${generation}`].sort());
      for (const [logical, body] of f.bodies) expect(fs.readFileSync(path.join(f.destination, 'blobs', ...logical.split('/')), 'utf8')).toBe(body);

      const malformed = path.join(f.root, 'malformed');
      // A substituted mapping no writer produces: the stored CHECK is set aside to plant it in the snapshot's source.
      f.source.sqlite.run('PRAGMA ignore_check_constraints = ON');
      f.source.sqlite.run(`UPDATE blobs SET generation = '../${generation.slice(3)}' WHERE key = ?`, [current]);
      await expect(createRecoveryBundle(malformed, adapter)).rejects.toThrow();
      expect(fs.existsSync(path.join(malformed, 'recovery.json')) && JSON.parse(fs.readFileSync(path.join(malformed, 'recovery.json'), 'utf8')).status === 'complete').toBe(false);
    } finally { f.cleanup(); }
  });

  it('writes restored objects under the generation the prepared database registers, and refuses a prepared database that registers other blobs before writing', async () => {
    const f = fixture();
    try {
      await createRecoveryBundle(f.destination, f.adapter);
      const prepared = path.join(f.root, 'prepared.sqlite');
      fs.copyFileSync(path.join(f.destination, 'myco.sqlite'), prepared);
      const generation = crypto.randomUUID();
      const db = new Database(prepared);
      try { db.run('UPDATE blobs SET generation = ?', [generation]); } finally { db.close(); }
      const objects = new Map<string, string>();
      const target: RecoveryObjectDestination = {
        get: async (key) => objects.has(key) ? new Response(objects.get(key)!).body : null,
        put: async (key, body) => { objects.set(key, await body().text()); },
      };
      expect(await copyRecoveryObjects(f.destination, target, preparedObjectKeys(prepared))).toEqual({ copied: 2, reused: 0 });
      expect([...objects.keys()].sort()).toEqual([...f.bodies.keys()].map((logical) => `${logical}~${generation}`).sort());

      const other = new Database(prepared);
      try { other.run('UPDATE blobs SET size = size + 1 WHERE rowid = (SELECT MIN(rowid) FROM blobs)'); } finally { other.close(); }
      let writes = 0;
      const counting: RecoveryObjectDestination = { get: async () => null, put: async () => { writes += 1; } };
      await expect(copyRecoveryObjects(f.destination, counting, preparedObjectKeys(prepared))).rejects.toThrow('does not register');
      expect(writes).toBe(0);
    } finally { f.cleanup(); }
  });

  it('refuses different destination bytes and detects an acknowledged but corrupt upload', async () => {
    const f = fixture();
    try {
      await createRecoveryBundle(f.destination, f.adapter);
      let writes = 0;
      const occupied: RecoveryObjectDestination = {
        get: async () => new Response('unrelated bytes').body,
        put: async () => { writes++; },
      };
      await expect(copyRecoveryObjects(f.destination, occupied, preparedObjectKeys(path.join(f.destination, 'myco.sqlite')))).rejects.toThrow('different bytes');
      expect(writes).toBe(0);
      let substitute: string | null = null;
      const corrupt: RecoveryObjectDestination = {
        get: async () => substitute === null ? null : new Response(substitute).body,
        put: async (_, body) => { writes++; substitute = (await body().text()).toUpperCase(); },
      };
      await expect(copyRecoveryObjects(f.destination, corrupt, preparedObjectKeys(path.join(f.destination, 'myco.sqlite')))).rejects.toThrow('persisted verification');
      expect(writes).toBe(1);
    } finally { f.cleanup(); }
  });

  it('does not certify incomplete backup coverage or trust uncatalogued receipt paths', async () => {
    const f = fixture();
    try {
      const backup = addBackup(f, 'pinned', { recorded: false });
      f.bodies.set(backup.key, 'truncated');
      await expect(createRecoveryBundle(f.destination, f.adapter)).rejects.toThrow('unexpected size');
      expect(f.manifest().status).toBe('content');
      expect(f.manifest().backupObjects).toEqual([]);
      expect(fs.existsSync(path.join(f.destination, 'blobs', backup.key))).toBe(false);
      f.bodies.set(backup.key, backup.body);
      await createRecoveryBundle(f.destination, f.adapter);
      const saved = f.manifest();
      for (const backupObjects of [[], [{ ...saved.backupObjects[0], key: '../outside' }],
        [...saved.backupObjects, ...saved.backupObjects]]) {
        fs.writeFileSync(path.join(f.destination, 'recovery.json'), JSON.stringify({ ...saved, backupObjects }));
        await expect(createRecoveryBundle(f.destination, f.adapter)).rejects.toThrow('object coverage');
      }
    } finally { f.cleanup(); }
  });

  it('refuses a backup copy and receipt that agree with each other but not with the digest recorded at creation', async () => {
    const f = fixture();
    try {
      const backup = addBackup(f);
      await createRecoveryBundle(f.destination, f.adapter);
      const substitute = sameLengthSubstitute(backup.body);
      const file = path.join(f.destination, 'blobs', backup.key);
      fs.writeFileSync(file, substitute);
      const saved = f.manifest();
      saved.backupObjects = [{ key: backup.key, bytes: backup.bytes, sha256: digestOf(substitute) }];
      fs.writeFileSync(path.join(f.destination, 'recovery.json'), JSON.stringify(saved));
      f.bodies.clear();
      await expect(verifyRecoveryBundle(f.destination)).rejects.toThrow('recovery object coverage does not match its database');
      await expect(createRecoveryBundle(f.destination, f.adapter)).rejects.toThrow('recovery object coverage does not match its database');
      expect(fs.readFileSync(file, 'utf8')).toBe(substitute);
      expect(f.manifest()).toEqual(saved);
    } finally { f.cleanup(); }
  });

  it('refuses a legacy artifact missing a catalogued backup', async () => {
    const f = fixture();
    try {
      const backup = addBackup(f);
      await createRecoveryBundle(f.destination, f.adapter);
      const { backupObjects: _backupObjects, ...saved } = f.manifest();
      const legacy = { ...saved, format: 'myco-recovery/1' };
      fs.writeFileSync(path.join(f.destination, 'recovery.json'), JSON.stringify(legacy));
      fs.rmSync(path.join(f.destination, 'blobs', backup.key));
      f.bodies.clear();
      await expect(verifyRecoveryBundle(f.destination)).rejects.toThrow(backup.key);
      expect(f.manifest()).toEqual(legacy);
    } finally { f.cleanup(); }
  });

  it('refuses a redirected content directory without writing outside the artifact', async () => {
    if (process.platform === 'win32') return;
    const f = fixture();
    try {
      await expect(createRecoveryBundle(f.destination, { ...f.adapter, blob: async () => { throw new Error('offline'); } })).rejects.toThrow('offline');
      const external = path.join(f.root, 'external');
      fs.mkdirSync(external);
      const project = path.join(f.destination, 'blobs', 'proj_1');
      fs.rmSync(project, { recursive: true });
      fs.symlinkSync(external, project);
      await expect(createRecoveryBundle(f.destination, f.adapter)).rejects.toThrow('must not be a symlink');
      expect(fs.readdirSync(external)).toEqual([]);
    } finally { f.cleanup(); }
  });
  it('resumes the saved snapshot after an interrupted blob copy and reuses only verified bytes', async () => {
    const f = fixture();
    try {
      let calls = 0;
      await expect(createRecoveryBundle(f.destination, { ...f.adapter, blob: async (blob, workDir) => {
        if (++calls === 2) throw new Error('storage unavailable');
        return f.adapter.blob(blob, workDir);
      } })).rejects.toThrow('storage unavailable');
      expect(f.manifest().status).toBe('content');
      expect(f.snapshots()).toBe(1);
      f.source.sqlite.run('DELETE FROM blobs');
      const result = await createRecoveryBundle(f.destination, f.adapter);
      expect(result.status).toBe('complete');
      expect(result.snapshot?.blobCount).toBe(2);
      expect(f.snapshots()).toBe(1);
      expect(f.reads).toHaveLength(2);
      for (const [key, body] of f.bodies) expect(fs.readFileSync(path.join(f.destination, 'blobs', key), 'utf8')).toBe(body);
      const again = await createRecoveryBundle(f.destination, f.adapter);
      expect(again).toEqual(result);
      expect(f.reads).toHaveLength(2);
    } finally { f.cleanup(); }
  });

  it.each([116, SERVER_SCHEMA_VERSION])('records dangling event references in a schema %s recovery artifact without changing the snapshot', async version => {
    const f = fixture();
    const sqlite = version === SERVER_SCHEMA_VERSION ? f.source.sqlite : schemaSqlite({ through: version, foreignKeys: false });
    try {
      if (version !== SERVER_SCHEMA_VERSION) sqlite.exec(`INSERT INTO projects(project_id,name,created_at) VALUES('proj_1','project',1)`);
      for (const kind of ['plan', 'attachment', 'transcript.segment', 'tool.use']) sqlite.run(`INSERT INTO events
        (project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,blob_key,created_at,received_at)
        VALUES('proj_1',?,'s_probe','mt_fixture',?,'cli',json_object('blob',?),'hash',?,1,1)`, [kind, kind, 'a'.repeat(64), 'a'.repeat(64)]);
      const before = sqlite.query('SELECT event_id,payload,blob_key FROM events ORDER BY event_id').all();
      const lines: string[] = [];
      const manifest = await createRecoveryBundle(f.destination, { ...f.adapter, snapshot: async file => {
        sqlite.query('VACUUM INTO ?').run(file); return { configuration: {}, credentialsRequired: [] };
      } }, line => lines.push(line));
      expect(manifest.status).toBe('complete');
      expect(manifest.snapshot?.danglingEventBlobs?.some(row => row.kind === 'plan' && row.count === 1)).toBe(true);
      expect(lines.some(line => line.includes('retained event') && line.includes('missing'))).toBe(true);
      expect(f.manifest().snapshot.danglingEventBlobs).toEqual(manifest.snapshot?.danglingEventBlobs);
      expect((await verifyRecoveryBundle(f.destination)).status).toBe('complete');
      const snapshot = new Database(path.join(f.destination, 'myco.sqlite'), { readonly: true });
      try { expect(snapshot.query('SELECT event_id,payload,blob_key FROM events ORDER BY event_id').all()).toEqual(before); }
      finally { snapshot.close(); }
    } finally { if (sqlite !== f.source.sqlite) sqlite.close(); f.cleanup(); }
  });

  it('preserves unrelated files and refuses to resume a different Deployment into an owned artifact', async () => {
    const f = fixture();
    try {
      fs.mkdirSync(f.destination);
      const userFile = path.join(f.destination, 'keep.txt');
      fs.writeFileSync(userFile, 'user content');
      await expect(createRecoveryBundle(f.destination, f.adapter)).rejects.toThrow('unrelated files');
      expect(fs.readFileSync(userFile, 'utf8')).toBe('user content');
      expect(f.snapshots()).toBe(0);
      fs.rmSync(userFile);
      const completed = await createRecoveryBundle(f.destination, f.adapter);
      await expect(createRecoveryBundle(f.destination, { ...f.adapter, source: { target: 'local', locator: 'other' } }))
        .rejects.toThrow('another Deployment');
      expect(f.manifest()).toEqual(completed);
    } finally { f.cleanup(); }
  });

  it('refuses corrupted completed content without fetching or overwriting it', async () => {
    const f = fixture();
    try {
      await createRecoveryBundle(f.destination, f.adapter);
      const key = [...f.bodies.keys()][0]!;
      const file = path.join(f.destination, 'blobs', key);
      fs.writeFileSync(file, 'changed content');
      await expect(createRecoveryBundle(f.destination, f.adapter)).rejects.toThrow('completed recovery blob no longer matches');
      expect(fs.readFileSync(file, 'utf8')).toBe('changed content');
      expect(f.reads).toHaveLength(2);
    } finally { f.cleanup(); }
  });

  it('admits only one writer for a destination', async () => {
    const f = fixture();
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const first = createRecoveryBundle(f.destination, { ...f.adapter, snapshot: async (file, workDir) => {
      entered(); await hold; return f.adapter.snapshot(file, workDir);
    } });
    try {
      await ready;
      await expect(createRecoveryBundle(f.destination, f.adapter)).rejects.toThrow('another backup owns');
      release();
      expect((await first).status).toBe('complete');
    } finally { release(); await first; f.cleanup(); }
  });
});
