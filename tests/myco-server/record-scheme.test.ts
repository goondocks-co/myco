import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';

import { issueMemberToken } from './helpers/member-token.js';
import { ingestEvent } from './helpers/capture.js';
import { sha256HexOf } from '@myco-server-worker/hash.js';
import { registerBlob } from './helpers/d1.js';
import { envelope, sqliteEnv, uuid } from './helpers/fixtures.js';

const LEGACY = 'legacy-session-v1';
const SOURCE = 'source-record-v1';
const transcript = (id: string, pin?: unknown) => ({
  project_id: 'proj_1', transcript_id: id, session_id: 'record-scheme-session', machine_id: 'machine_1', agent: 'cursor',
  size: 0, segment_count: 0, first_received_at: 1, last_received_at: 1, token_id: 'token_1', role: 'primary',
  ...(pin === undefined ? {} : { record_identity_scheme: pin }),
});

function insert(sqlite: Database, table: string, row: Record<string, unknown>) {
  const columns = Object.keys(row);
  sqlite.query(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(row) as never[]);
}

describe('immutable record identity pin', () => {
  it('pins a new transcript independently of its prompt group and never repins an existing transcript on later segments', async () => {
    const e = sqliteEnv();
    try {
      const now = Date.now();
      const { tokenId } = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
      const oldId = `tx_${'1'.repeat(32)}`;
      const newId = `tx_${'2'.repeat(32)}`;
      insert(e.sqlite, 'transcripts', { ...transcript(oldId, LEGACY), agent: 'claude-code', prompt_identity_scheme: 'claude-v1', token_id: tokenId });
      const bytes = new TextEncoder().encode('{}\n');
      const key = await sha256HexOf(bytes);
      const objectKey = registerBlob(e.sqlite, { projectId: 'proj_1', key, size: bytes.length, tokenId, receivedAt: now });
      await e.bucket.put(objectKey, new Blob([bytes]).stream());
      for (const [event, id] of [[921, newId], [922, oldId]] as const) {
        const result = await ingestEvent(e.db, { projectId: 'proj_1', machineId: 'machine_1', tokenId, bodyBytes: 100, now }, envelope({ eventId: uuid(event),
          sessionId: 'record-scheme-session', kind: 'transcript.segment', createdAt: now,
          payload: { transcriptId: id, baseOffset: 0, length: bytes.length, blob: key, agent: 'claude-code' } }));
        expect(result).toMatchObject({ persisted: true });
      }
      expect(e.sqlite.query('SELECT transcript_id, prompt_identity_scheme, record_identity_scheme FROM transcripts ORDER BY transcript_id').all()).toEqual([
        { transcript_id: oldId, prompt_identity_scheme: 'claude-v1', record_identity_scheme: LEGACY },
        { transcript_id: newId, prompt_identity_scheme: 'claude-v1', record_identity_scheme: SOURCE },
      ]);
    } finally { e.sqlite.close(); }
  });
});
