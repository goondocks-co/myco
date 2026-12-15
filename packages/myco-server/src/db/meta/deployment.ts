/** The Deployment's identity row and schema stamp, and the probe that proves the database answers. */
import type { RelationalStore } from '../../core/adapters.js';
import { read, readSet } from '../index.js';

/** The schema stamp and the lineage id, for a reader that holds a database file rather than a store. */
export const storedVersion = read<[], { value: string }>({ name: 'meta.schemaVersion', sql: `SELECT value FROM schema_meta WHERE key='version'` });
export const storedId = read<[], { value: string }>({ name: 'meta.deploymentId', sql: `SELECT value FROM schema_meta WHERE key='deployment_id'` });
const readable = read<[], { readable: number }>({ name: 'meta.readProbe', sql: 'SELECT 1 AS readable' });

/** The schema stamp and the names of a hosted database's own tables, for the provider path, which runs text. */
export const HOSTED_STAMP_SQL = "SELECT value FROM schema_meta WHERE key = 'version'";
export const HOSTED_TABLES_SQL = "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' AND name != 'd1_migrations'";

/** The schema version the bound database carries, or null when it carries none. */
export async function storedSchemaVersion(db: RelationalStore): Promise<number | null> {
  const [[row]] = await readSet(db, storedVersion.bind());
  return row === undefined ? null : Number(row.value);
}

/** The Deployment lineage id the migrations seeded, or null where they have not run. */
export async function storedDeploymentId(db: RelationalStore): Promise<string | null> {
  const [[row]] = await readSet(db, storedId.bind());
  return row?.value ?? null;
}

/** Answers true only when the database returned the probe's row. */
export async function databaseAnswers(db: RelationalStore): Promise<boolean> {
  const [[row]] = await readSet(db, readable.bind());
  return row?.readable === 1;
}
