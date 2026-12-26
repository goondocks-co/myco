import type { Database } from 'bun:sqlite';
import type { BlobStore } from '@myco-server-worker/core/adapters.js';
import { RESTORE_UPLOAD_PREFIX, RESTORE_UPLOAD_SUFFIX } from '@myco-server-worker/core/recovery-objects.js';
import { sha256HexOf } from '@myco-server-worker/hash.js';

const BODY = new TextEncoder().encode('{"format":"myco-backup/1"}\n');

/** An export an earlier server made, as its row and its object stand. */
export async function storedExport(sqlite: Database, blobs: BlobStore, id: string, { createdAt = 1, pinned = false } = {}) {
  const key = `backups/${id}.jsonl`;
  await blobs.put(key, new Response(BODY).body!);
  sqlite.run(`INSERT INTO backups(id,key,created_at,size_bytes,counts_json,schema_version,producer,pinned,sha256) VALUES(?,?,?,?,'{}',900,'fixture',?,?)`,
    [id, key, createdAt, BODY.length, pinned ? 1 : 0, await sha256HexOf(BODY)]);
  return { id, key };
}

/** An import of an uploaded export that an earlier server left running, as its row and its upload stand. */
export async function runningImport(sqlite: Database, blobs: BlobStore, id = 'rs_left') {
  const key = `${RESTORE_UPLOAD_PREFIX}${id}${RESTORE_UPLOAD_SUFFIX}`;
  await blobs.put(key, new Response(BODY).body!);
  sqlite.run(`INSERT INTO restore_jobs(id,upload_key,upload_size,artifact_sha256,requested_by,adopt_lineage,cursor,rows_total,outcome,accepted_at,updated_at)
    VALUES(?,?,?,?,'mem_machine_1',0,'{"phase":"rows"}',10,'{}',1,1)`, [id, key, BODY.length, await sha256HexOf(BODY)]);
  return { id, key, body: new TextDecoder().decode(BODY) };
}
