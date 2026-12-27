import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { LEDGER_ENABLED_AT } from '@myco-server-worker/db/schema-v95.js';
import { GUARD_ENABLED_AT } from '@myco-server-worker/db/schema-v101.js';
import { SERVED_PROMPTS_COUNTED_FROM } from '@myco-server-worker/db/runs/served-prompts.js';
import { DEPLOYMENT_ID_KEY } from './d1.js';

/**
 * Databases holding the current schema, copied from a template each test run builds once.
 *
 * Replaying every schema step costs seconds per database, so a test that only needs the current schema gets a private
 * copy of a database that replayed them once: a deserialized image on native SQLite, and a copy of Miniflare's own D1
 * object file on D1, which Miniflare then opens through its real D1 path. The first process of a run to need a template
 * builds it and leaves it in the run's temp root for the run's later processes, under a name drawn from the
 * `SCHEMA_STEPS` it replayed, so a changed schema is a new template. Tests about migrations replay the steps they test
 * instead.
 *
 * A replay leaves exactly four values that depend on when and where it ran: the Deployment's random id, the instants
 * the run ledger and its guard were enabled, and the instant the object store walk arms itself. Every copy draws those
 * again, with the expressions the steps use, so a copy is the database a replay at that instant would leave.
 * `schema-template.test.ts` compares copies with full replays on both stores.
 */

/** The cells a replay stamps from the clock or at random, drawn again on every copy as the steps draw them. */
export const RESTAMPED_CELLS = [
  { table: 'schema_meta', key: DEPLOYMENT_ID_KEY },
  { table: 'schema_meta', key: LEDGER_ENABLED_AT },
  { table: 'schema_meta', key: GUARD_ENABLED_AT },
  { table: 'schema_meta', key: SERVED_PROMPTS_COUNTED_FROM },
  { table: 'object_store_reconciliation', column: 'armed_at' },
] as const;

const NOW_MS = `CAST(CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS TEXT)`;
const RESTAMP_SQL = [
  `UPDATE schema_meta SET value = lower(hex(randomblob(16))) WHERE key = '${DEPLOYMENT_ID_KEY}'`,
  `UPDATE schema_meta SET value = ${NOW_MS} WHERE key IN ('${LEDGER_ENABLED_AT}', '${GUARD_ENABLED_AT}', '${SERVED_PROMPTS_COUNTED_FROM}')`,
  `UPDATE object_store_reconciliation SET armed_at = (CAST(strftime('%s','now') AS INTEGER) + 1) * 1000 WHERE slot = 1`,
];

export const LATEST = SCHEMA_STEPS.at(-1)!.version;

/** Names the schema the templates hold: the same steps give the same name in every process of a run. */
const SCHEMA_KEY = createHash('sha256').update(JSON.stringify(SCHEMA_STEPS.map((step) => [step.version, step.statements]))).digest('hex').slice(0, 16);

const runImagePath = (kind: string): string | null =>
  process.env.MYCO_TEST_RUN_ROOT ? path.join(process.env.MYCO_TEST_RUN_ROOT, `myco-schema-${kind}-${SCHEMA_KEY}.sqlite`) : null;

/** A template image an earlier process of this test run left in the run's temp root, or null. The root goes when the run ends. */
export function runImage(kind: string): Uint8Array | null {
  const file = runImagePath(kind);
  try { return file === null ? null : fs.readFileSync(file); } catch { return null; }
}

/** Leaves a built template image for the later processes of this run, whole or not at all. */
export function keepRunImage(kind: string, image: Uint8Array): Uint8Array {
  const file = runImagePath(kind);
  if (file === null) return image;
  const partial = `${file}.${process.pid}.partial`;
  try { fs.writeFileSync(partial, image); fs.renameSync(partial, file); } catch { fs.rmSync(partial, { force: true }); }
  return image;
}

const versionImages = new Map<number, Uint8Array>();

/** Applies schema steps after `from` through `through`, each step in one transaction, as the store's batch applies it. */
function applySteps(sqlite: Database, from: number, through: number): void {
  const apply = sqlite.transaction((statements: readonly string[]) => { for (const sql of statements) sqlite.exec(sql); });
  for (const step of SCHEMA_STEPS) if (step.version > from && step.version <= through) apply(step.statements);
}

/** The serialized schema at `through`, built once and continued from the nearest lower version already built. */
function imageThrough(through: number): Uint8Array {
  const cached = versionImages.get(through) ?? runImage(`native-${through}`);
  if (cached) return versionImages.set(through, cached).get(through)!;
  let from = 0;
  let base: Uint8Array | undefined;
  for (const [version, image] of versionImages) if (version < through && version > from) { from = version; base = image; }
  const sqlite = base === undefined ? new Database(':memory:') : Database.deserialize(base);
  try {
    sqlite.exec('PRAGMA foreign_keys = ON');
    applySteps(sqlite, from, through);
    const image = keepRunImage(`native-${through}`, sqlite.serialize());
    versionImages.set(through, image);
    return image;
  } finally { sqlite.close(); }
}

/**
 * Restamp the clock and random cells this database actually has. Older versions lack the later tables and keys.
 * Learning pause and resume rows, where present, take the unixepoch milliseconds those inserts use.
 */
export function restampCopy(sqlite: Database): void {
  const names = new Set((sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name));
  if (names.has('schema_meta')) {
    sqlite.exec(RESTAMP_SQL[0]!);
    sqlite.exec(RESTAMP_SQL[1]!);
    sqlite.exec(`UPDATE schema_meta SET value = CAST(unixepoch()*1000 AS TEXT) WHERE key IN ('learning_paused_at', 'learning_resumed_at')`);
  }
  if (names.has('object_store_reconciliation')) sqlite.exec(RESTAMP_SQL[2]!);
}

/**
 * A private in-memory database holding the current schema, or the schema through `through`, and nothing else.
 * Each version is built once in this test run. Foreign key enforcement is a setting of the connection, not the file:
 * it is on unless `foreignKeys` is false, for a test that opened a bare connection.
 */
export function schemaSqlite(options: { foreignKeys?: boolean; through?: number } = {}): Database {
  const sqlite = Database.deserialize(imageThrough(Math.min(options.through ?? LATEST, LATEST)));
  if (options.foreignKeys !== false) sqlite.exec('PRAGMA foreign_keys = ON');
  restampCopy(sqlite);
  return sqlite;
}

/** A copy of a database that stands at schema `from`, brought to the current schema with its rows. */
export function migratedCopy(source: Database, from: number): Database {
  const sqlite = Database.deserialize(source.serialize());
  applySteps(sqlite, from, LATEST);
  return sqlite;
}

imageThrough(LATEST); // Taken while the importing test file loads, which no test's time limit covers.
