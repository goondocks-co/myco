/** What a recovery snapshot's session packs disagree about. Recovery keeps the stored rows either way, so this reports. */
import { SHA256 } from '@stablelib/sha256';
import { SESSION_PACK_FORMAT } from '../../constants.js';
import { PackSnapshotError, packSnapshotManifest } from '../../core/session-pack-snapshot.js';
import { utf8 } from '../../hash.js';
import { read } from '../index.js';
import { NEXT_SESSION_PACKS } from '../schema-vNEXT-session-packs.js';
import type { DatabaseFile } from './database-file.js';
import { holdsTable } from './snapshot-check.js';
import { snapshotVersion } from './snapshot-objects.js';

const matches = `p.project_id=q.project_id AND p.source_kind='session-pack' AND p.source_id=q.source_id
  AND p.key=q.blob_key AND p.session_id=q.session_id AND p.digest=q.blob_key AND p.size=q.stored_bytes
  AND p.event_id=q.source_id AND p.envelope_hash=q.source_id AND p.durable=1`;
// A running deletion owns its remaining rows, including any proof awaiting a later phase.
const outsideDeletion = (row: string) => `NOT EXISTS(SELECT 1 FROM session_tombstones t JOIN session_deletion_jobs j USING(project_id,session_id)
  WHERE (t.project_id,t.session_id)=(${row}.project_id,${row}.session_id) AND j.state='running')`;

const unmatchedPart = read<[], { ok: number }>({ name: 'snapshotFile.unmatchedPart', sql: `SELECT 1 AS ok FROM session_pack_parts q
  WHERE ${outsideDeletion('q')} AND (NOT EXISTS(SELECT 1 FROM session_packs s
      WHERE (s.project_id,s.pack_id,s.session_id)=(q.project_id,q.pack_id,q.session_id))
    OR (q.state='stored' AND NOT EXISTS(SELECT 1 FROM registered_content_proofs p WHERE ${matches}))) LIMIT 1` });
const unmatchedProof = read<[], { ok: number }>({ name: 'snapshotFile.unmatchedProof', sql: `SELECT 1 AS ok FROM (
    SELECT p.project_id,p.session_id,p.source_id,p.key,p.size,p.event_id,p.envelope_hash,p.digest,p.durable
    FROM registered_content_proofs p WHERE p.source_kind='session-pack' AND ${outsideDeletion('p')}
    EXCEPT
    SELECT project_id,session_id,source_id,blob_key,stored_bytes,source_id,source_id,blob_key,1 FROM session_pack_parts
  ) LIMIT 1` });
// Stale packs may have retired only a prefix of their directory.
const sealedPacks = read<[format: number], Record<string, unknown>>({ name: 'snapshotFile.sealedPacks', sql: `SELECT * FROM session_packs s
  WHERE stale=0 AND state<>'producing' AND format_version=?1 AND ${outsideDeletion('s')}` });
const packParts = read<[project: string, pack: string], Record<string, unknown>>({ name: 'snapshotFile.packParts',
  sql: 'SELECT * FROM session_pack_parts WHERE (project_id,pack_id)=(?1,?2)' });

const sha256 = (text: string): string => {
  const hash = new SHA256();
  return [...hash.update(utf8(text)).digest()].map(byte => byte.toString(16).padStart(2, '0')).join('');
};

/** In-flight parts can precede their proof. A stored part and every published proof already have their counterpart. */
function packFindings(file: DatabaseFile): ReadonlySet<string> {
  const findings = new Set<string>();
  for (const table of ['session_packs', 'session_pack_parts', 'session_temperature']) {
    if (!holdsTable(file, table)) findings.add(`is missing table ${table}`);
  }
  if (findings.size > 0) return findings;
  if (file.first(unmatchedPart.bind()) !== null) findings.add('has a part without its pack or registered proof');
  if (file.first(unmatchedProof.bind()) !== null) findings.add('has a proof without its part');
  for (const pack of file.each(sealedPacks.bind(SESSION_PACK_FORMAT))) {
    try {
      const { text, digest } = packSnapshotManifest(pack, file.all(packParts.bind(pack.project_id as string, pack.pack_id as string)));
      if (sha256(text) !== digest) findings.add('has an inconsistent manifest digest');
    } catch (error) {
      if (!(error instanceof PackSnapshotError)) throw error;
      findings.add(error.message.replace(/^session pack snapshot /, ''));
    }
  }
  return findings;
}

export function reportSnapshotPacks(file: DatabaseFile, report: (line: string) => void): void {
  if (snapshotVersion(file) < NEXT_SESSION_PACKS) return;
  let findings: ReadonlySet<string>;
  try { findings = packFindings(file); }
  catch (error) {
    const kind = error instanceof Error ? error.name : 'unknown error';
    report(`Session pack metadata could not be checked (${kind}). Recovery continues with the stored rows.`);
    return;
  }
  for (const finding of findings) report(`Session pack snapshot ${finding}. Recovery continues with the stored rows.`);
}
