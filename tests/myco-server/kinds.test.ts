import { PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { describe, it, expect } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';
import { KINDS, PROMPT_REFERENCE_COLUMNS, kindSpec, promptReferenceFields } from '@myco-server-worker/ingest/kinds.js';
import { MAX_BLOB_BYTES, TRANSCRIPT_PARSE_ADAPTER } from '@myco-server-worker/constants.js';
import { sha256HexOf, utf8 } from '@myco-server-worker/hash.js';
import { blobPost, bytesWritten, count, envelope, memberPost, sqliteEnv, TEXT_MEDIA_TYPE, uuid } from './helpers/fixtures.js';

const json = async (res: Response) => res.json() as Promise<Record<string, unknown>>;

/** A fixture per kind: the payload and the typed table row it must produce. */
const FIXTURES: Record<string, { payload: Record<string, unknown>; table: string | null }> = {
  'session.start': { payload: { agent: 'claude-code', branch: 'main', startedAt: 900, originPath: '/t.jsonl', parentSessionId: 'sess_0', parentReason: 'fork' }, table: 'sessions' },
  prompt: { payload: { promptId: uuid(2), text: 'hi', origin: 'user', threadId: uuid(30) }, table: 'events' },
  'session.end': { payload: { endedAt: 5_000 }, table: 'sessions' },
  'tool.use': { payload: { toolCallId: uuid(3), promptId: uuid(2), toolName: 'Read', input: { path: '/x' }, output: 'ok', durationMs: 5, filesAffected: ['/x'], success: true, mycoTool: 'myco_search', mycoOp: 'get', canopyInjectionTokens: 12 }, table: 'tool_calls' },
  'tool.failure': { payload: { toolCallId: uuid(4), toolName: 'Bash', input: { cmd: 'x' }, success: false, errorMessage: 'boom' }, table: 'tool_calls' },
  response: { payload: { responseId: uuid(5), promptId: uuid(2), text: 'done' }, table: 'responses' },
  plan: { payload: { planKey: uuid(6), title: 'P', content: '# plan', status: 'active', tags: ['a', 'b'] }, table: 'plans' },
  attachment: { payload: { attachmentId: uuid(7), promptId: uuid(2), blob: '', description: 'shot' }, table: 'attachments' },
  'transcript.segment': { payload: { transcriptId: `tx_${'0'.repeat(32)}`, baseOffset: 0, length: 0, blob: '', agent: 'claude-code' }, table: 'transcript_segments' },
  'compaction.pre': { payload: { trigger: 'auto', summary: 's' }, table: null },
  'compaction.post': { payload: { trigger: 'auto', summary: 's' }, table: null },
  'subagent.start': { payload: { subagentId: uuid(8), agentType: 'Explore', parentPromptId: uuid(2) }, table: null },
  'subagent.stop': { payload: { subagentId: uuid(8) }, table: null },
  'stop.failure': { payload: { message: 'x', data: { code: 1 } }, table: null },
  'task.completed': { payload: { message: 'done', data: { id: 't1' } }, table: null },
  notification: { payload: { message: 'hey', level: 'info' }, table: null },
  turn: { payload: { phase: 'end', promptId: uuid(2), headSha: 'a'.repeat(40) }, table: 'knowledge_git_provenance' },
  'context.delivered': { payload: { receiptId: uuid(4), answerId: uuid(5), renderedIn: uuid(2) }, table: null },
  error: { payload: { message: 'bad', data: { stack: 's' } }, table: null },
};

async function member(env: ReturnType<typeof sqliteEnv>, project = 'proj_1', machine = 'machine_1') {
  return issueMemberToken(env.db, { memberId: `mem_${machine}`, machineId: machine }, Date.now());
}

/** Uploads bytes as a blob for the token and returns the key. */
async function upload(env: ReturnType<typeof sqliteEnv>, token: string, bytes: Uint8Array<ArrayBuffer>, mediaType = TEXT_MEDIA_TYPE): Promise<string> {
  const key = await sha256HexOf(bytes);
  const res = await worker.fetch(blobPost(token, key, bytes, mediaType), env.env);
  expect((await json(res)).stored).toBe(true);
  return key;
}

describe('kind catalogue', () => {
  it('stores every capture kind and acknowledges its projection', async () => {
    expect(Object.keys(FIXTURES).sort()).toEqual(KINDS.map(kind => kind.name).sort());
    const e = sqliteEnv();
    const t = await member(e);
    const bytes = utf8('screenshot-bytes');
    const key = await upload(e, t.token, bytes, 'image/png');
    const segBytes = utf8('{"line":1}\n');
    const segKey = await upload(e, t.token, segBytes);
    let n = 100;
    for (const spec of KINDS) {
      const fixture = FIXTURES[spec.name];
      const payload = { ...fixture.payload };
      if (spec.name === 'attachment') payload.blob = key;
      if (spec.name === 'transcript.segment') { payload.blob = segKey; payload.length = segBytes.byteLength; }
      const res = await worker.fetch(memberPost(t.token, envelope({ eventId: uuid(n++), kind: spec.name, createdAt: 1_000 + n, payload })), e.env);
      const body = await json(res);
      expect({ kind: spec.name, body }).toMatchObject({
        kind: spec.name, body: { persisted: true, ...(fixture.table && { projected: true }) },
      });
    }
    expect(count(e.sqlite, 'events')).toBe(KINDS.length);
  });

  it('refuses, for every kind with a blob-key field, a reference to an absent key, leaving no row and no charge', async () => {
    const e = sqliteEnv();
    const t = await member(e);
    const absent = 'c'.repeat(64);
    let n = 300;
    const driven: string[] = [];
    for (const spec of KINDS) {
      const fields = Object.entries(spec.fields).filter(([, f]) => f.bound.type === 'blobKey').map(([field]) => field);
      for (const field of fields) {
        driven.push(`${spec.name}.${field}`);
        const base = { ...FIXTURES[spec.name].payload };
        for (const pair of [spec.exactlyOne, spec.atMostOne]) if (pair && pair[1] === field) delete base[pair[0]];
        if (spec.name === 'transcript.segment') base.length = 9;
        const extra = spec.name === 'transcript.segment' ? { transcript: { size: 0, segmentCount: 0 } } : {};
        const missing = await json(await worker.fetch(memberPost(t.token, envelope({ eventId: uuid(n++), kind: spec.name, payload: { ...base, [field]: absent } })), e.env));
        expect(missing).toMatchObject({ persisted: false, code: 'blob_absent', final: false, ...extra });
      }
    }
    expect(driven.sort()).toEqual([
      'attachment.blob', 'compaction.post.blob', 'compaction.pre.blob', 'plan.blob', 'prompt.blob',
      'response.blob', 'tool.failure.blob', 'tool.failure.outputBlob', 'tool.use.blob', 'tool.use.outputBlob',
      'transcript.segment.blob',
    ]);
    expect(count(e.sqlite, 'events')).toBe(0);
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(0);
  });

  it('refuses a payload whose keys come from the object prototype', async () => {
    const e = sqliteEnv();
    const t = await member(e);
    const payload = { promptId: uuid(2), text: 'x', origin: 'user', ['__proto__']: 'x' };
    expect(await json(await worker.fetch(memberPost(t.token, envelope({ payload })), e.env)))
      .toMatchObject({ persisted: false, code: 'unknown_field' });
    expect(count(e.sqlite, 'events')).toBe(0);
  });

  it('refuses a member claiming the parser\'s producer over the public capture route, storing nothing', async () => {
    const e = sqliteEnv();
    const t = await member(e);
    const forged = envelope({ eventId: uuid(9), producer: { adapter: TRANSCRIPT_PARSE_ADAPTER, version: '1' } });

    expect(await json(await worker.fetch(memberPost(t.token, forged), e.env))).toEqual({
      persisted: false, code: 'invalid_field', final: true,
      reason: `producer.adapter ${TRANSCRIPT_PARSE_ADAPTER} is reserved for the Deployment's transcript parser`,
    });
    expect((e.sqlite.query(`SELECT COUNT(*) c FROM events WHERE producer_adapter = ?`).get(TRANSCRIPT_PARSE_ADAPTER) as any).c).toBe(0);
  });

  it('refuses a reference to an absent blob, leaving no row and no charge; the same event id succeeds once the blob exists, whatever media type the blob carries', async () => {
    const e = sqliteEnv();
    const t = await member(e);
    const bytes = utf8('a long prompt');
    const key = await sha256HexOf(bytes);
    const spilled = envelope({ eventId: uuid(40), payload: { promptId: uuid(41), blob: key, origin: 'user' } });
    expect(await json(await worker.fetch(memberPost(t.token, spilled), e.env))).toEqual({ persisted: false, code: 'blob_absent', final: false, reason: `blob not present: ${key}` });
    expect(count(e.sqlite, 'events')).toBe(0);
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(0);
    const png = await upload(e, t.token, utf8('png-bytes'), 'image/png');
    expect(await json(await worker.fetch(memberPost(t.token, envelope({ eventId: uuid(42), payload: { promptId: uuid(43), blob: png, origin: 'user' } })), e.env))).toEqual({ persisted: true, projected: true });
    await upload(e, t.token, bytes);
    expect(await json(await worker.fetch(memberPost(t.token, spilled), e.env))).toEqual({ persisted: true, projected: true });
    expect(e.sqlite.query(`SELECT json_extract(payload,'$.blob') AS blob_key FROM events WHERE kind='prompt' AND json_extract(payload,'$.promptId')=?`).get(uuid(41))).toEqual({blob_key:key});
    expect((e.sqlite.query(`SELECT blob_key FROM events WHERE event_id = ?`).get(uuid(40)) as any).blob_key).toBe(key);
    const att = envelope({ eventId: uuid(44), kind: 'attachment', payload: { attachmentId: uuid(45), blob: 'b'.repeat(64) } });
    expect(await json(await worker.fetch(memberPost(t.token, att), e.env))).toEqual({ persisted: false, code: 'blob_absent', final: false, reason: `blob not present: ${'b'.repeat(64)}` });
    expect(count(e.sqlite, 'events')).toBe(2);
  });

  it('refuses cross-project and unverified member references, and admits the same event after that member verifies an upload', async () => {
    const e = sqliteEnv();
    const t1 = await member(e);
    const t3 = await member(e, 'proj_1', 'machine_3');
    const t2 = await member(e, 'proj_2', 'machine_2');
    const key = await upload(e, t1.token, utf8('shared'), 'image/png');
    const shared = envelope({ eventId: uuid(50), sessionId: 'sess_3', kind: 'attachment', payload: { attachmentId: uuid(51), blob: key } });
    expect(await json(await worker.fetch(memberPost(t3.token, shared), e.env))).toEqual({ persisted: false, code: 'blob_absent', final: false, reason: `blob not present: ${key}` });
    expect(count(e.sqlite, 'events')).toBe(0);
    expect(count(e.sqlite, 'attachments')).toBe(0);
    expect(bytesWritten(e.sqlite, t3.tokenId)).toBe(0);
    expect(await upload(e, t3.token, utf8('shared'), 'image/png')).toBe(key);
    expect(await json(await worker.fetch(memberPost(t3.token, shared), e.env))).toEqual({ persisted: true, projected: true });
    expect(await json(await worker.fetch(memberPost(t2.token, envelope({ eventId: uuid(52), sessionId: 'sess_2', kind: 'attachment', payload: { attachmentId: uuid(53), blob: key } }), '/events', { [PROJECT_HEADER]: 'proj_2' }), e.env))).toEqual({ persisted: false, code: 'blob_absent', final: false, reason: `blob not present: ${key}` });
    expect((e.sqlite.query(`SELECT media_type FROM attachments`).get() as any).media_type).toBe('image/png');
  });

  it('upserts plans by client time so a retried older edit never regresses a newer one, and replaces tags atomically', async () => {
    const e = sqliteEnv();
    const t = await member(e);
    const v1 = envelope({ eventId: uuid(70), createdAt: 1_000, kind: 'plan', payload: { planKey: uuid(71), title: 'v1', content: 'one', tags: ['x'] } });
    const v2 = envelope({ eventId: uuid(72), createdAt: 2_000, kind: 'plan', payload: { planKey: uuid(71), title: 'v2', content: 'two', status: 'completed', tags: ['y', 'z'] } });
    expect(await json(await worker.fetch(memberPost(t.token, v2), e.env))).toEqual({ persisted: true, projected: true });
    expect(await json(await worker.fetch(memberPost(t.token, v1), e.env))).toEqual({ persisted: true, projected: true });
    expect(e.sqlite.query(`SELECT title, content, status, updated_at, created_at FROM plans`).get()).toEqual({ title: 'v2', content: 'two', status: 'completed', updated_at: 2_000, created_at: 1_000 });
    expect(e.sqlite.query(`SELECT tag FROM tags ORDER BY tag`).all()).toEqual([{ tag: 'y' }, { tag: 'z' }]);
    expect(count(e.sqlite, 'events')).toBe(2);
    const spilled = utf8('# very long plan');
    const key = await upload(e, t.token, spilled);
    const v3 = envelope({ eventId: uuid(73), createdAt: 3_000, kind: 'plan', payload: { planKey: uuid(71), blob: key } });
    expect(await json(await worker.fetch(memberPost(t.token, v3), e.env))).toEqual({ persisted: true, projected: true });
    expect(e.sqlite.query(`SELECT content, blob_key, content_hash, status FROM plans`).get()).toEqual({ content: null, blob_key: key, content_hash: key, status: 'completed' });
    expect(count(e.sqlite, 'tags')).toBe(0);
  });

  it('keeps a plan\'s prompt and administrator: a create names its prompt, an update without one keeps it, identical content advances the rank, and changed content clears the administrator', async () => {
    const e = sqliteEnv();
    const t = await member(e);
    await worker.fetch(memberPost(t.token, envelope({ eventId: uuid(90), payload: { promptId: uuid(91), text: 'hi', origin: 'user' } })), e.env);
    const create = envelope({ eventId: uuid(92), createdAt: 1_000, kind: 'plan', payload: { planKey: uuid(93), promptId: uuid(91), title: 'p', content: 'one', status: 'active' } });
    expect(await json(await worker.fetch(memberPost(t.token, create), e.env))).toEqual({ persisted: true, projected: true });
    const row = () => e.sqlite.query(`SELECT prompt_id, updated_by, status, content, event_id, updated_at FROM plans`).get() as Record<string, unknown>;
    expect(row()).toEqual({ prompt_id: uuid(91), updated_by: null, status: 'active', content: 'one', event_id: uuid(92), updated_at: 1_000 });
    // Identical content advances its accepted rank and retains administrator attribution.
    e.sqlite.run("UPDATE plans SET updated_by = 'mem_x', updated_at = 1500 WHERE plan_key = ?", [uuid(93)]);
    const same = envelope({ eventId: uuid(94), createdAt: 2_000, kind: 'plan', payload: { planKey: uuid(93), title: 'p', content: 'one' } });
    expect(await json(await worker.fetch(memberPost(t.token, same), e.env))).toEqual({ persisted: true, projected: true });
    expect(row()).toMatchObject({ event_id: uuid(94), updated_at: 2_000, updated_by: 'mem_x' });
    // An administrative edit names its member; a newer capture with new content clears it and keeps the prompt the row already names.
    e.sqlite.run(`UPDATE plans SET status = 'completed', updated_by = 'mem_x', updated_at = 2_500 WHERE plan_key = ?`, [uuid(93)]);
    const newer = envelope({ eventId: uuid(95), createdAt: 3_000, kind: 'plan', payload: { planKey: uuid(93), content: 'two' } });
    expect(await json(await worker.fetch(memberPost(t.token, newer), e.env))).toEqual({ persisted: true, projected: true });
    expect(row()).toEqual({ prompt_id: uuid(91), updated_by: null, status: 'completed', content: 'two', event_id: uuid(95), updated_at: 3_000 });
    // A prompt another machine captured is refused as a plan's origin.
    const t3 = await member(e, 'proj_1', 'machine_3');
    const foreign = envelope({ eventId: uuid(96), sessionId: 'sess_3', createdAt: 4_000, kind: 'plan', payload: { planKey: uuid(93), promptId: uuid(91), content: 'three' } });
    expect(await json(await worker.fetch(memberPost(t3.token, foreign), e.env))).toEqual({ persisted: false, code: 'identity_mismatch', final: true, reason: 'machine identity mismatch' });
  });

  it('binds continued rows to the first inserter\'s machine: another machine\'s token is refused on the session and the transcript, storing nothing — and updates a plan, a Project-shared row, keeping the first machine and recording its own credential', async () => {
    const e = sqliteEnv();
    const t1 = await member(e);
    const t3 = await member(e, 'proj_1', 'machine_3');
    await worker.fetch(memberPost(t1.token, envelope({ eventId: uuid(80), kind: 'session.start', payload: { agent: 'claude-code' } })), e.env);
    const foreign = envelope({ eventId: uuid(81), kind: 'session.start', payload: { agent: 'codex' } });
    expect(await json(await worker.fetch(memberPost(t3.token, foreign), e.env))).toEqual({ persisted: false, code: 'identity_mismatch', final: true, reason: 'machine identity mismatch' });
    expect(await json(await worker.fetch(memberPost(t3.token, envelope({ eventId: uuid(82), payload: { promptId: uuid(83), text: 'x', origin: 'user' } })), e.env))).toEqual({ persisted: false, code: 'identity_mismatch', final: true, reason: 'machine identity mismatch' });
    await worker.fetch(memberPost(t1.token, envelope({ eventId: uuid(84), kind: 'plan', payload: { planKey: uuid(85), content: 'mine' } })), e.env);
    const theirs = envelope({ eventId: uuid(86), sessionId: 'sess_3', kind: 'plan', createdAt: 2_000, payload: { planKey: uuid(85), content: 'theirs' } });
    expect(await json(await worker.fetch(memberPost(t3.token, theirs), e.env))).toEqual({ persisted: true, projected: true });
    const seg = utf8('seg');
    const key = await upload(e, t1.token, seg);
    const tx = `tx_${'a'.repeat(32)}`;
    await worker.fetch(memberPost(t1.token, envelope({ eventId: uuid(87), kind: 'transcript.segment', payload: { transcriptId: tx, baseOffset: 0, length: seg.byteLength, blob: key } })), e.env);
    const append = await json(await worker.fetch(memberPost(t3.token, envelope({ eventId: uuid(88), sessionId: 'sess_3', kind: 'transcript.segment', payload: { transcriptId: tx, baseOffset: seg.byteLength, length: seg.byteLength, blob: key } })), e.env));
    expect(append).toEqual({ persisted: false, code: 'identity_mismatch', final: true, reason: 'machine identity mismatch' });
    expect(count(e.sqlite, 'events')).toBe(4);
    expect(bytesWritten(e.sqlite, t3.tokenId)).toBe(new TextEncoder().encode(JSON.stringify(theirs)).byteLength);
    expect(e.sqlite.query(`SELECT agent FROM sessions WHERE session_id = 'sess_1'`).get()).toEqual({ agent: 'claude-code' });
    expect(e.sqlite.query(`SELECT content, machine_id, session_id, token_id FROM plans`).get()).toEqual({ content: 'theirs', machine_id: 'machine_1', session_id: 'sess_1', token_id: t3.tokenId });
  });

  it('is the offset authority for transcripts: append, duplicate, overlap, and gap each carry the held size', async () => {
    const e = sqliteEnv();
    const t = await member(e);
    const a = utf8('first-line\n');
    const b = utf8('second\n');
    const ka = await upload(e, t.token, a);
    const kb = await upload(e, t.token, b);
    const tx = `tx_${'b'.repeat(32)}`;
    const seg = (n: number, baseOffset: number, blob: string, length: number) =>
      memberPost(t.token, envelope({ eventId: uuid(90 + n), kind: 'transcript.segment', payload: { transcriptId: tx, baseOffset, length, blob } }));
    expect(await json(await worker.fetch(seg(0, 0, ka, a.byteLength), e.env))).toEqual({ persisted: true, projected: true, transcript: { size: a.byteLength, segmentCount: 1 } });
    expect(await json(await worker.fetch(seg(1, a.byteLength + 5, kb, b.byteLength), e.env))).toEqual({ persisted: false, code: 'offset_gap', final: false, reason: 'transcript offset gap', transcript: { size: a.byteLength, segmentCount: 1 } });
    expect(await json(await worker.fetch(seg(2, 0, ka, a.byteLength), e.env))).toEqual({ persisted: true, duplicate: true, transcript: { size: a.byteLength, segmentCount: 1 } });
    const overlap = await json(await worker.fetch(seg(3, 0, kb, b.byteLength), e.env));
    // What the answer says of a held segment names no bytes to read.
    for (const blob of (overlap.transcript as { held: object[] }).held.flatMap((held): unknown[] => Object.values(held)).filter((value) => typeof value === 'string')) {
      expect(await json(await worker.fetch(memberPost(t.token, envelope({ eventId: uuid(97), sessionId: 'sess_2', payload: { promptId: uuid(98), blob, origin: 'user' } })), e.env))).toMatchObject({ persisted: false, code: 'invalid_field' });
    }
    expect(overlap).toEqual({ persisted: false, code: 'offset_overlap', final: false, reason: 'transcript offset overlap', transcript: { size: a.byteLength, segmentCount: 1, lastOffset: 0, held: [{ baseOffset: 0, length: a.byteLength, digestPrefix: ka.slice(0, 32) }] } });
    expect(await json(await worker.fetch(seg(4, a.byteLength, kb, b.byteLength + 1), e.env))).toEqual({ persisted: false, code: 'blob_length_mismatch', final: true, reason: 'blob size does not match length', transcript: { size: a.byteLength, segmentCount: 1 } });
    expect(await json(await worker.fetch(seg(5, a.byteLength, kb, b.byteLength), e.env))).toEqual({ persisted: true, projected: true, transcript: { size: a.byteLength + b.byteLength, segmentCount: 2 } });
    expect(count(e.sqlite, 'events')).toBe(2);
    expect(count(e.sqlite, 'transcript_segments')).toBe(2);
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(a.byteLength + b.byteLength + [0, 5].reduce((sum, n) => sum + new TextEncoder().encode(JSON.stringify(envelope({ eventId: uuid(90 + n), kind: 'transcript.segment', payload: { transcriptId: tx, baseOffset: n === 0 ? 0 : a.byteLength, length: n === 0 ? a.byteLength : b.byteLength, blob: n === 0 ? ka : kb } }))).byteLength, 0));
  });

  it('binds referenced prompts to the machine that owns their session: another machine\'s token cannot merge, time, join to, or parent onto them, and sees no oracle', async () => {
    const e = sqliteEnv();
    const t1 = await member(e);
    const t3 = await member(e, 'proj_1', 'machine_3');
    const promptId = uuid(400);
    const own = envelope({ eventId: uuid(401), createdAt: 1_000, payload: { promptId, text: 'secret', origin: 'user' } });
    expect(await json(await worker.fetch(memberPost(t1.token, own), e.env))).toEqual({ persisted: true, projected: true });
    const before = e.sqlite.query(`SELECT payload FROM events WHERE kind='prompt'`).all();
    const attacks: [string, Record<string, unknown>][] = [
      ['prompt', { promptId, text: 'secret', origin: 'user', promptKind: 'system', threadId: uuid(402), threadLabel: 'x' }],
      ['prompt', { promptId, text: 'guess', origin: 'user' }],
      ['response', { responseId: uuid(403), promptId, text: 'r' }],
      ['tool.use', { toolCallId: uuid(404), promptId, toolName: 'Read', input: {}, success: true }],
      ['prompt', { promptId: uuid(405), text: 'child', origin: 'user', parentPromptId: promptId }],
      ['subagent.start', { subagentId: uuid(406), parentPromptId: promptId }],
    ];
    let n = 410;
    for (const [kind, payload] of attacks) {
      const res = await json(await worker.fetch(memberPost(t3.token, envelope({ eventId: uuid(n++), sessionId: 'sess_3', kind, createdAt: 9_000, payload })), e.env));
      expect({ kind, res }).toEqual({ kind, res: { persisted: false, code: 'identity_mismatch', final: true, reason: 'machine identity mismatch' } });
    }
    expect(e.sqlite.query(`SELECT payload FROM events WHERE kind='prompt'`).all()).toEqual(before);
    expect(count(e.sqlite, 'events')).toBe(1);
    expect(bytesWritten(e.sqlite, t3.tokenId)).toBe(0);
    for (const kind of KINDS) {
      for (const [field, spec] of Object.entries(kind.fields)) {
        if (/prompt_?id$/i.test(field) || (spec.column && (PROMPT_REFERENCE_COLUMNS as readonly string[]).includes(spec.column))) {
          expect(promptReferenceFields(kind)).toContain(field);
        }
      }
    }
    expect(promptReferenceFields(kindSpec('subagent.start')!)).toEqual(['parentPromptId']);
    expect(promptReferenceFields(kindSpec('prompt')!).sort()).toEqual(['parentPromptId', 'promptId']);
  });

  it('refuses a zero-length segment and never advances a transcript without its bytes', async () => {
    const e = sqliteEnv();
    const t = await member(e);
    const tx = `tx_${'c'.repeat(32)}`;
    const zero = await json(await worker.fetch(memberPost(t.token, envelope({ eventId: uuid(420), kind: 'transcript.segment', payload: { transcriptId: tx, baseOffset: 0, length: 0, blob: 'a'.repeat(64) } })), e.env));
    expect(zero).toEqual({ persisted: false, code: 'invalid_field', final: true, reason: `length must be an integer between 1 and ${MAX_BLOB_BYTES}` });
    const a = utf8('ten-bytes!');
    const ka = await upload(e, t.token, a);
    expect(await json(await worker.fetch(memberPost(t.token, envelope({ eventId: uuid(421), kind: 'transcript.segment', payload: { transcriptId: tx, baseOffset: 0, length: a.byteLength, blob: ka } })), e.env))).toEqual({ persisted: true, projected: true, transcript: { size: a.byteLength, segmentCount: 1 } });
    const same = await json(await worker.fetch(memberPost(t.token, envelope({ eventId: uuid(422), kind: 'transcript.segment', payload: { transcriptId: tx, baseOffset: 0, length: a.byteLength, blob: ka } })), e.env));
    expect(same).toEqual({ persisted: true, duplicate: true, transcript: { size: a.byteLength, segmentCount: 1 } });
    expect(e.sqlite.query(`SELECT size, segment_count FROM transcripts`).get()).toEqual({ size: a.byteLength, segment_count: 1 });
    expect((e.sqlite.query(`SELECT SUM(length) s FROM transcript_segments`).get() as any).s).toBe(a.byteLength);
  });

  it('writes nothing for any kind whose raw row is refused: every projection and side write lands only with the row this request stored', async () => {
    const e = sqliteEnv();
    const t = await member(e);
    expect((await json(await worker.fetch(memberPost(t.token, envelope({ eventId: uuid(950) })), e.env))).persisted).toBe(true);
    // The session is deleted, so the raw insert of every later event naming it is refused.
    e.sqlite.query(`INSERT INTO session_tombstones (project_id, session_id, reason, created_at, created_by) VALUES ('proj_1', 'sess_1', 'deleted', 1, 'test')`).run();
    const written = ['events', 'sessions', 'projects', 'plans', 'tags', 'attachments', 'transcripts', 'transcript_segments', 'knowledge_git_provenance',
      'session_lifecycle_facts', 'spore_injections', 'prompt_context_answers', 'session_injections', 'member_credentials'];
    const rows = () => written.map((table) => e.sqlite.query(`SELECT * FROM ${table}`).all());
    const before = rows();
    let n = 951;
    const refusals: Record<string, unknown>[] = [];
    for (const spec of KINDS) {
      // The catalogue fixtures leave a required blob and a segment's length to the test that drives them.
      const payload = { ...FIXTURES[spec.name].payload, ...(spec.fields.blob?.required === true ? { blob: 'a'.repeat(64) } : {}),
        ...(spec.name === 'transcript.segment' ? { length: 9 } : {}) };
      const res = await json(await worker.fetch(memberPost(t.token, envelope({ eventId: uuid(n++), kind: spec.name, payload })), e.env));
      refusals.push({ kind: spec.name, persisted: res.persisted, code: res.code });
    }
    expect(refusals).toEqual(KINDS.map((spec) => ({ kind: spec.name, persisted: false, code: 'session_tombstoned' })));
    expect(rows()).toEqual(before);
  });

  it('settles session facts and plans on the ranked winner alone across opposite arrival orders, so no other event fills a field the winner lacks', async () => {
    // Every column of a merged row is the ranked winner's — an absent field included — so the row is a function of the
    // set of events and never of their arrival order. Two-event replays cannot see a fill from a non-winner; three can.
    const facts = [
      envelope({ eventId: uuid(970), createdAt: 1_000, kind: 'session.start', payload: { agent: 'a', startedAt: 100 } }),
      envelope({ eventId: uuid(971), createdAt: 1_000, kind: 'session.start', payload: { agent: 'b', startedAt: 200, branch: 'x' } }),
      envelope({ eventId: uuid(972), createdAt: 1_000, kind: 'session.start', payload: { agent: 'c', startedAt: 300, branch: 'y', originPath: '/c.jsonl' } }),
      envelope({ eventId: uuid(973), createdAt: 1_000, kind: 'session.start', payload: { agent: 'd', startedAt: 150, parentSessionId: 'sess_p', parentReason: 'fork' } }),
    ];
    const plans = [
      envelope({ eventId: uuid(1000), createdAt: 100, kind: 'plan', payload: { planKey: uuid(1010), title: 't1', content: 'c1', tags: ['a'] } }),
      envelope({ eventId: uuid(1001), createdAt: 200, kind: 'plan', payload: { planKey: uuid(1010), content: 'c2', status: 'completed', tags: [] } }),
      envelope({ eventId: uuid(1002), createdAt: 150, kind: 'plan', payload: { planKey: uuid(1010), title: 't3', content: 'c3', originPath: '/p.md', tags: ['b', 'c'] } }),
      envelope({ eventId: uuid(1003), createdAt: 50, kind: 'plan', payload: { planKey: uuid(1010), title: 't4', content: 'c4', status: 'abandoned', tags: ['d'] } }),
    ];
    const settled = async (order: number[]) => {
      const e = sqliteEnv();
      const t = await member(e);
      for (const family of [facts, plans]) {
        for (const i of order) expect((await json(await worker.fetch(memberPost(t.token, family[i]), e.env))).persisted).toBe(true);
      }
      return {
        session: e.sqlite.query(`SELECT agent, branch, started_at, origin_path, parent_session_id, parent_reason, facts_event_id FROM sessions`).get(),
        plan: e.sqlite.query(`SELECT event_id, title, content, status, origin_path, created_at, updated_at FROM plans`).get(),
        tags: e.sqlite.query(`SELECT tag FROM tags ORDER BY tag`).all(),
      };
    };
    for (const order of [[2, 0, 1, 3], [3, 1, 0, 2]]) {
      expect(await settled(order)).toEqual({
        session: { agent: 'a', branch: null, started_at: 100, origin_path: null, parent_session_id: null, parent_reason: null, facts_event_id: uuid(970) },
        plan: { event_id: uuid(1001), title: null, content: 'c2', status: 'completed', origin_path: null, created_at: 50, updated_at: 200 },
        tags: [],
      });
    }
  });

  it('never moves a transcript on a replay: the same event id, an older segment, and another machine all leave size and segment count alone (a stored event is read through its session\'s machine, so a foreign replay is refused, not answered duplicate)', async () => {
    const e = sqliteEnv();
    const t = await member(e);
    const other = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now());
    const tx = `tx_${'b'.repeat(32)}`;
    const a = utf8('{"a":1}\n');
    const b = utf8('{"b":2}\n');
    const ka = await upload(e, t.token, a);
    const kb = await upload(e, t.token, b);
    const seg = (eventId: string, baseOffset: number, length: number, blob: string) =>
      envelope({ eventId, kind: 'transcript.segment', payload: { transcriptId: tx, baseOffset, length, blob } });
    const evA = seg(uuid(600), 0, a.byteLength, ka);
    const evB = seg(uuid(601), a.byteLength, b.byteLength, kb);
    expect(await json(await worker.fetch(memberPost(t.token, evA), e.env))).toEqual({ persisted: true, projected: true, transcript: { size: a.byteLength, segmentCount: 1 } });
    expect(await json(await worker.fetch(memberPost(t.token, evB), e.env))).toEqual({ persisted: true, projected: true, transcript: { size: a.byteLength + b.byteLength, segmentCount: 2 } });
    const settled = { size: a.byteLength + b.byteLength, segment_count: 2 };
    expect(e.sqlite.query(`SELECT size, segment_count FROM transcripts`).get()).toEqual(settled);

    expect((await json(await worker.fetch(memberPost(t.token, evB), e.env))).duplicate).toBe(true);
    expect(e.sqlite.query(`SELECT size, segment_count FROM transcripts`).get()).toEqual(settled);
    expect((await json(await worker.fetch(memberPost(t.token, evA), e.env))).duplicate).toBe(true);
    expect(e.sqlite.query(`SELECT size, segment_count FROM transcripts`).get()).toEqual(settled);
    const foreignReplay = await json(await worker.fetch(memberPost(other.token, evA), e.env));
    expect(foreignReplay).toEqual({ persisted: false, code: 'identity_mismatch', final: true, reason: 'machine identity mismatch' });
    expect(e.sqlite.query(`SELECT size, segment_count FROM transcripts`).get()).toEqual(settled);
    const foreignFresh = await json(await worker.fetch(memberPost(other.token, seg(uuid(603), a.byteLength + b.byteLength, a.byteLength, ka)), e.env));
    expect(foreignFresh).toEqual({ persisted: false, code: 'identity_mismatch', final: true, reason: 'machine identity mismatch' });
    expect(e.sqlite.query(`SELECT size, segment_count FROM transcripts`).get()).toEqual(settled);

    const c = utf8('{"c":3}\n');
    const kc = await upload(e, t.token, c);
    expect(await json(await worker.fetch(memberPost(t.token, seg(uuid(602), a.byteLength + b.byteLength, c.byteLength, kc)), e.env)))
      .toEqual({ persisted: true, projected: true, transcript: { size: a.byteLength + b.byteLength + c.byteLength, segmentCount: 3 } });
    expect((e.sqlite.query(`SELECT SUM(length) s FROM transcript_segments`).get() as any).s).toBe(a.byteLength + b.byteLength + c.byteLength);
  });

  it('projects nothing for an unstored event and re-derives identically when the log is replayed in reverse', async () => {
    const e = sqliteEnv();
    const t = await member(e);
    const events = [
      envelope({ eventId: uuid(200), createdAt: 1_000, kind: 'session.start', payload: { agent: 'claude-code' } }),
      envelope({ eventId: uuid(201), createdAt: 1_100, payload: { promptId: uuid(210), text: 'q', origin: 'user' } }),
      envelope({ eventId: uuid(206), createdAt: 1_150, payload: { promptId: uuid(210), text: 'q', origin: 'user', promptKind: 'user' } }),
      envelope({ eventId: uuid(202), createdAt: 1_200, kind: 'tool.use', payload: { toolCallId: uuid(211), promptId: uuid(210), toolName: 'Read', input: {}, success: true } }),
      envelope({ eventId: uuid(203), createdAt: 1_300, kind: 'response', payload: { responseId: uuid(212), promptId: uuid(210), text: 'a' } }),
      envelope({ eventId: uuid(204), createdAt: 1_400, kind: 'plan', payload: { planKey: uuid(213), content: 'p', tags: ['t'] } }),
      envelope({ eventId: uuid(207), createdAt: 1_450, kind: 'plan', payload: { planKey: uuid(213), content: 'p2', status: 'completed', tags: ['u'] } }),
      envelope({ eventId: uuid(205), createdAt: 1_500, kind: 'session.end', payload: {} }),
    ];
    for (const ev of events) expect((await json(await worker.fetch(memberPost(t.token, ev), e.env))).persisted).toBe(true);
    const snapshot = (env: ReturnType<typeof sqliteEnv>) =>
      ['sessions', 'plans', 'tags', 'transcripts', 'transcript_segments'].map((table) => env.sqlite.query(`SELECT * FROM ${table}`).all().map((r: any) => { const { received_at, token_id, event_id, first_received_at, last_received_at, last_live_received_at, latest_activity_at, created_by_token_id, ...rest } = r; return rest; }));
    expect(e.sqlite.query(`SELECT created_at, updated_at, content FROM plans`).get()).toEqual({ created_at: 1_400, updated_at: 1_450, content: 'p2' });
    const forward = snapshot(e);
    const e2 = sqliteEnv();
    const t2 = await member(e2);
    for (const ev of [...events].reverse()) expect((await json(await worker.fetch(memberPost(t2.token, ev), e2.env))).persisted).toBe(true);
    for (const ev of events) await worker.fetch(memberPost(t2.token, ev), e2.env);
    expect(snapshot(e2)).toEqual(forward);
    expect(e2.sqlite.query(`SELECT agent, ended_at FROM sessions`).get()).toEqual({ agent: 'claude-code', ended_at: 1_500 });
  });
});
