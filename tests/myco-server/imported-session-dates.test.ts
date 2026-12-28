import { commit } from '@myco-server-worker/db/index.js';
import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { ingestEvent } from './helpers/capture.js';
import { publishDocuments } from './helpers/capture.js';
import { presentedDatesAfterPublication } from '@myco-server-worker/db/documents/lifecycle.js';
import { issueMemberToken } from './helpers/member-token.js';
import { sha256HexOf } from '@myco-server-worker/hash.js';
import { registerBlob } from './helpers/d1.js';
import { envelope, sqliteEnv, uuid } from './helpers/fixtures.js';

const PROJECT = 'proj_1';
const SESSION = 's1';
const TRANSCRIPT = 'tx_0123456789abcdef0123456789abcdef';
const MACHINE = 'machine_1';
const NOW = Date.parse('2027-01-01T00:00:00Z');

/** The instants the cases are written against; the import's mtime is later than the conversation, as a real one is. */
const T = Date.parse('2026-09-01T10:00:00Z');
const DERIVED_FIRST = T;
const DERIVED_LAST = T + 10_000;
const IMPORT_AT = T + 100_000;
const LIVE_END = T + 150_000;
const LIVE_START = T + 200_000;

const line = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;

/** Two turns whose derived rows land at `DERIVED_FIRST` and `DERIVED_LAST`. */
const conversation = (): string =>
  line({ type: 'user', promptId: uuid(1), message: { content: 'a question' }, timestamp: new Date(DERIVED_FIRST).toISOString() })
  + line({ type: 'assistant', message: { content: [{ type: 'text', text: 'an answer' }] }, timestamp: new Date(DERIVED_LAST).toISOString() });

async function rig(text: string, sliceBytes = 1 << 20, channel: 'import' | 'cli' = 'import') {
  const { sqlite, serverEnv } = sqliteEnv();
  const issued = await issueMemberToken(serverEnv.db, { memberId: 'mem_machine_1', machineId: MACHINE }, NOW);
  const bytes = new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;
  sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at)
              VALUES (?, ?, ?, ?, ?, ?)`, [PROJECT, SESSION, MACHINE, issued.tokenId, NOW, NOW]);
  sqlite.run(`INSERT INTO transcripts (project_id, transcript_id, session_id, machine_id, agent, size, segment_count, first_received_at, last_received_at, token_id, imported_at, prompt_identity_scheme)
              VALUES (?, ?, ?, ?, 'claude-code', ?, 1, ?, ?, ?, ?, 'claude-v1')`,
             [PROJECT, TRANSCRIPT, SESSION, MACHINE, bytes.length, NOW, NOW, issued.tokenId, channel === 'import' ? NOW : null]);
  await appendSegments(sqlite, serverEnv, issued.tokenId, bytes, 0, sliceBytes, channel);
  return { sqlite, serverEnv, env: { db: serverEnv.db, blobs: serverEnv.blobs }, tokenId: issued.tokenId };
}

/**
 * Stores `bytes` as segments from `baseOffset`, growing the transcript's size as
 * a later upload does. An import dates every event it ships at the transcript
 * file's modification time, its segments included; a live segment carries its
 * own shipping instant.
 */
async function appendSegments(sqlite: Database, serverEnv: { blobs: { put(key: string, body: ReadableStream): Promise<unknown> } }, tokenId: string, bytes: Uint8Array<ArrayBuffer>, baseOffset: number, sliceBytes: number, channel: 'import' | 'cli' = 'import', shippedAt = channel === 'import' ? IMPORT_AT : NOW) {
  for (let at = 0; at < bytes.length; at += sliceBytes) {
    const slice = bytes.subarray(at, Math.min(at + sliceBytes, bytes.length));
    const key = await sha256HexOf(slice);
    const objectKey = registerBlob(sqlite, { projectId: PROJECT, key, size: slice.length, tokenId, receivedAt: NOW });
    await serverEnv.blobs.put(objectKey, new Blob([slice]).stream() as ReadableStream);
    sqlite.run(`INSERT INTO events(project_id, event_id, session_id, token_id, kind, channel, payload, envelope_hash, created_at, received_at)
                VALUES (?, ?, ?, ?, 'transcript.segment', ?, '{}', 'fixture', ?, ?)`,
               [PROJECT, `e${baseOffset + at}`, SESSION, tokenId, channel, shippedAt, NOW]);
    sqlite.run(`INSERT INTO transcript_segments (project_id, transcript_id, base_offset, length, blob_key, event_id, created_at, received_at, token_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [PROJECT, TRANSCRIPT, baseOffset + at, slice.length, key, `e${baseOffset + at}`, NOW, NOW, tokenId]);
  }
  sqlite.run(`UPDATE transcripts SET size = ? WHERE project_id = ? AND transcript_id = ?`, [baseOffset + bytes.length, PROJECT, TRANSCRIPT]);
}

const ctxFor = (tokenId: string) => ({ projectId: PROJECT, machineId: MACHINE, tokenId, bodyBytes: 100, now: NOW });

let nextEvent = 100;
const send = (serverEnv: { db: unknown }, tokenId: string, kind: string, at: number, payload: Record<string, unknown>, channel: string) =>
  ingestEvent(serverEnv.db as never, ctxFor(tokenId), envelope({ eventId: uuid(nextEvent++), sessionId: SESSION, kind, createdAt: at, channel, payload }));

/** The two facts an import ships before any segment. */
async function importFacts(serverEnv: { db: unknown }, tokenId: string) {
  await send(serverEnv, tokenId, 'session.start', IMPORT_AT, { agent: 'claude-code', startedAt: IMPORT_AT, originPath: '/w/p' }, 'import');
  await send(serverEnv, tokenId, 'session.end', IMPORT_AT, { endedAt: IMPORT_AT }, 'import');
}

/** Drives passes to completion. */
async function drain(env: { db: unknown; blobs: unknown }, sqlite: Database, max = 50): Promise<number> {
  let passes = 0;
  for (;;) {
    const t = sqlite.query(`SELECT project_id, transcript_id, session_id, machine_id, token_id, agent, prompt_identity_scheme, size, parsed_offset, fidelity, open_prompt_id, parser_context, imported_at, parse_error FROM transcripts`).get() as Record<string, unknown>;
    if (passes >= max || (t.parsed_offset as number) >= (t.size as number) || t.parse_error !== null) return passes;
    const before = t.parsed_offset as number;
    await publishDocuments(env as never,NOW,{ calls: Number.POSITIVE_INFINITY, deadline: Number.POSITIVE_INFINITY, clock: () => 0, completeFile: true });
    passes += 1;
    if ((sqlite.query(`SELECT parsed_offset FROM transcripts`).get() as { parsed_offset: number }).parsed_offset === before) return passes;
  }
}

/** Everything a later event or a later pass could disagree about. */
const state = (sqlite: Database) => sqlite.query(
  `SELECT started_at, ended_at, occurred_started_at, occurred_ended_at, facts_event_id, titling_requested_at, ended_by
     FROM sessions WHERE project_id = ? AND session_id = ?`).get(PROJECT, SESSION);

/** Runs one scenario's steps in the given order and returns the settled state. */
async function settle(steps: readonly ('parse' | 'liveEnd' | 'liveStart' | 'liveTurn')[], text = conversation()) {
  nextEvent = 100;
  const r = await rig(text);
  await importFacts(r.serverEnv, r.tokenId);
  for (const step of steps) {
    if (step === 'parse') await drain(r.env, r.sqlite);
    if (step === 'liveEnd') await send(r.serverEnv, r.tokenId, 'session.end', LIVE_END, { endedAt: LIVE_END }, 'cli');
    if (step === 'liveStart') await send(r.serverEnv, r.tokenId, 'session.start', LIVE_START, { agent: 'claude-code', startedAt: LIVE_START }, 'cli');
    if (step === 'liveTurn') await send(r.serverEnv, r.tokenId, 'prompt', LIVE_END, { promptId: uuid(900), text: 'resumed by hand', origin: 'user' }, 'cli');
  }
  // A parse always eventually runs; a scenario that did not name it runs it last
  // so both orders compare the same completed work.
  if (!steps.includes('parse')) await drain(r.env, r.sqlite);
  return state(r.sqlite);
}

/** Every ordering of the steps, as a list of step arrays. */
function orderings<T>(steps: readonly T[]): T[][] {
  if (steps.length <= 1) return [[...steps]];
  return steps.flatMap((step, n) => orderings([...steps.slice(0, n), ...steps.slice(n + 1)]).map((rest) => [step, ...rest]));
}

describe('an imported session\'s dates, in any order', () => {
  it('presents the conversation for a pure import, leaving the raw lifecycle at the import\'s own instants', async () => {
    expect(await settle(['parse'])).toMatchObject({
      started_at: IMPORT_AT, ended_at: IMPORT_AT,
      occurred_started_at: DERIVED_FIRST, occurred_ended_at: DERIVED_LAST,
    });
  });

  it('reaches one state whichever order a live end and a live start arrive in around the parse', async () => {
    const results = [];
    for (const order of orderings(['parse', 'liveEnd', 'liveStart'] as const)) results.push({ order: order.join('>'), state: await settle(order) });
    for (const result of results) expect({ order: result.order, state: result.state }).toEqual({ order: result.order, state: results[0].state });
    // The live end stands: nothing restores the raw lifecycle over it.
    expect(results[0].state).toMatchObject({ started_at: IMPORT_AT, ended_at: LIVE_END, occurred_started_at: null, occurred_ended_at: null });
  });

  it('reaches one state for an end between the derived turns and the import mtime', async () => {
    const between = async (order: readonly ('parse' | 'liveEnd')[]) => {
      nextEvent = 100;
      const r = await rig(conversation());
      await importFacts(r.serverEnv, r.tokenId);
      for (const step of order) {
        if (step === 'parse') await drain(r.env, r.sqlite);
        else await send(r.serverEnv, r.tokenId, 'session.end', DERIVED_LAST + 1_000, { endedAt: DERIVED_LAST + 1_000 }, 'cli');
      }
      if (!order.includes('parse')) await drain(r.env, r.sqlite);
      return state(r.sqlite);
    };
    const [a, b] = [await between(['parse', 'liveEnd']), await between(['liveEnd', 'parse'])];
    expect(a).toEqual(b);
    // The end is older than the standing import end, so it never applies and
    // never requests a title, whichever side of the parse it arrives on.
    expect(a).toMatchObject({ ended_at: IMPORT_AT, titling_requested_at: null });
  });

  it('leaves a session a person resumed by hand open, inventing no end for it', async () => {
    const [a, b] = [await settle(['parse', 'liveTurn']), await settle(['liveTurn', 'parse'])];
    expect(a).toEqual(b);
    expect(a).toMatchObject({ occurred_ended_at: null });
  });
});

describe('the vector a presented date is filtered by', () => {
  const revision = (sqlite: Database) => (sqlite.query(
    "SELECT revision FROM embedding_versions WHERE project_id = ? AND type = 'session' AND record_id = ?").get(PROJECT, SESSION) as { revision: string } | null)?.revision ?? null;

  it('invalidates a session\'s vector when its presented start moves, and leaves it alone when a pass resolves the same instant', async () => {
    nextEvent = 100;
    const r = await rig(conversation());
    await importFacts(r.serverEnv, r.tokenId);
    const before = revision(r.sqlite);

    await drain(r.env, r.sqlite);
    const moved = revision(r.sqlite);
    expect(state(r.sqlite)).toMatchObject({ occurred_started_at: DERIVED_FIRST });
    expect(moved).not.toBe(before);

    // A pass over a transcript already read resolves the same minimum.
    const { generation } = r.sqlite.query('SELECT generation FROM session_documents WHERE project_id = ? AND session_id = ?').get(PROJECT, SESSION) as { generation: number };
    await commit(r.serverEnv.db, presentedDatesAfterPublication(PROJECT, SESSION, generation, null));
    expect(revision(r.sqlite)).toBe(moved);
  });
});

describe('two import ends at one instant', () => {
  /** An import ships a second `session.end` at the same instant, declaring a different end. */
  const sendEnd = (r: Awaited<ReturnType<typeof rig>>, eventId: number, endedAt: number) =>
    ingestEvent(r.serverEnv.db, ctxFor(r.tokenId),
      envelope({ eventId: uuid(eventId), sessionId: SESSION, kind: 'session.end', createdAt: IMPORT_AT, channel: 'import', payload: { endedAt } }));

  /** The two ends in the given arrival order, with a member's own turn between them. */
  async function settleEnds(order: readonly [number, number]) {
    nextEvent = 100;
    const r = await rig(conversation());
    await send(r.serverEnv, r.tokenId, 'session.start', IMPORT_AT, { agent: 'claude-code', startedAt: IMPORT_AT, originPath: '/w/p' }, 'import');
    await sendEnd(r, order[0], order[0] === 900 ? IMPORT_AT : IMPORT_AT + 40_000);
    // A turn a member shipped, dated between the two declared ends.
    await send(r.serverEnv, r.tokenId, 'prompt', IMPORT_AT + 20_000, { promptId: uuid(950), text: 'between the ends', origin: 'user' }, 'cli');
    await sendEnd(r, order[1], order[1] === 900 ? IMPORT_AT : IMPORT_AT + 40_000);
    await drain(r.env, r.sqlite);
    return state(r.sqlite);
  }

  it('names the same end whichever order they arrive in, so ownership does not turn on delivery', async () => {
    // Same instant, different declared ends: only the event id can order them.
    const [ascending, descending] = [await settleEnds([900, 901]), await settleEnds([901, 900])];
    expect(ascending).toEqual(descending);
  });
});

describe('undated lines in mixed imported and live segments', () => {
  for (const firstLane of ['import', 'cli'] as const) {
    it(`dates each line by its bytes when ${firstLane} arrives first`, async () => {
      const lastLane = firstLane === 'import' ? 'cli' : 'import';
      const undated = (id: number) => line({ type: 'user', promptId: uuid(id), message: { content: `undated ${id}` } });
      const first = undated(801);
      const r = await rig(first, 1 << 20, firstLane);
      await importFacts(r.serverEnv, r.tokenId);
      const more = new TextEncoder().encode(undated(802));
      const key = await sha256HexOf(more);
      const objectKey = registerBlob(r.sqlite, { projectId: PROJECT, key, size: more.length, tokenId: r.tokenId, receivedAt: NOW });
      await r.serverEnv.blobs.put(objectKey, new Blob([more]).stream());
      const result = await send(r.serverEnv, r.tokenId, 'transcript.segment', lastLane === 'import' ? IMPORT_AT : NOW,
        { transcriptId: TRANSCRIPT, baseOffset: new TextEncoder().encode(first).length, length: more.length, blob: key, agent: 'claude-code' }, lastLane);
      expect(result.persisted).toBe(true);
      await drain(r.env, r.sqlite);
      expect(r.sqlite.query('SELECT preview AS text, created_at FROM session_prompts ORDER BY preview').all()).toEqual([
        { text: 'undated 801', created_at: firstLane === 'import' ? IMPORT_AT : NOW },
        { text: 'undated 802', created_at: lastLane === 'import' ? IMPORT_AT : NOW },
      ]);
      expect(state(r.sqlite)).toMatchObject({ occurred_started_at: null, occurred_ended_at: null });
    });
  }
});
