import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { removeWhenTestsEnd } from '../../support/remove-when-tests-end.js';
import { keepRunImage, runImage } from '../../helpers/run-image.js';
import { LATEST, restampCopy } from './schema-image.js';

/** The D1 half of the schema templates `schema-image.ts` describes: a copy of Miniflare's own D1 object file, opened through its real D1 path. */
export { RESTAMPED_CELLS, schemaSqlite } from './schema-image.js';

/** The schema steps a template replays, through `through`, each as one batch, as `wrangler d1 migrations apply` applies them. */
export async function replaySchema(db: RelationalStore, through = LATEST): Promise<void> {
  for (const step of SCHEMA_STEPS) if (step.version <= through) await db.batch(step.statements.map((sql) => db.prepare(sql)));
}

const D1_OBJECT_DIR = path.join('d1', 'miniflare-D1DatabaseObject');
const WORKER = 'export default { fetch() { return new Response(null); } }';
const COMPATIBILITY_DATE = '2026-08-01';

function objectFiles(root: string): string[] {
  const dir = path.join(root, D1_OBJECT_DIR);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.sqlite') && name !== 'metadata.sqlite') : [];
}

/** Opens D1 database `id` in a Miniflare persisting under `root`, runs `use`, and answers the object file Miniflare stored it in. */
async function persistD1(root: string, id: string, use: (db: RelationalStore) => Promise<void>): Promise<string> {
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: WORKER, compatibilityDate: COMPATIBILITY_DATE,
    d1Databases: { DB: id }, resourcePersistencePath: root }));
  try { await use(await mf.getD1Database('DB') as unknown as RelationalStore); }
  finally { await mf.dispose(); }
  const [file, ...others] = objectFiles(root);
  if (file === undefined || others.length > 0) throw new Error(`expected one D1 object file under ${root}, found ${objectFiles(root).length}`);
  return file;
}

/** Folds the write-ahead log into the database file, so the file alone is the database, after `change` if one is given. */
function checkpoint(file: string, change: (sqlite: Database) => void = () => {}): void {
  const sqlite = new Database(file);
  try {
    change(sqlite);
    sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { sqlite.close(); }
}

const d1Templates = new Map<number, Promise<Uint8Array>>();
const objectNames = new Map<string, Promise<string>>();

/** The D1 template's object file holding the schema through `through`, replayed once in this test run and kept in memory, as the native images are. */
function d1TemplateImage(through = LATEST): Promise<Uint8Array> {
  const kind = `d1-${COMPATIBILITY_DATE}-${through}`;
  if (!d1Templates.has(through)) d1Templates.set(through, (async () => {
    const kept = runImage(kind);
    if (kept !== null) return kept;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-schema-d1-'));
    try {
      const file = path.join(root, D1_OBJECT_DIR, await persistD1(root, 'myco-schema-template', (db) => replaySchema(db, through)));
      checkpoint(file);
      return keepRunImage(kind, fs.readFileSync(file));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  })());
  return d1Templates.get(through)!;
}

/**
 * The file names Miniflare stores these D1 database ids under, learnt by opening them once in one empty root.
 * A name already learnt is left as it is.
 */
async function learnObjectNames(ids: readonly string[]): Promise<void> {
  const missing = ids.filter((id) => !objectNames.has(id));
  if (missing.length === 0) return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-schema-d1-name-'));
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: WORKER, compatibilityDate: COMPATIBILITY_DATE,
    d1Databases: [...missing], resourcePersistencePath: root }));
  try {
    const seen = new Set(objectFiles(root));
    for (const id of missing) {
      await (await mf.getD1Database(id) as unknown as RelationalStore).prepare('SELECT 1').first();
      const created = objectFiles(root).filter((name) => !seen.has(name));
      for (const name of objectFiles(root)) seen.add(name);
      if (created.length !== 1) throw new Error(`expected one D1 object file for ${id}, found ${created.length}`);
      objectNames.set(id, Promise.resolve(created[0]!));
    }
  } finally {
    await mf.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The file name Miniflare stores D1 database `id` under, learnt by opening it once in an empty root. */
function objectName(id: string): Promise<string> {
  let name = objectNames.get(id);
  if (name === undefined) {
    name = (async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-schema-d1-name-'));
      try { return await persistD1(root, id, async (db) => { await db.prepare('SELECT 1').first(); }); }
      finally { fs.rmSync(root, { recursive: true, force: true }); }
    })();
    objectNames.set(id, name);
  }
  return name;
}

/**
 * A fresh Miniflare persistence root holding, for each D1 database id in `ids`, a private database with the current
 * schema, or the schema through `through`, and nothing else. Pass it as `resourcePersistencePath` with the same ids bound (a plain binding list binds
 * each name as its own id); the root is removed when the tests end.
 */
export async function schemaD1Root(ids: readonly string[] = ['DB'], through = LATEST): Promise<string> {
  const template = await d1TemplateImage(through);
  await learnObjectNames(ids);
  const root = removeWhenTestsEnd(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-schema-d1-copy-')));
  fs.mkdirSync(path.join(root, D1_OBJECT_DIR), { recursive: true });
  for (const id of ids) {
    const file = path.join(root, D1_OBJECT_DIR, await objectName(id));
    fs.writeFileSync(file, template);
    checkpoint(file, restampCopy);
  }
  return root;
}

/** Captures a standalone SQLite snapshot after a fixture runs against D1. */
export async function snapshotD1Fixture(file: string, use: (db: RelationalStore) => Promise<void>): Promise<void> {
  const root = await schemaD1Root();
  const name = await persistD1(root, 'DB', use);
  const sqlite = new Database(path.join(root, D1_OBJECT_DIR, name), { readonly: true });
  try { sqlite.query('VACUUM INTO ?').run(file); } finally { sqlite.close(); }
}

// Taken while the importing test file loads, so the one process of a run that replays it charges that to no test.
await d1TemplateImage();
