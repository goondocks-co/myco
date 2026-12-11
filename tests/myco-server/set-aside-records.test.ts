/**
 * A conversation record a parse reads and does not show in full is counted once, with its first reason (#2524 item 4):
 * the transcript's publication stores the count, the session's transcript answer carries it, and Health names the
 * session. A line the harness declares is not conversation is never counted, whatever session it names.
 */
import { describe, expect, it } from 'bun:test';
import { issueMemberToken } from './helpers/member-token.js';
import { ingestEvent } from '@myco-server-worker/ingest/events.js';
import { TRANSCRIPT_IDLE_MS } from '@myco-server-worker/ingest/parse.js';
import { listTranscripts } from '@myco-server-worker/read/transcript.js';
import { readAttention } from '@myco-server-worker/core/attention.js';
import { sha256HexOf, utf8 } from '@myco-server-worker/hash.js';
import { registerBlob } from './helpers/d1.js';
import { envelope, publishFixtureDocuments, sqliteEnv, uuid } from './helpers/fixtures.js';

const NOW = Date.now();
const SESSION = 'sess-set-aside';
const TX = `tx_${'c'.repeat(32)}`;
const line = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;
const at = (s: number) => new Date(NOW - 60_000 + s * 1000).toISOString();

async function shipped(text: string) {
  const e = sqliteEnv();
  const issued = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, NOW);
  e.sqlite.run(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'proj_1', ?)`, [NOW]);
  const bytes = utf8(text);
  const key = await sha256HexOf(bytes);
  const objectKey = registerBlob(e.sqlite, { projectId: 'proj_1', key, size: bytes.length, tokenId: issued.tokenId, receivedAt: NOW });
  await e.bucket.put(objectKey, new Blob([bytes]).stream());
  await ingestEvent(e.db, { projectId: 'proj_1', machineId: 'machine_1', tokenId: issued.tokenId, bodyBytes: 10, now: NOW },
    envelope({ eventId: uuid(700), sessionId: SESSION, kind: 'transcript.segment', createdAt: NOW,
      payload: { transcriptId: TX, baseOffset: 0, length: bytes.length, blob: key, agent: 'claude-code' } }));
  for (const time of [NOW, NOW + TRANSCRIPT_IDLE_MS + 1]) for (let pass = 0; pass < 20; pass += 1) if ((await publishFixtureDocuments(e.serverEnv, time)).changed === 0) break;
  return e;
}

describe('records read and not shown', () => {
  it('are counted by reason on the publication, carried on the session\'s transcript and named on Health', async () => {
    const own = { sessionId: SESSION };
    const other = { sessionId: 'sess-elsewhere' };
    const e = await shipped([
      line({ type: 'user', promptId: 'p1', uuid: 'u1', message: { content: 'sort the shelf' }, timestamp: at(1), ...own }),
      line({ type: 'user', promptId: 'p2', uuid: 'u2', message: { content: 'a prompt from elsewhere' }, timestamp: at(2), ...other }),
      line({ type: 'assistant', uuid: 'a2', message: { content: [{ type: 'text', text: 'a reply from elsewhere' }] }, timestamp: at(3), ...other }),
      line({ type: 'queue-operation', operation: 'enqueue', timestamp: at(3), ...other }),
      line({ type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: 'Sorted.' },
        { type: 'tool_use', id: 'toolu_x', input: {} }, { type: 'tool_use', id: 'toolu_y', input: {} }] }, timestamp: at(4), ...own }),
    ].join(''));

    const stored = e.sqlite.query('SELECT set_aside FROM transcript_publication').all() as { set_aside: string }[];
    expect(stored.map(row => JSON.parse(row.set_aside))).toEqual([{ other_session: 2, unnamed_tool: 1 }]);
    expect(await listTranscripts(e.db, { projectId: 'proj_1' }, SESSION, { limit: 1 })).toMatchObject([
      { transcriptId: TX, parseError: null, setAside: { other_session: 2, unnamed_tool: 1 } },
    ]);
    const answer = await readAttention(e.serverEnv as never, NOW);
    expect(answer.items.filter(item => item.kind === 'records_set_aside')).toEqual([
      { kind: 'records_set_aside', tone: 'warn', sessions: 1, newest: [{ projectId: 'proj_1', sessionId: SESSION, title: null }] },
    ]);
  });

  it('are absent from every answer when a transcript sets none aside', async () => {
    const e = await shipped(line({ type: 'user', promptId: 'p1', uuid: 'u1', message: { content: 'sort the shelf' }, timestamp: at(1), sessionId: SESSION }));
    expect(e.sqlite.query('SELECT set_aside FROM transcript_publication').all()).toEqual([{ set_aside: null }]);
    expect((await listTranscripts(e.db, { projectId: 'proj_1' }, SESSION, { limit: 1 }))[0]).not.toHaveProperty('setAside');
    expect((await readAttention(e.serverEnv as never, NOW)).items.map(item => item.kind)).not.toContain('records_set_aside');
  });
});
