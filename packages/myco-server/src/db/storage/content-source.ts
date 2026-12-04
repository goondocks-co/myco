/** The conditions a derived content transition holds in its batch: the source is still live, and its bytes are proved. */
import type { DerivedContentSource, VerifiedContent } from '../../core/registered-content.js';
import { TRANSCRIPT_PARSE_ADAPTER } from '../../constants.js';
import { credentialLive } from '../identity/capture-credential.js';

/** An internal source still belongs to the live Project and untombstoned session. */
export const sourceLiveGuard = (source: DerivedContentSource) => {
  const credential = source.memberTokenId === undefined ? { sql: '1', params: [] } : credentialLive(source.memberTokenId);
  // A server source may re-derive the transcript parser's own earlier event for its session; the replay gate decides whether it lands.
  const rederived = source.memberTokenId === undefined ? ` AND NOT (producer_adapter='${TRANSCRIPT_PARSE_ADAPTER}' AND session_id=?)` : '';
  return {
    sql: `(${credential.sql}) AND EXISTS (SELECT 1 FROM projects WHERE project_id=?)
    AND NOT EXISTS (SELECT 1 FROM session_tombstones WHERE project_id=? AND session_id=?)
    AND NOT EXISTS (SELECT 1 FROM events WHERE project_id=? AND event_id=? AND envelope_hash<>?${rederived})`,
    params: [...credential.params, source.projectId, source.projectId, source.sessionId, source.projectId, source.eventId, source.envelopeHash,
      ...(source.memberTokenId === undefined ? [source.sessionId] : [])],
  };
};

interface ProofBindings {
  project: string;
  kind: string;
  source: string;
  event: string;
  envelope: string;
  key: string;
  generation?: string;
  size: string;
  session?: string;
}

/** The durable proof and matching registration for the exact source and stored bytes. */
export function verifiedContentProofSql(bind: ProofBindings): string {
  return `SELECT p.generation FROM registered_content_proofs p JOIN blobs b
    ON b.project_id=p.project_id AND b.key=p.key AND b.generation IS p.generation AND b.size=p.size
    WHERE p.project_id=${bind.project} AND p.source_kind=${bind.kind} AND p.source_id=${bind.source}
      AND p.event_id=${bind.event} AND p.envelope_hash=${bind.envelope} AND p.key=${bind.key}
      ${bind.generation === undefined ? '' : `AND p.generation IS ${bind.generation}`}
      AND p.digest=p.key AND p.size=${bind.size} AND p.durable=1
      ${bind.session === undefined ? '' : `AND p.session_id=${bind.session}`}`;
}

/** Exact immutable generation and durable read-back evidence required by a content transition. */
export function verifiedContentSql(source: DerivedContentSource, content: VerifiedContent): { sql: string; params: unknown[] } {
  return {
    sql: `EXISTS (${verifiedContentProofSql({
      project: '?', kind: '?', source: '?', event: '?', envelope: '?', key: '?', generation: '?', size: '?',
    })})`,
    params: [source.projectId, source.sourceKind, source.resourceId ?? source.eventId, source.eventId, source.envelopeHash,
      content.key, content.generation, content.size],
  };
}
