/**
 * A conversation record a parse reads and does not show in full is counted once, with its first reason (#2524 item 4):
 * the transcript's publication stores the count, the session's transcript answer carries it, and Health names the
 * session. A line the harness declares is not conversation is never counted, whatever session it names.
 */
import { describe, expect, it } from 'bun:test';
import { issueMemberToken } from './helpers/member-token.js';
import { ingestEvent } from '@myco-server-worker/ingest/events.js';
import { SESSION_END_SETTLE_MS } from '@myco-server-worker/constants.js';
import { TRANSCRIPT_IDLE_MS } from '@myco-server-worker/ingest/parse.js';
import { listTranscripts } from '@myco-server-worker/read/transcript.js';
import { readAttention } from '@myco-server-worker/core/attention.js';
import { sha256HexOf, utf8 } from '@myco-server-worker/hash.js';
import { registerBlob } from './helpers/d1.js';
import { asOwner, MEMBER_SUB, OWNER_ENV, ownerCookie, seedMemberRoleAccount } from './helpers/owner.js';
import { envelope, publishFixtureDocuments, readFixtureRecords, sqliteEnv, uuid } from './helpers/fixtures.js';
import worker from '@myco-server-worker/index.js';

const NOW = Date.now();
const SESSION = 'sess-set-aside';
const TX = `tx_${'c'.repeat(32)}`;
const line = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;
const at = (s: number) => new Date(NOW - 60_000 + s * 1000).toISOString();

async function shipped(text: string, agent = 'claude-code') {
  const e = sqliteEnv();
  const issued = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, NOW);
  e.sqlite.run("INSERT INTO machine_claims (machine_id, member_id, claimed_at) VALUES ('machine_1', 'mem_machine_1', ?)", [NOW]);
  e.sqlite.run(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'proj_1', ?)`, [NOW]);
  const capture = (now: number, event: Record<string, unknown>) =>
    ingestEvent(e.db, { projectId: 'proj_1', machineId: 'machine_1', tokenId: issued.tokenId, bodyBytes: 10, now },
      envelope({ sessionId: SESSION, createdAt: now, ...event }));
  const segment = async (content: string, baseOffset: number, now: number) => {
    const bytes = utf8(content);
    const key = await sha256HexOf(bytes);
    const objectKey = registerBlob(e.sqlite, { projectId: 'proj_1', key, size: bytes.length, tokenId: issued.tokenId, receivedAt: now });
    await e.bucket.put(objectKey, new Blob([bytes]).stream());
    expect(await capture(now, { eventId: uuid(700 + baseOffset), kind: 'transcript.segment',
      payload: { transcriptId: TX, baseOffset, length: bytes.length, blob: key, agent } })).toMatchObject({ projected: true });
  };
  await segment(text, 0, NOW);
  for (const time of [NOW, NOW + TRANSCRIPT_IDLE_MS + 1]) for (let pass = 0; pass < 20; pass += 1) if ((await publishFixtureDocuments(e.serverEnv, time)).changed === 0) break;
  return { ...e, capture, append: (more: string, now: number) => segment(more, utf8(text).length, now) };
}

const prompt = line({ type: 'user', promptId: 'p1', uuid: 'u1', message: { content: 'sort the shelf' }, timestamp: at(1), sessionId: SESSION });

describe('records read and not shown', () => {
  it('are counted by reason on the publication, carried on the session\'s transcript and named on Health', async () => {
    const own = { sessionId: SESSION };
    const other = { sessionId: 'sess-elsewhere' };
    const e = await shipped([
      prompt, '{malformed\n', '"valid JSON outside the transcript format"\n', 'invalid JSON again\n',
      line({ type: 'user', promptId: 'p2', uuid: 'u2', message: { content: 'a prompt from elsewhere' }, timestamp: at(2), ...other }),
      line({ type: 'assistant', uuid: 'a2', message: { content: [{ type: 'text', text: 'a reply from elsewhere' }] }, timestamp: at(3), ...other }),
      line({ type: 'queue-operation', operation: 'enqueue', timestamp: at(3), ...other }),
      line({ type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: 'Sorted.' },
        { type: 'tool_use', id: 'toolu_x', input: {} }, { type: 'tool_use', id: 'toolu_y', input: {} }] }, timestamp: at(4), ...own }),
    ].join(''));

    const stored = e.sqlite.query('SELECT set_aside FROM transcript_publication').all() as { set_aside: string }[];
    const setAside = { other_session: 2, unnamed_tool: 1, invalid_json: 2 };
    expect(stored.map(row => JSON.parse(row.set_aside))).toEqual([setAside]);
    expect(await listTranscripts(e.db, { projectId: 'proj_1' }, SESSION, { limit: 1 })).toMatchObject([
      { transcriptId: TX, parseError: null, setAside },
    ]);
    const path = `/api/projects/proj_1/sessions/${SESSION}`;
    const env = { ...e.env, ...OWNER_ENV };
    const session = await worker.fetch(await asOwner(e.db, path), env);
    expect(await session.json()).toMatchObject({ setAside });
    seedMemberRoleAccount(e.sqlite);
    const viewer = await worker.fetch(new Request(`https://s${path}`, {
      headers: { cookie: await ownerCookie(e.db, Date.now(), MEMBER_SUB), 'cf-connecting-ip': '1.2.3.4' },
    }), env);
    expect(viewer.status).toBe(200);
    expect(await viewer.json()).not.toHaveProperty('setAside');
    const answer = await readAttention(e.serverEnv as never, NOW);
    expect(answer.items.filter(item => item.kind === 'records_set_aside')).toEqual([
      { kind: 'records_set_aside', tone: 'warn', sessions: 1, invalidJsonRecords: 2, newest: [{ projectId: 'proj_1', sessionId: SESSION, title: null }] },
    ]);
  });

  it('are absent from every answer when a transcript sets none aside', async () => {
    const e = await shipped(prompt);
    expect(e.sqlite.query('SELECT set_aside FROM transcript_publication').all()).toEqual([{ set_aside: null }]);
    expect((await listTranscripts(e.db, { projectId: 'proj_1' }, SESSION, { limit: 1 }))[0]).not.toHaveProperty('setAside');
    expect((await readAttention(e.serverEnv as never, NOW)).items.map(item => item.kind)).not.toContain('records_set_aside');
  });

  it('waits for an incomplete tail while live, then names the parse stop after a recorded end at the same size', async () => {
    const e = await shipped(prompt + '{"type":"assistant","uuid":"reply","message":');
    const transcript = () => listTranscripts(e.db, { projectId: 'proj_1' }, SESSION, { limit: 1 });
    expect(await transcript()).toMatchObject([{ parsedOffset: utf8(prompt).length, parseError: 'awaiting_bytes' }]);
    const endedAt = NOW + TRANSCRIPT_IDLE_MS + 2;
    expect(await e.capture(endedAt, { eventId: uuid(701), kind: 'session.end', payload: { endedAt } })).toMatchObject({ projected: true });
    await publishFixtureDocuments(e.serverEnv, endedAt);
    expect(await transcript()).toMatchObject([{ parseError: 'awaiting_bytes' }]);
    const settledAt = endedAt + SESSION_END_SETTLE_MS;
    await publishFixtureDocuments(e.serverEnv, settledAt);
    expect(await transcript()).toMatchObject([{ parsedOffset: utf8(prompt).length, parseError: 'parse' }]);
    expect((await readAttention(e.serverEnv, settledAt)).items).toContainEqual(expect.objectContaining({
      kind: 'transcripts_stopped', transcripts: 1,
      latestDiagnostic: { branch: 'malformed_lines', subreason: 'incomplete_tail', offset: utf8(prompt).length, lineKind: 'unknown' },
    }));
    await e.append('{"content":[{"type":"text","text":"The shelf is sorted."}]}}', settledAt + 1);
    await publishFixtureDocuments(e.serverEnv, settledAt + 1);
    const [completed] = await transcript();
    expect(completed).toMatchObject({ parseError: null, parsedOffset: completed?.size });
  });

  it('replaces an Antigravity reply snapshot with the last narration, even when it carries tool calls', async () => {
    const e = await shipped(line({ step_index: 0, type: 'USER_INPUT', content: 'Inspect the orchard.' }) +
      line({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Inspecting the orchard.' }), 'antigravity');
    const replies = async () => (await readFixtureRecords(e.serverEnv, 'proj_1', SESSION)).filter(row => row.k === 'reply').map(row => row.text);
    expect(await replies()).toEqual(['Inspecting the orchard.']);
    const next = NOW + TRANSCRIPT_IDLE_MS + 2;
    await e.append(line({ step_index: 2, type: 'PLANNER_RESPONSE', content: 'The orchard has pears.', tool_calls: [{ name: 'read_file' }] }), next);
    await publishFixtureDocuments(e.serverEnv, next + TRANSCRIPT_IDLE_MS + 1);
    expect(await replies()).toEqual(['The orchard has pears.']);
  });
});
