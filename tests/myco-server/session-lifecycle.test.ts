import { publishDocuments } from './helpers/capture.js';
/**
 * A session's lifecycle at its two projections: an end on any channel applies
 * only when it is not older than the newest captured human turn, a newer human
 * turn reopens, a replayed event changes nothing, an import's end applies over
 * the turns it brings and requests no title. Retained prompt references keep
 * archived human turns distinct.
 */
import { describe, expect, it } from 'bun:test';
import { ingestEvent } from './helpers/capture.js';
import { sqliteD1, seededSqlite, seedCredential } from './helpers/d1.js';
import { envelope, uuid, memoryBlobStore } from './helpers/fixtures.js';

function rig() {
  const sqlite = seededSqlite();
  seedCredential(sqlite, { id: 'mt_1', machineId: 'machine_1', hash: 'h1' });
  const db = sqliteD1(sqlite);
  const blobs=memoryBlobStore();
  const ctx = { projectId: 'proj_1', machineId: 'machine_1', tokenId: 'mt_1', bodyBytes: 100, now: 10_000 };
  let n = 100;
  /** One event of `kind` at caller time `at`, on `channel`; a distinct id unless one is given. */
  const send = async (kind: string, at: number, payload: Record<string, unknown>, over: { channel?: string; eventId?: string; actor?: string } = {}) => {
    const result=await ingestEvent(db, over.actor === undefined ? ctx : { ...ctx, writeOrigin: 'server' as const, actor: over.actor }, envelope({ eventId: over.eventId ?? uuid(n++), sessionId: 'sess_1', kind, createdAt: at, channel: over.actor === undefined ? over.channel ?? 'cli' : 'http', payload }));
    await publishDocuments({db,blobs},10000,{calls:500,deadline:Date.now()+60000,clock:Date.now});
    return result;
  };
  const end = (at: number, over: { channel?: string; eventId?: string; actor?: string } = {}) => send('session.end', at, { endedAt: at }, over);
  const prompt = (at: number, over: { channel?: string; origin?: string; eventId?: string; promptId?: string } = {}) =>
    send('prompt', at, { promptId: over.promptId ?? uuid(n++), text: `turn at ${at}`, origin: over.origin ?? 'user' }, over);
  const row = () => sqlite.query(`SELECT ended_at AS endedAt, ended_by AS endedBy, titling_requested_at AS requestedAt, titled_at AS titledAt FROM sessions WHERE session_id = 'sess_1'`).get() as { endedAt: number | null; endedBy: string | null; requestedAt: number | null; titledAt: number | null };
  return { sqlite, db, send, end, prompt, row };
}

describe('a session\'s lifecycle', () => {
  it('leaves a resumed session open when an older end arrives after the newer turn, in either delivery order', async () => {
    const late = rig();
    await late.prompt(3_000);
    await late.end(2_000);
    expect(late.row()).toMatchObject({ endedAt: null, requestedAt: null });

    const early = rig();
    await early.end(2_000);
    await early.prompt(3_000);
    expect(early.row().endedAt).toBeNull();
    await early.end(2_500);
    expect(early.row()).toMatchObject({ endedAt: null, requestedAt: 2_000 });
  });

  it('decides a reopen from the stored turn, so the same prompt replayed under a fresh event id and a later instant changes nothing', async () => {
    const r = rig();
    const promptId = uuid(2);
    await r.prompt(1_000, { eventId: uuid(1), promptId });
    await r.end(2_000, { eventId: uuid(3) });
    expect(await r.prompt(3_000, { eventId: uuid(4), promptId })).toMatchObject({ persisted: true });
    expect(r.sqlite.query(`SELECT MIN(created_at) AS at FROM events WHERE json_extract(payload,'$.promptId') = ?`).all(promptId)).toEqual([{ at: 1_000 }]);
    expect(r.row()).toMatchObject({ endedAt: 2_000, requestedAt: 2_000 });
    // The same id with other text is a conflict the row refuses; it moves nothing either.
    await r.send('prompt', 4_000, { promptId, text: 'not the same turn', origin: 'user' }, { eventId: uuid(5) });
    expect(r.row().endedAt).toBe(2_000);
    // A turn the store actually admits after the end still reopens.
    await r.prompt(5_000);
    expect(r.row().endedAt).toBeNull();
  });

  it('applies an import\'s end over the turns the file holds in either delivery order, requests no title, and leaves a delayed import end unapplied after newer live capture', async () => {
    const r = rig();
    await r.prompt(5_000, { channel: 'import' });
    await r.end(6_000, { channel: 'import' });
    expect(r.row()).toMatchObject({ endedAt: 6_000, requestedAt: null });
    await r.prompt(5_500, { channel: 'import' });
    await r.prompt(6_000, { channel: 'import' });
    expect(r.row().endedAt).toBe(6_000);
    await r.prompt(7_000);
    expect(r.row().endedAt).toBeNull();

    const endFirst = rig();
    await endFirst.end(6_000, { channel: 'import' });
    await endFirst.prompt(5_000, { channel: 'import' });
    expect(endFirst.row()).toMatchObject({ endedAt: 6_000, requestedAt: null });

    // Live capture newer than the file's instant, whichever lands first: the import's end is left unapplied.
    const late = rig();
    await late.prompt(9_000);
    await late.end(8_000, { channel: 'import' });
    expect(late.row()).toMatchObject({ endedAt: null, requestedAt: null });
    const later = rig();
    await later.end(8_000, { channel: 'import' });
    await later.prompt(9_000);
    await later.end(8_500, { channel: 'import' });
    expect(later.row()).toMatchObject({ endedAt: null, requestedAt: null });
  });
});
