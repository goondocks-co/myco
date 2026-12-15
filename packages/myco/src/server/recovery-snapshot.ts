/**
 * The single owner of snapshot reconstruction: an ordinary-table SQL export plus the source's schema objects become a
 * standalone database. The Cloudflare backup and staging materialization both build their snapshot here.
 */
import fs from 'node:fs';
import type { RecoverySchemaObject } from '@goondocks/myco-server/contract';
import { buildRecoverySnapshot, recoverableVirtualTables } from '@goondocks/myco-server/recovery';
import { boundedMemoryChunks } from './stream-memory.js';

/** Refuses a schema this recovery path cannot reconstruct, before a source is asked for its contents. */
export function assertRecoverableSchema(schema: readonly RecoverySchemaObject[]): void {
  recoverableVirtualTables(schema);
}

/** An export file's text, opened when it is first read and never held beyond the statement in hand. */
export async function* exportText(file: string): AsyncGenerator<string> {
  yield* boundedMemoryChunks(fs.createReadStream(file, { encoding: 'utf8' }) as AsyncIterable<string>, (chunk) => chunk.length * 2);
}

/** Builds the snapshot at `file` from the export at `sqlPath`; `file` must be new, and a refusal leaves none behind. */
export const buildSnapshotDatabase = (file: string, sqlPath: string, schema: readonly RecoverySchemaObject[]): Promise<void> =>
  buildRecoverySnapshot(file, exportText(sqlPath), schema);
