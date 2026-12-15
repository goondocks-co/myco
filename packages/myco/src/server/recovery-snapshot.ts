/**
 * The single owner of snapshot reconstruction: an ordinary-table SQL export plus the source's schema objects become a
 * standalone database. The Cloudflare backup and staging materialization both build their snapshot here.
 */
import fs from 'node:fs';
import { buildRecoverySnapshot } from '@goondocks/myco-server/recovery';
import { recoverableVirtualTables, type schemaObjects } from './recovery-schema.js';
import { boundedMemoryChunks } from './stream-memory.js';

export { exportedTables } from './recovery-schema.js';

export type RecoverySchemaObjects = ReturnType<typeof schemaObjects.parse>;

/** Refuses a schema this recovery path cannot reconstruct, before a source is asked for its contents. */
export function assertRecoverableSchema(schema: RecoverySchemaObjects): void {
  recoverableVirtualTables(schema);
}

/** An export file's text, read without holding more of it than the statement in hand. */
export const exportText = (file: string): AsyncIterable<string> =>
  boundedMemoryChunks(fs.createReadStream(file, { encoding: 'utf8' }) as AsyncIterable<string>, (chunk) => chunk.length * 2);

/** Builds the snapshot at `file` from the export at `sqlPath`; a refusal leaves no partially reconstructed database. */
export const buildSnapshotDatabase = (file: string, sqlPath: string, schema: RecoverySchemaObjects): Promise<void> =>
  buildRecoverySnapshot(file, exportText(sqlPath), schema);
