import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "../../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main, bootstrapDatabase, migrateOnly } from '@myco-server-worker/platform/bun/server-main.js';
import { THIN_LEARNING_STEPPING_STONE_REQUIRED } from '@myco-server-worker/db/thin-learning-admission.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { schemaSqlite } from '../helpers/schema-image.js';

const roots: string[] = [];
const scratch = () => {
  const root = mkdtempSync(join(tmpdir(), 'myco-bun-main-'));
  roots.push(root);
  return root;
};
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

const TOUCHED = [
  'MYCO_BIND',
  'MYCO_DATABASE', 'MYCO_BLOB_DIR', 'MYCO_PORT', 'MYCO_TRANSPORT',
  'MYCO_SOURCE_FROM', 'MYCO_TRUSTED_HEADER', 'MYCO_TRUSTED_HOPS',
  'SECRET_WRAP_KEY', 'SECRET_WRAP_KEY_FILE',
] as const;
const originalEnv = Object.fromEntries(TOUCHED.map(key => [key, process.env[key]]));
beforeEach(() => { for (const key of TOUCHED) delete process.env[key]; });
afterEach(() => {
  for (const key of TOUCHED) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

describe('migrateOnly', () => {
  it('refuses an absent mounted database before migration or serving can create it', async () => {
    const databasePath = join(scratch(), 'missing.sqlite');
    expect(() => migrateOnly(databasePath)).toThrow();
    expect(existsSync(databasePath)).toBe(false);
    const { createBunHandler } = await import('@myco-server-worker/entry/bun.js');
    await expect(createBunHandler({ databasePath, blobDir: join(scratch(), 'blobs') })).rejects.toThrow();
    expect(existsSync(databasePath)).toBe(false);
  });

  it('explicit bootstrap brings a fresh volume to a servable schema', () => {
    const path = join(scratch(), 'myco.sqlite');
    expect(bootstrapDatabase(path)).toBeGreaterThan(0);

    const sqlite = new Database(path);
    const tables = sqlite.query(
      `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`,
    ).all() as { name: string }[];
    sqlite.close();

    expect(tables.length).toBeGreaterThan(0);
    expect(tables.map((t) => t.name)).toContain('projects');
  });

  it('rolls a step that fails part-way back whole, and applies it once the fault is gone', () => {
    const path = join(scratch(), 'myco.sqlite');
    const source = volumeAt(path, SERVER_SCHEMA_VERSION - 1);
    source.exec(`INSERT INTO projects (project_id, name, created_at) VALUES ('proj_1', 'one', 0);
      INSERT INTO agents (id, name, source, enabled, created_at) VALUES ('agent_1', 'one', 'built-in', 1, 0);
      INSERT INTO agent_runs (project_id, id, agent_id, status, started_at) VALUES ('proj_1', 'run_1', 'agent_1', 'completed', 1)`);
    // The version is the last thing a step writes, so everything the step did has run when this refuses.
    source.exec(`CREATE TRIGGER fixture_fault BEFORE INSERT ON schema_meta WHEN NEW.key='version' BEGIN SELECT RAISE(ABORT,'fixture fault'); END`);
    const held = (sqlite: Database) => ({
      schema: sqlite.query('SELECT type,name,sql FROM sqlite_master ORDER BY name').all(),
      meta: sqlite.query('SELECT * FROM schema_meta ORDER BY key').all(),
      runs: sqlite.query('SELECT id, status FROM agent_runs').all(),
    });
    const before = held(source);
    source.close();

    expect(() => migrateOnly(path)).toThrow('fixture fault');
    const refused = new Database(path);
    expect(held(refused)).toEqual(before);
    refused.exec('DROP TRIGGER fixture_fault');
    refused.close();

    expect(migrateOnly(path)).toBe(1);
    const healed = new Database(path);
    expect(healed.query("SELECT value FROM schema_meta WHERE key='version'").get()).toEqual({ value: String(SERVER_SCHEMA_VERSION) });
    expect(healed.query('SELECT id, status FROM agent_runs').all()).toEqual(before.runs);
    expect(healed.query('PRAGMA foreign_key_check').all()).toEqual([]);
    healed.close();
  });

  it('refuses a volume older than this program can bring forward, and leaves it as it was', () => {
    const path = join(scratch(), 'myco.sqlite');
    volumeAt(path, STEPPING_STONE - 1).close();
    expect(() => migrateOnly(path)).toThrow(THIN_LEARNING_STEPPING_STONE_REQUIRED);
    const refused = new Database(path);
    expect(refused.query("SELECT value FROM schema_meta WHERE key='version'").get()).toEqual({ value: String(STEPPING_STONE - 1) });
    refused.close();
  });
});

/** The oldest schema this program brings forward; an older volume passes through an earlier release first. */
const STEPPING_STONE = 102;
const imageAt = (version: number): Uint8Array => {
  const sqlite = schemaSqlite({ through: version });
  try { return sqlite.serialize(); } finally { sqlite.close(); }
};
// Built while this file loads, which no test's time limit covers.
for (const version of [STEPPING_STONE - 1, SERVER_SCHEMA_VERSION - 1]) imageAt(version);

/** A volume as a bootstrap leaves it, from the run's shared image of the schema. */
const bootstrappedTemplate = join(scratch(), 'bootstrapped-template.sqlite');
writeFileSync(bootstrappedTemplate, imageAt(SERVER_SCHEMA_VERSION));
migrateOnly(bootstrappedTemplate);
const copyBootstrappedDatabase = (targetPath: string): void => copyFileSync(bootstrappedTemplate, targetPath);

/** A volume at `version`, open so a test can put rows in it. */
function volumeAt(path: string, version: number): Database {
  writeFileSync(path, imageAt(version));
  return new Database(path);
}

describe('startup refusals', () => {
  const volume = () => {
    const root = scratch();
    return { MYCO_DATABASE: join(root, 'myco.sqlite'), MYCO_BLOB_DIR: join(root, 'blobs') };
  };

  it('refuses a proxy source with no trusted header', async () => {
    Object.assign(process.env, volume(), { MYCO_SOURCE_FROM: 'proxy' });
    await expect(main()).rejects.toThrow(/MYCO_TRUSTED_HEADER/);
  });

  it('refuses a proxy source with zero trusted hops, which establishes no identity', async () => {
    Object.assign(process.env, volume(), {
      MYCO_SOURCE_FROM: 'proxy',
      MYCO_TRUSTED_HEADER: 'x-forwarded-for',
      MYCO_TRUSTED_HOPS: '0',
    });
    await expect(main()).rejects.toThrow(/MYCO_TRUSTED_HOPS/);
  });
});

describe('secrets arrive as files', () => {
  it('reads a value from the file its *_FILE variable names', async () => {
    const root = scratch();
    const secretPath = join(root, 'wrap_key');
    writeFileSync(secretPath, '  dGVzdC1rZXk=  \n');
    process.env.SECRET_WRAP_KEY_FILE = secretPath;
    process.env.MYCO_DATABASE = join(root, 'myco.sqlite');
    process.env.MYCO_BLOB_DIR = join(root, 'blobs');
    process.env.MYCO_PORT = '0';
    copyBootstrappedDatabase(process.env.MYCO_DATABASE);

    // A clean start proves the file is read and trimmed, not passed through
    // with its surrounding whitespace.
    const started = await main();
    expect(started?.port).toBeGreaterThan(0);
    await started?.stop();
  });

  it('refuses when *_FILE names a file it cannot read', async () => {
    const root = scratch();
    process.env.SECRET_WRAP_KEY_FILE = join(root, 'absent');
    process.env.MYCO_DATABASE = join(root, 'myco.sqlite');
    process.env.MYCO_BLOB_DIR = join(root, 'blobs');
    await expect(main()).rejects.toThrow(/SECRET_WRAP_KEY_FILE/);
  });
});

describe('bind mode', () => {
  it('refuses an unknown bind mode rather than defaulting to one', async () => {
    const root = scratch();
    Object.assign(process.env, {
      MYCO_DATABASE: join(root, 'myco.sqlite'),
      MYCO_BLOB_DIR: join(root, 'blobs'),
      MYCO_BIND: 'everywhere',
    });
    await expect(main()).rejects.toThrow(/MYCO_BIND/);
  });
});

it.each(['socket', 'proxy'] as const)('main binds embedding in process with %s source identity', async (sourceFrom) => {
  const root = scratch();
  const databasePath = join(root, 'myco.sqlite');
  copyBootstrappedDatabase(databasePath);
  const sqlite = new Database(databasePath);
  sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES('proj_1','fixture',1)");
  sqlite.run("INSERT INTO spores(project_id,id,agent_id,content,observation_type,created_at) VALUES('proj_1','memory','user','A durable decision','decision',1)");
  sqlite.close();
  Object.assign(process.env, { MYCO_DATABASE: databasePath, MYCO_BLOB_DIR: join(root, 'blobs'), MYCO_PORT: '0',
    MYCO_SOURCE_FROM: sourceFrom, ...(sourceFrom === 'proxy' ? { MYCO_TRUSTED_HEADER: 'x-forwarded-for' } : {}),
  });
  const server = await main();
  if (server === undefined) throw new Error('main did not start');
  try {
    server.env.origin = `http://127.0.0.1:${server.port}`;
    if (sourceFrom === 'proxy') {
      const external = await fetch(server.env.origin + '/runs/claim', { method: 'POST', body: '{}' });
      expect(external.status).toBe(503);
    }
    server.env.embeddingProvider = async () => ({ modelKey: 'fixture-model', embed: async () => [1, 0] });
    const { dispatchEmbeddingWork } = await import('@myco-server-worker/core/embedding/jobs.js');
    expect(await dispatchEmbeddingWork(server.env, Date.now())).toBe(1);
    const deadline = Date.now() + 5000;
    let status: unknown;
    while (Date.now() < deadline) {
      status = (await server.env.db.prepare('SELECT status FROM agent_runs').first())?.status;
      if (status === 'completed' || status === 'failed') break;
      await Bun.sleep(20);
    }
    expect(status).toBe('completed');
    expect((await server.env.db.prepare('SELECT COUNT(*) AS n FROM embedding_receipts WHERE ready=1').first())?.n).toBe(1);
  } finally { await server.stop(); }
});
