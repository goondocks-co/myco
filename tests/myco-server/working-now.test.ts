import { readDirectory, readPageChunk } from '@myco-server-worker/content/document-reader.js';
/**
 * A session working now (#1531): a turn opens when its prompt asks for context and closes when its own end arrives. A late
 * end closes no newer turn, the stamp never holds up the prompt, and a turn's reply is published once, whole.
 */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';
import { MAX_CLOCK_SKEW_MS } from '@myco-server-worker/constants.js';
import { blobPost, envelope, publishFixtureDocuments, readFixtureRecords, memberHeaders, memberPost, recordingDeferred, sqliteEnv, uuid } from './helpers/fixtures.js';
import { sha256HexOf, utf8 } from '@myco-server-worker/hash.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import { changingAtStatement, failingStatement, hangingStatement } from './helpers/store-faults.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';

/** A store whose turn-stamp calls never finish. `landed` is true once that stamp was reached. The prompt answers before it. */
function stallingTurn(db: RelationalStore): { store: RelationalStore; landed(): boolean } {
  const first = hangingStatement(db, 'sessions.startTurn');
  const second = hangingStatement(first.store, 'sessions.startTurnFromEvent');
  return { store: second.store, landed: () => first.landed() || second.landed() };
}

/** A prompt id as the member mints one: a UUIDv7 whose timestamp is `at`. */
const promptIdAt = (at: number): string => {
  const hex = at.toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7abc-8def-${Math.floor(Math.random() * 2 ** 48).toString(16).padStart(12, '0')}`;
};

async function rig(agent = 'claude-code') {
  const e = sqliteEnv();
  const now = Date.now();
  const { token } = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
  const other = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, now);
  let next = 100;
  const event = async (over: Record<string, unknown>, as = token) => {
    const res = await worker.fetch(memberPost(as, envelope({ eventId: uuid(next += 1), ...over }), '/events'), e.env, e.deferred);
    await e.deferred.settle();
    return (await res.json()) as Record<string, unknown>;
  };
  const prompt = async (sessionId: string, promptId: string, over: { as?: string; env?: unknown; deferred?: ReturnType<typeof recordingDeferred> } = {}) => {
    const deferred = over.deferred ?? e.deferred;
    const res = await worker.fetch(new Request('https://s/context/prompt', {
      method: 'POST', headers: memberHeaders(over.as ?? token), body: JSON.stringify({ sessionId, promptId, text: 'let us keep going' }),
    }), (over.env ?? e.env) as never, deferred);
    const body = (await res.json()) as Record<string, unknown>;
    await deferred.settle();
    return { status: res.status, body };
  };
  const workingSince = (sessionId: string): number | null | undefined =>
    (e.sqlite.query(`SELECT working_since FROM sessions WHERE project_id = 'proj_1' AND session_id = ?`).get(sessionId) as { working_since: number | null } | null)?.working_since;
  const get = async (path: string) => {
    const res = await worker.fetch(new Request(`https://s${path}`, { headers: { cookie: await ownerCookie(e.db, Date.now()), 'cf-connecting-ip': '1.2.3.4' } }), { ...e.env, ...OWNER_ENV });
    return (await res.json()) as Record<string, any>;
  };
  // A session the member registered, and a prompt of it a response can answer.
  await event({ kind: 'session.start', sessionId: 'sess_1', createdAt: now - 120_000, payload: { agent, startedAt: now - 120_000 } });
  await event({ sessionId: 'sess_1', createdAt: now - 110_000, payload: { promptId: uuid(2), text: 'hi', origin: 'user' } });
  const offsets = new Map<string, number>();
  const segment = async (sessionId: string, createdAt: number, channel = 'cli', text?: string, child?: string, source = child ?? sessionId) => {
    const bytes = utf8(text ?? `{"at":${createdAt},"session":"${sessionId}"}\n`);
    const transcriptId = `tx_${(await sha256HexOf(utf8(source))).slice(0, 32)}`;
    const baseOffset = offsets.get(transcriptId) ?? 0;
    offsets.set(transcriptId, baseOffset + bytes.byteLength);
    const key = await sha256HexOf(bytes);
    await worker.fetch(blobPost(token, key, bytes), e.env, e.deferred);
    return event({ kind: 'transcript.segment', sessionId, createdAt, channel, payload: { transcriptId, agent, role: child ? 'subagent' : 'primary', baseOffset, length: bytes.byteLength, blob: key } });
  };
  const workingRow = (sessionId: string) => e.sqlite.query(`SELECT working_since, last_turn_end_at FROM sessions WHERE project_id = 'proj_1' AND session_id = ?`).get(sessionId);
  async function replies(at = Date.now()) {
    await publishFixtureDocuments(e.serverEnv, at);
    return (await readFixtureRecords(e.serverEnv, 'proj_1', 'sess_1')).filter(row => row.k === 'reply').map(row => row.text).sort();
  }
  return { e, now, replies, token, other: other.token, event, prompt, workingSince, get, segment, workingRow };
}

describe('a session working now', () => {
  it('closes its turn by the turn\'s end, and never by an end older than the turn, as a spool drained at the next prompt carries', async () => {
    const r = await rig();
    const first = r.now - 60_000;
    await r.prompt('sess_1', promptIdAt(first));
    // The turn ends: its response lands, made after the turn started.
    await r.event({ kind: 'response', sessionId: 'sess_1', createdAt: first + 5_000, payload: { responseId: uuid(30), promptId: uuid(2), text: 'done' } });
    expect(r.workingSince('sess_1')).toBeNull();
    expect((await r.get('/api/projects/proj_1/sessions/sess_1')).session.working).toBe(false);

    // The next turn opens; the previous turn's end, spooled while the Deployment is out of reach, drains after it.
    const second = r.now - 30_000;
    await r.prompt('sess_1', promptIdAt(second));
    await r.event({ kind: 'response', sessionId: 'sess_1', createdAt: second - 10_000, payload: { responseId: uuid(31), promptId: uuid(2), text: 'late' } });
    expect(r.workingSince('sess_1')).toBe(second);
    // Its own end closes it.
    await r.event({ kind: 'response', sessionId: 'sess_1', createdAt: second + 1_000, payload: { responseId: uuid(32), promptId: uuid(2), text: 'done again' } });
    expect(r.workingSince('sess_1')).toBeNull();

    // The session's end closes a turn too, and a prompt older than the end opens none.
    await r.prompt('sess_1', promptIdAt(r.now - 20_000));
    await r.event({ kind: 'session.end', sessionId: 'sess_1', createdAt: r.now - 10_000, payload: { endedAt: r.now - 10_000 } });
    expect(r.workingSince('sess_1')).toBeNull();
    await r.prompt('sess_1', promptIdAt(r.now - 15_000));
    expect(r.workingSince('sess_1')).toBeNull();
  });

  it('opens no turn for a session the Deployment does not hold yet, nor for another machine\'s session', async () => {
    const r = await rig();
    // The first prompt of a session whose start has not reached the Deployment: no row is written for it.
    await r.prompt('sess_new', promptIdAt(r.now - 1_000));
    expect(r.workingSince('sess_new')).toBeUndefined();
    // Another machine's credential cannot mark this machine's session working.
    await r.prompt('sess_1', promptIdAt(r.now - 1_000), { as: r.other });
    expect(r.workingSince('sess_1')).toBeNull();
  });

  const assistant = (text: string, stop_reason?: string, id = text) =>
    JSON.stringify({ type: 'assistant', uuid: text, message: { id, stop_reason, content: [{ type: 'text', text }] } }) + '\n';
  const task = (type: string, turn_id = 'one') => ({ type: 'event_msg', payload: { type, turn_id } });
  const item = (role: string, text: string) => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
  const cases: [string, unknown[], unknown[]][] = [
    ['codex', [task('task_started'), item('user', 'ask'), item('assistant', 'A'), task('task_complete', 'other'), task('task_started')], [item('assistant', 'B'), task('task_complete')]],
    ['claude-code', [{ type: 'user', uuid: 'user', promptId: 'p', message: { content: 'ask' } }, JSON.parse(assistant('A'))], [JSON.parse(assistant('B', 'end_turn'))]],
  ];
  for (const [agent, first, last] of cases) it(`${agent} publishes one reply whether the member end arrives first or last`, async () => {
    for (const early of [true, false]) {
      const r = await rig(agent);
      const send = (lines: unknown[]) => r.segment('sess_1', r.now, 'cli', lines.map(line => JSON.stringify(line)).join('\n') + '\n');
      const end = () => r.event({ kind: 'turn', createdAt: r.now + 30_000, payload: { phase: 'end' } });
      await send(first);
      if (early) await end();
      expect(await r.replies()).toEqual([]);
      await send(last);
      const expected = 'A\n\nB';
      expect(await r.replies()).toEqual([expected]);
      if (!early) {
        await end();
        expect(await r.replies()).toEqual([expected]);
      }
    }
  });

  it('holds a tool-use reply and joins the closing message across parse windows', async () => {
    const r = await rig();
    const at = r.now - 60_000;
    await r.prompt('sess_1', promptIdAt(at));
    const iso = (t: number) => new Date(t).toISOString();
    // Session A's transcript as another session's backlog walk ships it mid-turn: the prompt, and a reply begun before a tool call.
    const lines = [
      { type: 'user', uuid: 'u1', promptId: 'p1', sessionId: 'sess_1', timestamp: iso(at), message: { role: 'user', content: 'run the long loop' } },
      { type: 'assistant', uuid: 'a1', sessionId: 'sess_1', timestamp: iso(at + 5_000), message: { role: 'assistant', content: [{ type: 'text', text: 'Running the loop now.' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 150' } }], stop_reason: 'tool_use' } },
    ];
    await r.segment('sess_1', at + 10_000, 'cli', lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    for (let pass = 0; pass < 5; pass += 1) if ((await publishFixtureDocuments(r.e.serverEnv, Date.now())).changed === 0) break;
    expect(r.e.sqlite.query(`SELECT COUNT(*) AS n FROM events WHERE session_id = 'sess_1' AND kind='response'`).get()).toEqual({ n: 0 });
    const transcript = r.e.sqlite.query<{transcript_id:string},[]>('SELECT transcript_id FROM transcripts').get()!;
    const directory = (await readDirectory(r.e.db,'proj_1','sess_1'))!;
    const chunks = await Promise.all([...directory.chunks.values()].filter(row=>row.kind==='page'||row.metadata===1).map(row=>readPageChunk(r.e.serverEnv,row)));
    const checkpoint = chunks.flatMap(chunk=>[...chunk.states]).find(([id])=>id===transcript.transcript_id)![1];
    expect((checkpoint.mycoParserState as {reply:{parts:{text:string}[]}}).reply.parts[0]!.text).toBe('Running the loop now.');
    expect(r.workingSince('sess_1')).toBe(at);
    await r.segment('sess_1', at + 20_000, 'cli',
      assistant('one', 'refusal', 'same') + assistant('foreign', 'end_turn').replace('{', '{"sessionId":"sess_2",') + assistant('two', 'refusal', 'same').padStart(70_000) + assistant('next', 'end_turn'));
    expect(await r.replies()).toEqual(['Running the loop now.\n\none\n\ntwo', 'next']);
  });

  it('opens no turn once the credential behind the prompt ends before the stamp, and the next prompt is refused', async () => {
    const r = await rig();
    const ending = changingAtStatement(r.e.env.MYCO_DB, 'sessions.startTurn', () => r.e.sqlite.run(`UPDATE member_credentials SET revoked_at = ? WHERE member_id = 'mem_machine_1'`, [r.now]));
    await r.prompt('sess_1', promptIdAt(r.now - 1_000), { env: { ...r.e.env, MYCO_DB: ending.store } });
    expect({ landed: ending.landed(), workingSince: r.workingSince('sess_1') }).toEqual({ landed: true, workingSince: null });
    expect((await r.prompt('sess_1', promptIdAt(r.now - 500))).status).toBe(401);
  });

  it('answers the prompt without waiting on the stamp, which may never finish', async () => {
    const r = await rig();
    const hanging = stallingTurn(r.e.env.MYCO_DB);
    const stalled = { ...r.e.env, MYCO_DB: hanging.store };
    const deferred = recordingDeferred();
    const res = await Promise.race([
      worker.fetch(new Request('https://s/context/prompt', {
        method: 'POST', headers: memberHeaders(r.token), body: JSON.stringify({ sessionId: 'sess_1', promptId: promptIdAt(r.now - 1_000), text: 'still going' }),
      }), stalled as never, deferred).then((answer) => answer.status),
      new Promise((resolve) => setTimeout(() => resolve('waited'), 2_000)),
    ]);
    expect(res).toBe(200);
    expect(deferred.pending).toHaveLength(1);
    expect(hanging.landed()).toBe(true);
  });

  it('answers the prompt whatever becomes of the stamp: a store that refuses it, or work that cannot be deferred', async () => {
    const r = await rig();
    const faults: Array<ReturnType<typeof failingStatement>> = [];
    let store = r.e.env.MYCO_DB;
    for (const name of ['sessions.startTurn', 'sessions.startTurnFromEvent']) {
      const fault = failingStatement(store, name, { error: () => new Error('D1_ERROR: storage is unavailable') });
      faults.push(fault);
      store = fault.store;
    }
    const failing = { ...r.e.env, MYCO_DB: store };
    const refusing = { ...recordingDeferred(), waitUntil: () => { throw new Error('no deferral here'); } };
    const logged: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
    try {
      const refused = await r.prompt('sess_1', promptIdAt(r.now - 1_000), { env: failing });
      expect(faults.reduce((n, fault) => n + fault.failures(), 0)).toBeGreaterThan(0);
      expect({ status: refused.status, persisted: refused.body.persisted }).toEqual({ status: 200, persisted: true });
      expect(r.workingSince('sess_1')).toBeNull();
      const undeferred = await r.prompt('sess_1', promptIdAt(r.now - 1_000), { deferred: refusing });
      expect({ status: undeferred.status, persisted: undeferred.body.persisted }).toEqual({ status: 200, persisted: true });
    } finally {
      console.log = log;
    }
    const unrecorded = logged.flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }).filter((event) => event.kind === 'turn_start_unrecorded');
    expect(unrecorded).toEqual([
      { kind: 'turn_start_unrecorded', projectId: 'proj_1', tokenId: expect.any(String), error: expect.any(String) },
      { kind: 'turn_start_unrecorded', projectId: 'proj_1', tokenId: expect.any(String), error: expect.any(String) },
    ]);
  });
});

/**
 * The `turn` event (advertised as the `turn` feature): a member that ships its turn's start and end as events, from a
 * spool, dates each by its own `createdAt`, so a start or an end drained late still opens or closes the turn it
 * belongs to and no other.
 */
describe('a turn the member ships as events', () => {
  const turn = (phase: string, createdAt: number, over: Record<string, unknown> = {}) =>
    ({ kind: 'turn', sessionId: 'sess_1', createdAt, payload: { phase }, ...over });

  it('never closes a later turn with an end drained late, and never reopens a turn its end already closed', async () => {
    const r = await rig();
    const first = r.now - 60_000;
    const second = r.now - 30_000;
    await r.event(turn('start', first));
    // The first turn's end sat in the spool; the next turn's start reached the Deployment before it.
    await r.event(turn('start', second));
    await r.event(turn('end', first + 5_000));
    expect(r.workingSince('sess_1')).toBe(second);
    await r.event(turn('end', second + 5_000));
    expect(r.workingSince('sess_1')).toBeNull();
    // A start older than the last end reached opens nothing.
    await r.event(turn('start', second + 1_000));
    expect(r.workingSince('sess_1')).toBeNull();
  });

  it('opens nothing for a start further from the Deployment\'s clock than the skew bound, for an import, or for a duplicate delivery', async () => {
    const r = await rig();
    await r.event(turn('start', r.now - MAX_CLOCK_SKEW_MS - 60_000));
    expect(r.workingSince('sess_1')).toBeNull();
    await r.event(turn('start', r.now - 1_000, { channel: 'import' }));
    expect(r.workingSince('sess_1')).toBeNull();
    // A delivery that stores nothing opens nothing: the start lands, the turn is set aside, and the same event comes again.
    const replayed = envelope({ eventId: uuid(950), ...turn('start', r.now - 2_000) });
    await worker.fetch(memberPost(r.token, replayed, '/events'), r.e.env, r.e.deferred);
    expect(r.workingSince('sess_1')).toBe(r.now - 2_000);
    r.e.sqlite.run(`UPDATE sessions SET working_since = NULL WHERE session_id = 'sess_1'`);
    const again = (await (await worker.fetch(memberPost(r.token, replayed, '/events'), r.e.env, r.e.deferred)).json()) as Record<string, unknown>;
    expect(again).toMatchObject({ persisted: true, duplicate: true });
    expect(r.workingSince('sess_1')).toBeNull();
  });
});
