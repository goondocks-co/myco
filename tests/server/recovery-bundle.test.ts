import { describe, expect, it, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { backupSnapshot, createBackup } from '@myco-server-worker/core/backup.js';
import { acceptUploadedRestore, advanceRestore, stopRestore } from '@myco-server-worker/core/restore-job.js';
import { drainObjectReleases } from '@myco-server-worker/core/object-release.js';
import { restoreUploadFailed } from '@myco-server-worker/db/recovery/restore-jobs.js';
import { acquireRecoveryHold, releaseRecoveryHold } from '@myco-server-worker/db/recovery/holds.js';
import { pruneWorkerContacts, recordWorkerContact, WORKER_CONTACT_RETENTION_MS } from '@myco-server-worker/core/worker-contacts.js';
import { tombstoneSession } from '@myco-server-worker/core/tombstones.js';
import { advanceSessionDeletions, deletionProgress } from '@myco-server-worker/db/sessions/deletion.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import {
  copyRecoveryBundle, copyRecoveryObjects, createRecoveryBundle, preparedObjectKeys, RECOVERY_OBJECT_COPY_CONCURRENCY, RECOVERY_OBJECT_PROGRESS_INTERVAL_MS, RECOVERY_RETRY, snapshotObjectFacts, verifyRecoveryBundle,
  type RecoveryAdapter, type RecoveryObjectDestination, type RecoveryRetryPolicy,
} from '@myco/server/recovery-bundle.js';
import { sqliteEnv } from '../myco-server/helpers/fixtures.js';
import { legacyBlob, migrateAndSeed } from '../myco-server/helpers/d1.js';
import { schemaSqlite } from '../myco-server/helpers/schema-template.js';
import { artifactOf, NOW, OWNER } from '../myco-server/helpers/restore-job.js';
import { issueMemberToken } from '../myco-server/helpers/member-token.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { bootstrapOwnership } from '@myco-server-worker/db/identity/ownership.js';
import { idleAt, seedLegacyPack, sessionPackFixture } from '../myco-server/helpers/session-pack.js';
import { ObjectReadError } from '@myco/server/object-read.js';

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
  it('carries the exact upload of a restore that has started applying rows', async () => {
    const f = fixture();
    try {
      const text = await artifactOf(10);
      await bootstrapOwnership(f.source.db, OWNER, OWNER, '0', NOW);
      const job = await acceptUploadedRestore(f.source.serverEnv, text, { allowForeignLineage: true, memberId: OWNER, now: NOW });
      expect(job.state).toBe('running');
      const pass = await advanceRestore(f.source.serverEnv, NOW, 1);
      expect(pass.more).toBe(true);
      expect(pass.walked).toBeGreaterThan(0);
      const key = [...f.source.bucket.objects.keys()][0]!;
      const hold = 'fixture-recovery-hold';
      expect(await acquireRecoveryHold(f.source.db, hold, NOW)).toBe(true);
      await createRecoveryBundle(f.destination, {
        ...f.adapter,
        snapshot: async (file, workDir) => {
          const captured = await f.adapter.snapshot(file, workDir);
          expect(await stopRestore(f.source.serverEnv, job.id, NOW + 1)).toMatchObject({ stopped: { state: 'failed' } });
          await drainObjectReleases(f.source.serverEnv, NOW + 2);
          return captured;
        },
        blob: async (object, workDir) => {
          if (object.key !== key) return f.adapter.blob(object, workDir);
          const held = await f.source.bucket.get(key);
          if (held === null) throw new Error('snapshot restore upload was released before it could be copied');
          return held.body;
        },
      });
      const file = path.join(f.destination, 'blobs', key);
      expect(fs.readFileSync(file, 'utf8')).toBe(text);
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
      await expect(createRecoveryBundle(path.join(f.root, 'running-upload'), { ...f.adapter, snapshot, blob: missing }))
        .rejects.toThrow(key);
      const accepted = await createRecoveryBundle(path.join(f.root, 'failed-upload'), {
        ...f.adapter, snapshot, blob: missing, restoreFailed: key => restoreUploadFailed(f.source.db, key),
      });
      expect(accepted).toMatchObject({ status: 'complete', uncopiedObjects: [{ key, reason: 'restore_ended' }] });
    } finally { f.cleanup(); }
  });

  it('carries an expired worker contact after its export has replaced the live row', async () => {
    const f = fixture();
    try {
      await ensureMember(f.source.db, OWNER, NOW, 'admin', OWNER);
      const { tokenId } = await issueMemberToken(f.source.db, { memberId: OWNER, machineId: 'fixture' }, NOW);
      expect(await recordWorkerContact(f.source.db, {
        credentialId: tokenId, machineId: 'fixture', reason: 'no_work', now: NOW - WORKER_CONTACT_RETENTION_MS - 1,
      })).toBe(true);
      expect(await pruneWorkerContacts(f.source.serverEnv, NOW, WORKER_CONTACT_RETENTION_MS, 1)).toBe(1);
      const [[key, object]] = [...f.source.bucket.objects];
      const text = new TextDecoder().decode(object.bytes);
      f.bodies.set(key, text);
      await createRecoveryBundle(f.destination, f.adapter);
      const file = path.join(f.destination, 'blobs', key);
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.readFileSync(file, 'utf8')).toBe(text);
      fs.unlinkSync(file);
      await expect(verifyRecoveryBundle(f.destination)).rejects.toThrow(key);

      const { uncopiedObjects: _newReceipt, ...legacy } = f.manifest();
      legacy.backupObjects = [];
      fs.writeFileSync(path.join(f.destination, 'recovery.json'), JSON.stringify(legacy));
      const copied = await copyRecoveryBundle(f.destination, path.join(f.root, 'legacy-copy'));
      expect(copied).toMatchObject({ uncopiedObjects: [{ key, reason: 'legacy_unrecorded' }] });

      const missing = path.join(f.root, 'missing-export');
      const reports: string[] = [];
      await createRecoveryBundle(missing, { ...f.adapter, blob: (object, into) =>
        object.key === key ? Promise.resolve(null) : f.adapter.blob(object, into) });
      expect(await verifyRecoveryBundle(missing, line => reports.push(line))).toMatchObject({
        status: 'complete', uncopiedObjects: [{ key, reason: 'source_missing' }],
      });
      expect(reports).toContainEqual(expect.stringContaining(key));
    } finally { f.cleanup(); }
  });
  it('reports a missing pack proof during recovery and omits the pack from portable backup', async () => {
    const f = fixture();
    const logged = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const packs = await sessionPackFixture(f.source.db, 'proj_1');
      const { env, key } = packs;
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

      const artifact = await backupSnapshot(env.db, env.blobs, { producer: 'recovery-pack-test', now: idleAt + 3 });
      expect(artifact.header.counts).toMatchObject({ sessions: 1, session_packs: 0, session_pack_parts: 0 });
      expect(new TextDecoder().decode(artifact.bytes)).not.toContain('"source_kind":"session-pack"');
      expect(logged.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
        kind: 'session_pack_backup_skipped', project: key.project_id, session: key.session_id, pack: pack.pack_id, check: 'registered_proof',
      });
      expect(f.source.sqlite.query('SELECT stale,stale_reason FROM session_packs').get()).toEqual({ stale: 1, stale_reason: 'mismatch' });
    } finally { logged.mockRestore(); f.cleanup(); }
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

  it('accepts a schema-99 snapshot with no view reference tables', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-recovery-'));
    const source = schemaSqlite({ through: 99, foreignKeys: false });
    try {
      expect(source.query("SELECT value FROM schema_meta WHERE key='version'").get()).toEqual({ value: '99' });
      const result = await createRecoveryBundle(path.join(root, 'backup'), {
        source: { target: 'local', locator: 'schema99' },
        snapshot: async file => {
          source.query('VACUUM INTO ?').run(file);
          return { configuration: { port: 8787 }, credentialsRequired: ['SECRET_WRAP_KEY'] };
        },
        blob: async () => { throw new Error('empty snapshot holds no blobs'); },
      });
      expect(result.status).toBe('complete');
    } finally { source.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });

  it.each(['attachments','registered_content_proofs'])('requires reference table %s in a current-schema snapshot', async table => {
    const f = fixture();
    try {
      f.source.sqlite.exec(`DROP TABLE ${table}`);
      await expect(createRecoveryBundle(f.destination, f.adapter)).rejects.toThrow(`recovery database is missing reference table ${table}`);
    } finally { f.cleanup(); }
  });

  it('resumes verified object transfers after an interrupted upload, including pinned backups', async () => {
    const f = fixture();
    try {
      addBackup(f);
      await createRecoveryBundle(f.destination, f.adapter);
      const original = fs.readFileSync(path.join(f.destination, 'myco.sqlite'));
      const objects = new Map<string, string>();
      let fail = true;
      const target: RecoveryObjectDestination = {
        get: async (key) => objects.has(key) ? new Response(objects.get(key)!).body : null,
        put: async (key, body) => {
          if (fail && objects.size === 1) throw new Error('upload interrupted');
          objects.set(key, await body().text());
        },
      };
      await expect(copyRecoveryObjects(f.destination, target, preparedObjectKeys(path.join(f.destination, 'myco.sqlite')))).rejects.toThrow('upload interrupted');
      expect(objects.size).toBe(1);
      fail = false;
      expect(await copyRecoveryObjects(f.destination, target, preparedObjectKeys(path.join(f.destination, 'myco.sqlite')))).toEqual({ copied: 2, reused: 1 });
      expect(await copyRecoveryObjects(f.destination, target, preparedObjectKeys(path.join(f.destination, 'myco.sqlite')))).toEqual({ copied: 0, reused: 3 });
      expect(objects).toEqual(f.bodies);
      expect(fs.readFileSync(path.join(f.destination, 'myco.sqlite'))).toEqual(original);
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
      const corrupt: RecoveryObjectDestination = {
        get: async () => writes === 0 ? null : new Response('wrong').body,
        put: async () => { writes++; },
      };
      await expect(copyRecoveryObjects(f.destination, corrupt, preparedObjectKeys(path.join(f.destination, 'myco.sqlite')))).rejects.toThrow('persisted verification');
      expect(writes).toBe(1);
    } finally { f.cleanup(); }
  });

  it('counts verified concurrent restores and reports time-based progress before the batch finishes', async () => {
    const f = fixture();
    try {
      addBackup(f);
      await createRecoveryBundle(f.destination, f.adapter);
      const objects = new Map([...f.bodies].slice(0, 1));
      const reports: string[] = [];
      let now = 0;
      let replyLost = false;
      const target: RecoveryObjectDestination = {
        copyConcurrency: 2,
        get: async key => objects.has(key) ? new Response(objects.get(key)!).body : null,
        put: async (key, body) => {
          objects.set(key, await body().text());
          now += RECOVERY_OBJECT_PROGRESS_INTERVAL_MS;
          if (!replyLost) {
            replyLost = true;
            throw new ObjectReadError('upload reply lost', { transient: true });
          }
        },
      };
      const result = await copyRecoveryObjects(f.destination, target, preparedObjectKeys(path.join(f.destination, 'myco.sqlite')),
        line => { if (line.startsWith('Copying stored object')) reports.push(line); },
        { progressNow: () => now, retry: { ...RECOVERY_RETRY, objectReads: { attempts: 2, backoffMs: [] } } });
      expect(result).toEqual({ copied: 2, reused: 1 });
      expect(objects).toEqual(f.bodies);
      expect(reports).toEqual(['Copying stored object 0 of 3', 'Copying stored object 2 of 3', 'Copying stored object 3 of 3']);
    } finally { f.cleanup(); }
  });

  it('copies exact snapshot evidence and refuses changed source metadata on a repeat copy', async () => {
    const f = fixture();
    try {
      addBackup(f);
      const source = await createRecoveryBundle(f.destination, f.adapter);
      const destination = path.join(f.root, 'recovered');
      const copied = await copyRecoveryBundle(f.destination, destination);
      expect(copied.snapshot).toEqual(source.snapshot);
      expect(copied.format).toBe('myco-recovery/2');
      expect(fs.readFileSync(path.join(destination, 'myco.sqlite'))).toEqual(fs.readFileSync(path.join(f.destination, 'myco.sqlite')));
      const changed = f.manifest();
      changed.snapshot.configuration.port = 9000;
      fs.writeFileSync(path.join(f.destination, 'recovery.json'), JSON.stringify(changed));
      await expect(copyRecoveryBundle(f.destination, destination)).rejects.toThrow('different source snapshot');
      expect(JSON.parse(fs.readFileSync(path.join(destination, 'recovery.json'), 'utf8'))).toEqual(copied);
    } finally { f.cleanup(); }
  });

  it('bounds catalogued copies, drains active work on failure, and resumes from verified receipts', async () => {
    const f = fixture();
    try {
      const first = addBackup(f, 'first', { recorded: false });
      const second = addBackup(f, 'second');
      for (let index = 0; index < 8; index += 1) addBackup(f, `tail_${index}`);
      const started: string[] = [];
      let active = 0;
      let peak = 0;
      const adapter: RecoveryAdapter = { ...f.adapter, blob: async (blob, workDir) => {
        if (!blob.key.startsWith('backups/')) return f.adapter.blob(blob, workDir);
        started.push(blob.key);
        peak = Math.max(peak, ++active);
        try {
          if (blob.key === second.key) throw new Error('backup source unavailable');
          return await f.adapter.blob(blob, workDir);
        } finally { active -= 1; }
      } };
      await expect(createRecoveryBundle(f.destination, adapter))
        .rejects.toThrow(`recovery object ${second.key} was not stored: backup source unavailable`);
      expect(peak).toBeGreaterThan(1);
      expect(started.length).toBeLessThanOrEqual(RECOVERY_OBJECT_COPY_CONCURRENCY);
      expect(active).toBe(0);
      expect(f.manifest().status).toBe('content');
      expect(f.manifest().backupObjects).toContainEqual({ key: first.key, bytes: first.bytes, sha256: digestOf(first.body) });
      expect(fs.existsSync(path.join(f.destination, 'blobs', second.key))).toBe(false);
      f.bodies.delete(first.key);
      const reports: string[] = [];
      let elapsed = 0;
      const result = await createRecoveryBundle(f.destination, { ...f.adapter, progressNow: () => elapsed, blob: async (blob, workDir) => {
        if (blob.key === second.key) {
          expect(reports).toContain('Copying catalogued backup 0 of 10');
          elapsed = RECOVERY_OBJECT_PROGRESS_INTERVAL_MS;
        }
        return f.adapter.blob(blob, workDir);
      } }, line => reports.push(line));
      expect(result.status).toBe('complete');
      const progress = reports.filter(line => line.startsWith('Copying catalogued backup'));
      expect(progress).toEqual(['Copying catalogued backup 0 of 10', expect.stringMatching(/Copying catalogued backup [1-9] of 10/),
        'Copying catalogued backup 10 of 10']);
      expect(f.snapshots()).toBe(1);
      expect(f.reads.filter((key) => key === first.key)).toHaveLength(1);
      expect(fs.readFileSync(path.join(f.destination, 'blobs', first.key), 'utf8')).toBe(first.body);
      f.bodies.clear();
      expect(await createRecoveryBundle(f.destination, f.adapter)).toEqual(result);
      const file = path.join(f.destination, 'blobs', second.key);
      fs.writeFileSync(file, second.body.replace('lineage', 'changed'));
      await expect(createRecoveryBundle(f.destination, f.adapter)).rejects.toThrow('completed recovery blob no longer matches');
      expect(fs.readFileSync(file, 'utf8')).toContain('changed');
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

  it('refuses a same-length substitute for a catalogued backup with a recorded digest and keeps the last complete artifact usable', async () => {
    const f = fixture();
    try {
      const backup = addBackup(f);
      const lastGood = await createRecoveryBundle(f.destination, f.adapter);
      const substitute = sameLengthSubstitute(backup.body);
      expect(Buffer.byteLength(substitute)).toBe(backup.bytes);
      f.bodies.set(backup.key, substitute);
      const next = path.join(f.root, 'next');
      await expect(createRecoveryBundle(next, f.adapter)).rejects.toThrow(`recovery object ${backup.key} was not stored: stored bytes do not match the declared sha256 digest`);
      const attempted = JSON.parse(fs.readFileSync(path.join(next, 'recovery.json'), 'utf8'));
      expect(attempted.status).toBe('content');
      expect(attempted.backupObjects).toEqual([]);
      expect(fs.readdirSync(path.join(next, 'blobs', 'backups'))).toEqual([]);
      expect(await verifyRecoveryBundle(f.destination)).toEqual(lastGood);
      expect(fs.readFileSync(path.join(f.destination, 'blobs', backup.key), 'utf8')).toBe(backup.body);
      f.bodies.set(backup.key, backup.body);
      expect(await createRecoveryBundle(next, f.adapter)).toMatchObject({
        status: 'complete', backupObjects: [{ key: backup.key, bytes: backup.bytes, sha256: digestOf(backup.body) }],
      });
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

  it('carries a backup the server wrote through recovery under the digest recorded at its creation', async () => {
    const f = fixture();
    try {
      const written = await createBackup(f.source.db, f.source.bucket, { producer: 'mem_fixture', now: 2 });
      const adapter: RecoveryAdapter = { ...f.adapter, blob: async (object, workDir) => {
        if (object.key !== written.key) return f.adapter.blob(object, workDir);
        return (await f.source.bucket.get(written.key))!.body;
      } };
      const result = await createRecoveryBundle(f.destination, adapter);
      expect(result).toMatchObject({ status: 'complete', backupObjects: [{ key: written.key, bytes: written.size_bytes, sha256: written.sha256 }] });
      expect(createHash('sha256').update(fs.readFileSync(path.join(f.destination, 'blobs', written.key))).digest('hex')).toBe(written.sha256!);
      const copied = await copyRecoveryBundle(f.destination, path.join(f.root, 'copied'));
      expect(copied).toMatchObject({ status: 'complete', backupObjects: [{ key: written.key, sha256: written.sha256 }] });
    } finally { f.cleanup(); }
  });

  it('keeps a catalogued backup with no recorded digest recoverable by size and reports that no creation digest exists', async () => {
    const f = fixture();
    try {
      const backup = addBackup(f, 'legacy', { recorded: false });
      const reports: string[] = [];
      const result = await createRecoveryBundle(f.destination, f.adapter, (line) => reports.push(line));
      expect(result).toMatchObject({ status: 'complete', backupObjects: [{ key: backup.key, bytes: backup.bytes, sha256: digestOf(backup.body) }] });
      expect(reports).toContain('1 catalogued backup object has no digest recorded at creation; its copy is checked by size only');
      const snapshot = new Database(path.join(f.destination, 'myco.sqlite'), { readonly: true });
      try { expect(snapshot.query('SELECT sha256 FROM backups').all()).toEqual([{ sha256: null }]); } finally { snapshot.close(); }
      expect(f.source.sqlite.query('SELECT sha256 FROM backups').all()).toEqual([{ sha256: null }]);
      expect(await verifyRecoveryBundle(f.destination)).toEqual(result);
    } finally { f.cleanup(); }
  });

  it('reads a snapshot whose schema predates recorded backup digests', async () => {
    const f = fixture();
    try {
      const backup = addBackup(f, 'legacy', { recorded: false });
      const adapter: RecoveryAdapter = { ...f.adapter, snapshot: async (file, workDir) => {
        const captured = await f.adapter.snapshot(file, workDir);
        const older = new Database(file);
        try {
          older.exec('ALTER TABLE backups DROP COLUMN sha256');
          older.exec("UPDATE schema_meta SET value = '40' WHERE key = 'version'");
        } finally { older.close(); }
        return captured;
      } };
      const result = await createRecoveryBundle(f.destination, adapter);
      expect(result).toMatchObject({ status: 'complete', snapshot: { schemaVersion: 40 }, backupObjects: [{ key: backup.key, bytes: backup.bytes }] });
      expect(await verifyRecoveryBundle(f.destination)).toEqual(result);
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

  /** The production attempt bounds with no waits between attempts. */
  const immediate: RecoveryRetryPolicy = {
    objectReads: { ...RECOVERY_RETRY.objectReads, backoffMs: [0] }, holdReads: { ...RECOVERY_RETRY.holdReads, backoffMs: [0] },
    holdRounds: { ...RECOVERY_RETRY.holdRounds, backoffMs: [0] }, snapshots: { ...RECOVERY_RETRY.snapshots, backoffMs: [0] },
  };
  const reset = () => Object.assign(new Error('The socket connection was closed unexpectedly.'), { code: 'ECONNRESET' });

  it('retries a transient read in the copy loop every source adapter shares, and keeps only whole objects', async () => {
    const f = fixture();
    try {
      const [first, second] = [...f.bodies.keys()];
      const attempts = new Map<string, number>();
      const reports: string[] = [];
      const result = await createRecoveryBundle(f.destination, { ...f.adapter, blob: async (blob, workDir) => {
        const attempt = (attempts.get(blob.key) ?? 0) + 1;
        attempts.set(blob.key, attempt);
        // The first object's source refuses the connection once; the second loses it halfway through the body once.
        if (blob.key === first && attempt === 1) throw reset();
        if (blob.key === second && attempt === 1) {
          const body = f.bodies.get(blob.key)!;
          return new ReadableStream<Uint8Array>({
            start(controller) { controller.enqueue(new TextEncoder().encode(body.slice(0, 4))); },
            pull(controller) { controller.error(reset()); },
          });
        }
        return f.adapter.blob(blob, workDir);
      } }, (line) => reports.push(line), immediate);
      expect(result.status).toBe('complete');
      expect(Object.fromEntries(attempts)).toEqual({ [first!]: 2, [second!]: 2 });
      expect(reports.filter((line) => line.startsWith('Reading '))).toHaveLength(2);
      for (const [key, body] of f.bodies) expect(fs.readFileSync(path.join(f.destination, 'blobs', key), 'utf8')).toBe(body);
      expect((await verifyRecoveryBundle(f.destination)).status).toBe('complete');
    } finally { f.cleanup(); }
  });

  it('does not retry a digest mismatch or an unclassified failure', async () => {
    const f = fixture();
    try {
      const reads: string[] = [];
      const corrupt = createRecoveryBundle(f.destination, { ...f.adapter, blob: async blob => {
        reads.push(blob.key);
        return new Response('wrong bytes').body!;
      } }, () => {}, immediate);
      await expect(corrupt).rejects.toThrow(/was not stored: stored bytes do not match the declared sha256 digest$/);
      expect(reads).toEqual([...new Set(reads)]);
      expect(f.manifest().status).toBe('content');
      for (const key of f.bodies.keys()) expect(fs.existsSync(path.join(f.destination, 'blobs', key))).toBe(false);
      reads.length = 0;
      const faulty = createRecoveryBundle(f.destination, { ...f.adapter, blob: async blob => {
        reads.push(blob.key);
        throw new Error('volume unreadable');
      } }, () => {}, immediate);
      await expect(faulty).rejects.toThrow(/was not stored: volume unreadable$/);
      expect(reads).toEqual([...new Set(reads)]);
      expect(fs.readdirSync(path.join(f.destination, 'blobs'), { recursive: true }).filter((name) => String(name).includes('.partial'))).toEqual([]);
      expect((await createRecoveryBundle(f.destination, f.adapter)).status).toBe('complete');
      expect(f.snapshots()).toBe(1);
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
