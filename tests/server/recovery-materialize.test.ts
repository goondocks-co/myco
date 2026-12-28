import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { materializeRecoveryStaging } from '@myco/server/recovery-materialize.js';
import { stagingFixture } from './helpers/recovery-staging.js';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import path from 'node:path';

describe('materializing a complete staging', () => {
  let f: ReturnType<typeof stagingFixture>;

  beforeAll(async () => { f = stagingFixture(); await f.materialize(); });
  afterAll(() => f.cleanup());

  it('refuses an overlapping destination', async () => {
    await expect(f.materialize(path.join(f.staging, 'inside'))).rejects.toThrow('must not overlap');
  });

  it('refuses a symlinked staging directory', async () => {
    const link = path.join(f.root, 'linked-staging');
    fs.symlinkSync(f.staging, link);
    await expect(materializeRecoveryStaging({ staging: link, destination: path.join(f.root, 'from-link') }))
      .rejects.toThrow('must be a directory, not a symlink');
  });

  it('refuses a staging for another Deployment', async () => {
    f.write({ ...f.manifest, source: { target: 'cloudflare', locator: 'other-account/other-database/other-bucket' } });
    try { await expect(f.materialize()).rejects.toThrow('belongs to another Deployment'); }
    finally { f.write(); }
  });
});

it('refuses altered staged SQL, an altered schema capture and schema drift', async () => {
  const f = stagingFixture();
  try {
    const sqlFile = path.join(f.staging, 'd1.sql');
    const held = fs.readFileSync(sqlFile, 'utf8');
    fs.writeFileSync(sqlFile, held.replace('Recovered 🌱 title', 'Tampered 🌱 title'));
    await expect(f.materialize(path.join(f.root, 'altered-sql'))).rejects.toThrow('SQL export does not match its recorded fingerprint');
    fs.writeFileSync(sqlFile, held);

    const schemaFile = path.join(f.staging, 'schema.json');
    const schema = JSON.parse(fs.readFileSync(schemaFile, 'utf8')) as Array<{ name: string; type: string; sql: string }>;
    const drifted = schema.map((row) => (row.name === 'sessions' && row.type === 'table' ? { ...row, sql: `${row.sql} -- drift` } : row));
    fs.writeFileSync(schemaFile, JSON.stringify(drifted));
    await expect(f.materialize(path.join(f.root, 'altered-schema'))).rejects.toThrow('schema capture does not match its recorded fingerprint');

    // A capture that disagrees with the export's own table definitions is drift, and the fingerprint follows it.
    f.write({ ...f.manifest, schema: f.fingerprint(schemaFile) });
    await expect(f.materialize(path.join(f.root, 'drifted'))).rejects.toThrow('exported database schema does not match its source');
    expect(fs.existsSync(path.join(f.root, 'drifted', 'myco.sqlite'))).toBe(false);
  } finally { f.cleanup(); }
});

it('refuses a missing object, an altered object and a mismatched inventory entry', async () => {
  const f = stagingFixture();
  try {
    const object = path.join(f.staging, 'objects', 'proj_1', f.blobDigest);
    const held = fs.readFileSync(object);
    fs.rmSync(object);
    await expect(f.materialize(path.join(f.root, 'missing-object'))).rejects.toThrow(`recovery staging is missing objects/proj_1/${f.blobDigest}`);
    fs.writeFileSync(object, new Uint8Array([9, 9, 9, 9, 9]));
    await expect(f.materialize(path.join(f.root, 'altered-object'))).rejects.toThrow(`object proj_1/${f.blobDigest} does not match its recorded fingerprint`);
    fs.writeFileSync(object, held);
    f.write({ ...f.manifest, objects: [{ key: `proj_1/${f.blobDigest}`, bytes: 4, sha256: f.blobDigest }, f.manifest.objects[1]!] });
    await expect(f.materialize(path.join(f.root, 'wrong-size'))).rejects.toThrow('different size than its snapshot');
    f.write({ ...f.manifest, objects: [{ key: `proj_1/${f.blobDigest}`, bytes: 5, sha256: 'a'.repeat(64) }, f.manifest.objects[1]!] });
    await expect(f.materialize(path.join(f.root, 'wrong-digest'))).rejects.toThrow('different digest than its snapshot');
    f.write({ ...f.manifest, objects: [f.manifest.objects[1]!] });
    await expect(f.materialize(path.join(f.root, 'missing-entry'))).rejects.toThrow('recovery object coverage does not match its database');
  } finally { f.cleanup(); }
});

const title = (artifact: string): string => {
  const db = new Database(path.join(artifact, 'myco.sqlite'), { readonly: true });
  try { return db.query<{ title: string }, []>("SELECT title FROM sessions WHERE session_id='s_materialize'").get()!.title; } finally { db.close(); }
};

it('refuses incomplete staging, unregistered objects and missing digests', async () => {
  const f = stagingFixture();
  try {
    f.write({ ...f.manifest, status: 'open', completedAt: undefined });
    await expect(f.materialize()).rejects.toThrow(/incomplete/);
    f.write({ ...f.manifest, objects: [...f.manifest.objects, { key: 'unrelated', sha256: 'a'.repeat(64), bytes: 123 }] });
    await expect(f.materialize()).rejects.toThrow(/unregistered/);
    f.write({ ...f.manifest, objects: [f.manifest.objects[0]!, { key: f.backupKey, bytes: f.backupBody.length }] });
    await expect(f.materialize()).rejects.toThrow();
    expect(fs.existsSync(path.join(f.destination, 'myco.sqlite'))).toBe(false);
  } finally { f.cleanup(); }
});

it('refuses a different snapshot of the same Deployment into a destination, and resumes an identical retry', async () => {
  const f = stagingFixture();
  try {
    expect((await f.materialize()).status).toBe('complete');
    expect((await f.materialize()).status).toBe('complete');
    expect(title(f.destination)).toBe('Recovered 🌱 title');

    const sql = path.join(f.staging, 'd1.sql');
    fs.writeFileSync(sql, fs.readFileSync(sql, 'utf8').replace('Recovered 🌱 title', 'Fresh new title'));
    f.write({ ...f.manifest, database: f.fingerprint(sql) });
    await expect(f.materialize()).rejects.toThrow('holds a different snapshot of this Deployment');
    expect(title(f.destination)).toBe('Recovered 🌱 title');

    // The same refusal protects a destination an interrupted materialization left behind.
    const second = stagingFixture();
    try {
      fs.mkdirSync(second.destination, { recursive: true });
      fs.writeFileSync(path.join(second.destination, 'recovery.json'), fs.readFileSync(path.join(f.destination, 'recovery.json')));
      await expect(second.materialize()).rejects.toThrow('holds a different snapshot of this Deployment');
    } finally { second.cleanup(); }
  } finally { f.cleanup(); }
});

it('binds the artifact to the configuration and inventory the staging recorded', async () => {
  const f = stagingFixture();
  try {
    expect((await f.materialize()).status).toBe('complete');
    for (const change of [
      (manifest: Record<string, unknown>) => ({ ...manifest, configuration: { accountId: 'other-account' } }),
      (manifest: Record<string, unknown>) => ({ ...manifest, credentialsRequired: ['OTHER_KEY'] }),
      (manifest: Record<string, unknown>) => ({ ...manifest, exportBookmark: 'a-later-bookmark' }),
    ]) {
      f.write(change(f.manifest as unknown as Record<string, unknown>));
      await expect(f.materialize()).rejects.toThrow('holds a different snapshot of this Deployment');
    }
  } finally { f.cleanup(); }
});

it('consumes only bytes it has held to a digest when the staging changes mid-materialization', async () => {
  const f = stagingFixture();
  try {
    const sql = path.join(f.staging, 'd1.sql');
    const manifest = await materializeRecoveryStaging({
      staging: f.staging,
      destination: f.destination,
      report: (line) => {
        if (line === 'Reconstructing the snapshot from the staged export') {
          fs.writeFileSync(sql, fs.readFileSync(sql, 'utf8').replace('Recovered 🌱 title', 'Changed after hash'));
        }
      },
    });
    expect(manifest.status).toBe('complete');
    expect(title(f.destination)).toBe('Recovered 🌱 title');
  } finally { f.cleanup(); }
});

it('refuses a staged path whose parent directory is a symlink, and a destination aliased through one', async () => {
  const f = stagingFixture();
  try {
    const objects = path.join(f.staging, 'objects', 'proj_1');
    const outside = path.join(f.root, 'outside');
    fs.renameSync(objects, outside);
    fs.symlinkSync(outside, objects);
    await expect(f.materialize()).rejects.toThrow('leaves the staging');
    fs.rmSync(objects);
    fs.renameSync(outside, objects);

    const alias = path.join(f.root, 'alias');
    fs.symlinkSync(f.staging, alias);
    await expect(materializeRecoveryStaging({ staging: f.staging, destination: path.join(alias, 'inside') }))
      .rejects.toThrow('must not overlap');
  } finally { f.cleanup(); }
});
