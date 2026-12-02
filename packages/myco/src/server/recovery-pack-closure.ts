import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { packSnapshotManifest, PackSnapshotError } from '@myco-server-worker/core/session-pack-snapshot.js';
import { NEXT_SESSION_PACKS } from '@myco-server-worker/db/schema-vNEXT-session-packs.js';
import { SESSION_PACK_FORMAT } from '@myco-server-worker/constants.js';

const matches = `p.project_id=q.project_id AND p.source_kind='session-pack' AND p.source_id=q.source_id
  AND p.key=q.blob_key AND p.session_id=q.session_id AND p.digest=q.blob_key AND p.size=q.stored_bytes
  AND p.event_id=q.source_id AND p.envelope_hash=q.source_id AND p.durable=1`;
// A running deletion owns its remaining rows, including any proof awaiting a later phase.
const outsideDeletion = (row: string) => `NOT EXISTS(SELECT 1 FROM session_tombstones t JOIN session_deletion_jobs j USING(project_id,session_id)
  WHERE (t.project_id,t.session_id)=(${row}.project_id,${row}.session_id) AND j.state='running')`;

/** In-flight parts can precede their proof. A stored part and every published proof already have their counterpart. */
function packFindings(db: Database): ReadonlySet<string> {
  const findings = new Set<string>();
  for (const table of ['session_packs', 'session_pack_parts', 'session_temperature']) {
    if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) === null) {
      findings.add(`is missing table ${table}`);
    }
  }
  if (findings.size > 0) return findings;
  if (db.query(`SELECT 1 FROM session_pack_parts q WHERE ${outsideDeletion('q')} AND (NOT EXISTS(SELECT 1 FROM session_packs s
      WHERE (s.project_id,s.pack_id,s.session_id)=(q.project_id,q.pack_id,q.session_id))
    OR (q.state='stored' AND NOT EXISTS(SELECT 1 FROM registered_content_proofs p WHERE ${matches}))) LIMIT 1`).get() !== null) {
    findings.add('has a part without its pack or registered proof');
  }
  if (db.query(`SELECT 1 FROM (
    SELECT p.project_id,p.session_id,p.source_id,p.key,p.size,p.event_id,p.envelope_hash,p.digest,p.durable
    FROM registered_content_proofs p WHERE p.source_kind='session-pack' AND ${outsideDeletion('p')}
    EXCEPT
    SELECT project_id,session_id,source_id,blob_key,stored_bytes,source_id,source_id,blob_key,1 FROM session_pack_parts
  ) LIMIT 1`).get() !== null) {
    findings.add('has a proof without its part');
  }

  // Stale packs may have retired only a prefix of their directory.
  const sealed = db.prepare<Record<string, unknown>, [number]>(`SELECT * FROM session_packs s
    WHERE stale=0 AND state<>'producing' AND format_version=? AND ${outsideDeletion('s')}`);
  const parts = db.prepare<Record<string, unknown>, [string, string]>('SELECT * FROM session_pack_parts WHERE (project_id,pack_id)=(?,?)');
  try {
    for (const pack of sealed.iterate(SESSION_PACK_FORMAT)) {
      try {
        const { text, digest } = packSnapshotManifest(pack, parts.all(pack.project_id as string, pack.pack_id as string));
        if (createHash('sha256').update(text).digest('hex') !== digest) findings.add('has an inconsistent manifest digest');
      } catch (error) {
        if (!(error instanceof PackSnapshotError)) throw error;
        findings.add(error.message.replace(/^session pack snapshot /, ''));
      }
    }
  } finally { parts.finalize(); sealed.finalize(); }
  return findings;
}

export function reportRecoveryPackClosure(db: Database, schema: number, report: (line: string) => void): void {
  if (schema < NEXT_SESSION_PACKS) return;
  let findings: ReadonlySet<string>;
  try { findings = packFindings(db); }
  catch (error) {
    const kind = error instanceof Error ? error.name : 'unknown error';
    report(`Session pack metadata could not be checked (${kind}). Recovery continues with the stored rows.`);
    return;
  }
  for (const finding of findings) report(`Session pack snapshot ${finding}. Recovery continues with the stored rows.`);
}
