/**
 * What a recovery snapshot must hold before anything is copied or restored from it: numbers a provider export can
 * carry, every object its rows reference, and archive evidence that agrees with itself. A snapshot may be older than
 * this build, so a check whose text depends on the tables it holds is composed when it is first asked for.
 */
import { RETIRED_BACKUP_TABLES } from '@goondocks/myco-shared/backup-words';
import { SERVER_SCHEMA_VERSION } from '../../constants.js';
import { REGISTERED_BLOB_OBJECTS, blobReferenceColumn, kindFilter, referenceLabel } from '../../core/blob-references.js';
import { composedStatements } from '../composed-statements.js';
import { eventPayloadFieldSql, isArchivedEventMetadata } from '../document-tables.js';
import { MAX_SQL_BYTES, read } from '../index.js';
import { storedId } from '../meta/deployment.js';
import type { DatabaseFile } from './database-file.js';
import { quoteIdentifier } from './schema-catalogue.js';
import { snapshotVersion } from './snapshot-objects.js';

const tableNamed = read<[table: string], { ok: number }>({ name: 'snapshotFile.table', sql: "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?1" });
export const holdsTable = (file: DatabaseFile, table: string): boolean => file.first(tableNamed.bind(table)) !== null;

/** Conservative snapshot acceptance boundary at the edge of the JSON safe-integer range. */
const SAFE_INTEGER_LIMIT = 9_007_199_254_740_992;
const numberedTables = read<[], { name: string }>({ name: 'snapshotFile.numberTables',
  sql: "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT GLOB 'sqlite_stat*' ORDER BY name" });
const typedColumns = read<[table: string], { name: string; type: string }>({ name: 'snapshotFile.columnTypes', sql: 'SELECT name, type FROM pragma_table_info(?1)' });
const unsafeNumbers = composedStatements<Record<string, number>, 'read'>('snapshotFile.unsafeNumbers');

/** Splits one table's count projections into statements the kernel accepts, in column order. */
function countStatements(table: string, counts: readonly string[]): string[] {
  const size = (text: string) => new TextEncoder().encode(text).byteLength;
  const from = ` FROM ${quoteIdentifier(table)}`;
  const groups: string[][] = [[]];
  let held = 0;
  for (const count of counts) {
    const added = size(count) + 2;
    if (held > 0 && held + added + size(`SELECT ${from}`) > MAX_SQL_BYTES) { groups.push([]); held = 0; }
    groups.at(-1)!.push(count);
    held += added;
  }
  return groups.map(group => `SELECT ${group.join(', ')}${from}`);
}

/**
 * Refuses a snapshot holding a number outside the contract Myco writes: an integer at or beyond the boundary in any
 * column, or a REAL in a column the snapshot's own schema declares with INTEGER affinity. Comparisons and counts run
 * inside SQLite, over schema-derived columns, without an absolute value.
 */
function refuseUnsafeNumbers(file: DatabaseFile): void {
  const findings: string[] = [];
  for (const { name: table } of file.all(numberedTables.bind())) {
    const columns = file.all(typedColumns.bind(table));
    if (columns.length === 0) continue;
    const counts = columns.map(({ name: column, type }) => {
      const held = quoteIdentifier(column);
      const unsafeInteger = `typeof(${held}) = 'integer' AND (${held} >= ${SAFE_INTEGER_LIMIT} OR ${held} <= -${SAFE_INTEGER_LIMIT})`;
      const storedReal = /INT/i.test(type) ? ` OR typeof(${held}) = 'real'` : '';
      return `COALESCE(SUM(CASE WHEN (${unsafeInteger})${storedReal} THEN 1 ELSE 0 END), 0) AS ${held}`;
    });
    const affectedRows = new Map(countStatements(table, counts)
      .flatMap(sql => Object.entries(file.first(unsafeNumbers(sql, name => read({ name, sql })).bind())!)));
    for (const { name: column } of columns) {
      const affected = affectedRows.get(column) ?? 0;
      if (affected > 0) findings.push(`${table}.${column} (${affected} row${affected === 1 ? '' : 's'})`);
    }
  }
  if (findings.length > 0) {
    throw new Error(`recovery snapshot holds numbers Myco does not write and a provider export cannot carry: ${findings.join(', ')}`
      + '. Investigate and correct these values at their source deliberately; capturing the snapshot again leaves them unchanged.');
  }
}

interface SnapshotReference { table: string; sinceSchema: number; column: string; scope: string; label: string; onMissing?: 'report' }

function snapshotReferences(schemaVersion: number): SnapshotReference[] {
  const references: SnapshotReference[] = REGISTERED_BLOB_OBJECTS.blobHolders.map(ref => ({ table: ref.table, sinceSchema: ref.sinceSchema,
    column: blobReferenceColumn(ref, 'r'), scope: kindFilter(ref), label: referenceLabel(ref), onMissing: ref.onMissing }));
  if (schemaVersion < 117) {
    for (const field of ['blob', 'outputBlob']) {
      references.push({ table: 'events', sinceSchema: 75, column: eventPayloadFieldSql(field, 'r.'),
        scope: " AND kind IN ('prompt','response','tool.use','tool.failure')", label: `events.payload.${field}`, onMissing: 'report' });
    }
  }
  return references;
}

/** The rows of one reference whose blob the snapshot does not register. */
const unregistered = (ref: SnapshotReference): string => `FROM ${ref.table} r WHERE ${ref.column} IS NOT NULL${ref.scope}
  AND NOT EXISTS (SELECT 1 FROM blobs b WHERE b.project_id = r.project_id AND b.key = ${ref.column})`;
const missingBlob = composedStatements<{ ok: number }, 'read'>('snapshotFile.missingBlob');
const missingByKind = composedStatements<{ kind: string; count: number }, 'read'>('snapshotFile.missingByKind');

const inconsistentProof = read<[], { ok: number }>({ name: 'snapshotFile.inconsistentProof', sql: `SELECT 1 AS ok FROM registered_content_proofs p LEFT JOIN blobs b
    ON b.project_id = p.project_id AND b.key = p.key
  WHERE b.key IS NULL OR b.generation IS NOT p.generation
    OR b.key IS NOT p.digest OR b.size IS NOT p.size OR p.durable <> 1 LIMIT 1` });
const unprovenBundle = read<[], { ok: number }>({ name: 'snapshotFile.unprovenBundle', sql: `SELECT 1 AS ok FROM archive_bundles a
  WHERE a.version <> 1 OR a.digest IS NOT a.archive_key OR a.entry_count < 1 OR a.size < 1
  OR NOT EXISTS (SELECT 1 FROM events e WHERE e.project_id=a.project_id AND e.event_id=a.event_id
    AND e.session_id=a.session_id AND e.token_id=a.token_id AND e.envelope_hash=a.envelope_hash)
  OR NOT EXISTS (SELECT 1 FROM registered_content_proofs p
    WHERE p.project_id=a.project_id AND p.key=a.archive_key AND p.source_kind='bundle'
      AND p.source_id=a.archive_key AND p.event_id=a.event_id AND p.envelope_hash=a.envelope_hash
      AND p.session_id=a.session_id AND p.digest=a.archive_key AND p.size=a.size AND p.durable=1)
  OR NOT EXISTS (SELECT 1 FROM registered_content_proofs p
    WHERE p.project_id=a.project_id AND p.key=a.receipt_key AND p.source_kind='receipt'
      AND p.source_id='bundle:' || a.archive_key AND p.event_id=a.event_id
      AND p.envelope_hash=a.envelope_hash AND p.session_id=a.session_id
      AND p.digest=a.receipt_key AND p.durable=1) LIMIT 1` });
const archivedEvents = read<[], { payload: string; invalid_locator: number | null }>({ name: 'snapshotFile.archivedEvents', sql: `SELECT e.payload, (a.id IS NULL
    OR a.session_id IS NOT e.session_id OR a.token_id IS NOT e.token_id
    OR e.bundle_entry < 0 OR e.bundle_entry >= a.entry_count) AS invalid_locator
  FROM events e LEFT JOIN archive_bundles a ON a.project_id=e.project_id AND a.id=e.bundle_id
  WHERE e.payload_format='archived'` });
const unprovenArchive = read<[], { ok: number }>({ name: 'snapshotFile.unprovenArchive', sql: `SELECT 1 AS ok FROM raw_archive_refs r WHERE r.disposition = 'archived'
  AND (r.archive_key IS NULL OR r.receipt_key IS NULL OR r.digest IS NOT r.archive_key
    OR NOT EXISTS (SELECT 1 FROM registered_content_proofs p WHERE p.project_id=r.project_id
      AND p.key=r.archive_key AND p.source_kind=r.source_kind AND p.source_id=r.source_id
      AND p.session_id=r.session_id AND p.digest=r.archive_key AND p.size=r.size AND p.durable=1)
    OR NOT EXISTS (SELECT 1 FROM registered_content_proofs p WHERE p.project_id=r.project_id
      AND p.key=r.receipt_key AND p.source_kind='receipt'
      AND p.source_id=r.source_kind || ':' || r.source_id AND p.session_id=r.session_id
      AND p.digest=r.receipt_key AND p.durable=1)) LIMIT 1` });

function refuseInconsistentArchives(file: DatabaseFile): void {
  if (file.first(inconsistentProof.bind()) !== null) throw new Error('recovery database has a content proof inconsistent with its registered object');
  if (file.first(unprovenBundle.bind()) !== null) throw new Error('recovery database has an archive bundle without verified body and receipt');
  for (const event of file.each(archivedEvents.bind())) {
    if (event.invalid_locator) throw new Error('recovery database has an archived event without its source bundle');
    if (!isArchivedEventMetadata(event.payload)) throw new Error('recovery database has invalid archived event metadata');
  }
  if (file.first(unprovenArchive.bind()) !== null) throw new Error('recovery database has a raw archive without verified body and receipt');
}

/** Refuses a snapshot whose rows no recovery could trust, naming the first disagreement. */
export function checkSnapshot(file: DatabaseFile): void {
  refuseUnsafeNumbers(file);
  const schemaVersion = snapshotVersion(file);
  for (const ref of snapshotReferences(schemaVersion)) {
    if (!holdsTable(file, ref.table)) {
      if (schemaVersion >= ref.sinceSchema) throw new Error(`recovery database is missing reference table ${ref.table}`);
      continue;
    }
    if (ref.onMissing === 'report') continue;
    const sql = `SELECT 1 AS ok ${unregistered(ref)} LIMIT 1`;
    if (file.first(missingBlob(sql, name => read({ name, sql })).bind()) !== null) throw new Error(`recovery database is missing a blob referenced by ${ref.label}`);
  }
  if (holdsTable(file, 'archive_bundles')) refuseInconsistentArchives(file);
}

export interface SnapshotFacts {
  deploymentId: string;
  schemaVersion: number;
  blobCount: number;
  blobBytes: number;
  /** Retained events whose content the snapshot does not register, which an artifact preserves and reports. */
  danglingEventBlobs?: { table: string; column: string; kind: string; count: number }[];
}

const registeredTotals = read<[], { blobCount: number; blobBytes: number }>({ name: 'snapshotFile.blobTotals',
  sql: 'SELECT COUNT(*) AS blobCount, COALESCE(SUM(size), 0) AS blobBytes FROM blobs' });

export function snapshotFacts(file: DatabaseFile): SnapshotFacts {
  const deploymentId = file.first(storedId.bind())?.value;
  const schemaVersion = snapshotVersion(file);
  if (!deploymentId || !Number.isSafeInteger(schemaVersion) || schemaVersion < 1 || schemaVersion > SERVER_SCHEMA_VERSION) {
    throw new Error('recovery database has no supported Deployment identity and schema');
  }
  const totals = file.first(registeredTotals.bind())!;
  const danglingEventBlobs = snapshotReferences(schemaVersion).flatMap(ref => {
    if (ref.onMissing !== 'report' || !holdsTable(file, ref.table)) return [];
    const sql = `SELECT r.kind,COUNT(*) count ${unregistered(ref)} GROUP BY r.kind ORDER BY r.kind`;
    return file.all(missingByKind(sql, name => read({ name, sql })).bind()).map(row => ({ table: ref.table, column: ref.label, ...row }));
  });
  return { deploymentId, schemaVersion, ...totals, ...(danglingEventBlobs.length === 0 ? {} : { danglingEventBlobs }) };
}

export interface SnapshotHold { holder: string | null; released_at: number | null }
const holdRow = read<[token: string], SnapshotHold>({ name: 'snapshotFile.hold', sql: 'SELECT holder, released_at FROM recovery_holds WHERE token = ?1' });
/** The recovery hold the snapshot itself carries for `token`, frozen as it stood at capture. */
export const snapshotHold = (file: DatabaseFile, token: string): SnapshotHold | null => file.first(holdRow.bind(token));

const tableHasRows = composedStatements<{ held: number }, 'read'>('snapshotFile.tableRows');
const releaseStateHeld = composedStatements<{ held: number }, 'read'>('snapshotFile.releaseState');

/** For each retired backup table, 1 where the snapshot still holds its rows or a release state naming it, else 0. */
export function retiredTablesHeld(file: DatabaseFile): Record<string, number> {
  const releaseStates = holdsTable(file, 'knowledge_release_state');
  return Object.fromEntries([...RETIRED_BACKUP_TABLES].map(([table, kind]) => {
    const rows = `SELECT EXISTS(SELECT 1 FROM ${quoteIdentifier(table)}) AS held`;
    if (holdsTable(file, table) && file.first(tableHasRows(rows, name => read({ name, sql: rows })).bind())!.held !== 0) return [table, 1];
    if (!releaseStates) return [table, 0];
    const namespaces = [table, ...(kind.namespaces ?? [])];
    const states = `SELECT EXISTS(SELECT 1 FROM knowledge_release_state WHERE namespace IN (${namespaces.map((_, index) => `?${index + 1}`).join(', ')})) AS held`;
    return [table, file.first(releaseStateHeld(states, name => read({ name, sql: states })).bind(...namespaces))!.held];
  }));
}
