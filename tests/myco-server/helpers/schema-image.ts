import { Database } from 'bun:sqlite';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { LEDGER_ENABLED_AT } from '@myco-server-worker/db/schema-v95.js';
import { GUARD_ENABLED_AT } from '@myco-server-worker/db/schema-v101.js';
import { SERVED_PROMPTS_COUNTED_FROM } from '@myco-server-worker/db/runs/served-prompts.js';
import { keepRunImage, runImage } from '../../helpers/run-image.js';
import { DEPLOYMENT_ID_KEY } from './d1.js';

/**
 * Databases holding the current schema, copied from a template each test run builds once.
 *
 * Replaying every schema step costs seconds per database, so a test that only needs the current schema gets a private
 * copy of a database that replayed them once: a deserialized image on native SQLite, and the same image as Miniflare's
 * own D1 object file on D1, which Miniflare then opens through its real D1 path. The run's later processes copy the template the
 * first one built (`tests/helpers/run-image.ts`). Tests about migrations replay the steps they test instead.
 *
 * A replay leaves exactly four values that depend on when and where it ran: the Deployment's random id, the instants
 * the run ledger and its guard were enabled, and the instant the object store walk arms itself. Every copy draws those
 * again, with the expressions the steps use, so a copy is the database a replay at that instant would leave. A step that
 * stamps another clock or random value adds it to `RESTAMP_SQL`.
 */

const NOW_MS = `CAST(CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS TEXT)`;
/** The values a replay stamps from the clock or at random, drawn again on every copy as the steps draw them. */
const RESTAMP_SQL = [
  `UPDATE schema_meta SET value = lower(hex(randomblob(16))) WHERE key = '${DEPLOYMENT_ID_KEY}'`,
  `UPDATE schema_meta SET value = ${NOW_MS} WHERE key IN ('${LEDGER_ENABLED_AT}', '${GUARD_ENABLED_AT}', '${SERVED_PROMPTS_COUNTED_FROM}')`,
  `UPDATE object_store_reconciliation SET armed_at = (CAST(strftime('%s','now') AS INTEGER) + 1) * 1000 WHERE slot = 1`,
];

export const LATEST = SCHEMA_STEPS.at(-1)!.version;

const versionImages = new Map<number, Uint8Array>();

/** Versions whose image a replay leaves on its way, so a test that needs an earlier version replays only the steps since the one before it. */
const kept = (version: number): boolean => version % 50 === 0 || version === LATEST - 1;

/** Applies schema steps after `from` through `through`, each step in one transaction, as the store's batch applies it. */
function applySteps(sqlite: Database, from: number, through: number, reached: (version: number) => void = () => {}): void {
  const apply = sqlite.transaction((statements: readonly string[]) => { for (const sql of statements) sqlite.exec(sql); });
  for (const step of SCHEMA_STEPS) if (step.version > from && step.version <= through) {
    apply(step.statements);
    reached(step.version);
  }
}

/** The image of exactly this version, if this process or an earlier one of the run built it. */
function builtImage(version: number): Uint8Array | null {
  const image = versionImages.get(version) ?? runImage(`native-${version}`);
  if (image !== null) versionImages.set(version, image);
  return image;
}

/** The serialized schema at `through`, built once and continued from the nearest lower version already built. */
export function imageThrough(through: number): Uint8Array {
  const cached = builtImage(through);
  if (cached !== null) return cached;
  let from = through - 1;
  while (from > 0 && !versionImages.has(from) && !(kept(from) && builtImage(from) !== null)) from -= 1;
  const base = versionImages.get(from);
  const sqlite = base === undefined ? new Database(':memory:') : Database.deserialize(base);
  try {
    sqlite.exec('PRAGMA foreign_keys = ON');
    const keep = (version: number) => versionImages.set(version, keepRunImage(`native-${version}`, sqlite.serialize()));
    applySteps(sqlite, from, through, (version) => { if (version < through && kept(version)) keep(version); });
    return keep(through).get(through)!;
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
