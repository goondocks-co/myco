import { describe, it, expect } from 'bun:test';

import { createServer } from '@myco-server-worker/pipeline.js';
import { cloudflareSourceOf } from '@myco-server-worker/platform/cloudflare/source.js';
import { MEMBER_LINEAGE_IDLE_MS, MEMBER_TOKEN_REFRESH_WINDOW_MS, MEMBER_TOKEN_TTL_MS, revokeCredentialAsMember, revokeMemberLineage } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from './helpers/member-token.js';
import { BLOB_RESERVATION_TTL_MS } from '@myco-server-worker/constants.js';
import { sha256HexOf } from '@myco-server-worker/hash.js';
import { blobPost, bytesWritten, count, envelope, journaled, memberHeaders, memberPost, noOutboundFetch, sqliteEnv, uuid } from './helpers/fixtures.js';
import { drainObjectReleases } from '@myco-server-worker/core/object-release.js';

import { changingAtStatement } from './helpers/store-faults.js';

const json = async (res: Response) => res.json() as Promise<Record<string, unknown>>;
const T0 = Date.now();
const WINDOW_OPENS = T0 + MEMBER_TOKEN_TTL_MS - MEMBER_TOKEN_REFRESH_WINDOW_MS;

/** A server over a clock the test moves, with a member of machine_1 minted at T0. */
async function rig(opts: Parameters<typeof sqliteEnv>[0] = {}) {
  const e = sqliteEnv(opts);
  const clock = { now: T0 };
  const server = createServer({ now: () => clock.now, sourceOf: cloudflareSourceOf, fetchImpl: noOutboundFetch });
  const root = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, T0);
  const fetch = (req: Request) => server.handleRequest(req, e.serverEnv);
  const refresh = (token: string, body = '{}') => fetch(memberPost(token, body, '/tokens/refresh'));
  const post = (token: string, n: number) => fetch(memberPost(token, envelope({ eventId: uuid(n), payload: { promptId: uuid(1_000 + n), text: `p${n}`, origin: 'user' } })));
  const row = (tokenId: string) => e.sqlite.query(`SELECT id, predecessor_id, lineage_root, lineage_started_at, first_used_at, expires_at, revoked_at, bytes_written FROM member_credentials WHERE id = ?`).get(tokenId) as Record<string, unknown>;
  const lines: string[] = [];
  const capture = async <T,>(f: () => Promise<T>): Promise<T> => {
    const orig = console.log;
    console.log = (s: string) => { lines.push(s); };
    try { return await f(); } finally { console.log = orig; }
  };
  const emitted = (kind: string) => lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.kind === kind);
  return { e, clock, root, fetch, refresh, post, row, capture, emitted };
}
type Rig = Awaited<ReturnType<typeof rig>>;

/** Refreshes `token` at the top of its window and returns the successor's answer. */
async function successorOf(r: Rig, token: string, expiresAt: number) {
  r.clock.now = Math.max(r.clock.now, expiresAt - MEMBER_TOKEN_REFRESH_WINDOW_MS);
  const body = await json(await r.refresh(token));
  expect(body.refreshed).toBe(true);
  return body as { refreshed: true; token: string; tokenId: string; expiresAt: number; refreshAfter: number };
}

describe('token refresh', () => {

  it('keeps exactly one live successor per predecessor: each further refresh revokes the unused successor before it and the successor\'s own refresh starts the next link', async () => {
    const r = await rig();
    r.clock.now = WINDOW_OPENS;
    const issued: string[] = [];
    for (let i = 0; i < 4; i++) {
      r.clock.now += 1;
      issued.push((await successorOf(r, r.root.token, r.root.expiresAt)).tokenId);
    }
    const live = r.e.sqlite.query(`SELECT id FROM member_credentials WHERE predecessor_id = ? AND revoked_at IS NULL`).all(r.root.tokenId) as { id: string }[];
    expect(live).toEqual([{ id: issued[3] }]);
    expect(r.e.sqlite.query(`SELECT id, revoked_at FROM member_credentials WHERE predecessor_id = ? ORDER BY revoked_at`).all(r.root.tokenId))
      .toEqual([{ id: issued[3], revoked_at: null }, { id: issued[0], revoked_at: WINDOW_OPENS + 2 }, { id: issued[1], revoked_at: WINDOW_OPENS + 3 }, { id: issued[2], revoked_at: WINDOW_OPENS + 4 }]);
    expect(count(r.e.sqlite, 'member_credentials')).toBe(5);
    for (const stale of issued.slice(0, 3)) expect((await r.fetch(memberPost(stale, '{}', '/tokens/refresh'))).status).toBe(401);
  });

  it('rotates a token an earlier build clamped at the retired lineage ceiling: its successor expires one TTL from the refresh', async () => {
    const r = await rig();
    // The shape the retired 90-day ceiling left: a lineage that started 90 days before the token's expiry.
    r.e.sqlite.query(`UPDATE member_credentials SET lineage_started_at = expires_at - ? WHERE id = ?`).run(MEMBER_LINEAGE_IDLE_MS, r.root.tokenId);
    r.clock.now = WINDOW_OPENS;
    const res = await r.capture(() => r.refresh(r.root.token));
    expect(await json(res)).toMatchObject({ refreshed: true, expiresAt: WINDOW_OPENS + MEMBER_TOKEN_TTL_MS });
    expect(r.emitted('refresh_refused')).toEqual([]);
  });

  it('activates ahead of the token limiter: a successor refused by its own bucket still revokes its predecessor', async () => {
    const r = await rig();
    const successor = await successorOf(r, r.root.token, r.root.expiresAt);
    r.e.env.TOKEN_LIMIT = { limit: async () => ({ success: false }) };
    r.clock.now += 5;
    expect((await r.post(successor.token, 1)).status).toBe(429);
    expect(r.row(successor.tokenId)).toMatchObject({ first_used_at: r.clock.now });
    expect(r.row(r.root.tokenId)).toMatchObject({ revoked_at: r.clock.now });
  });

  it('admits nothing for a predecessor\'s stalled upload that completes after activation: the reconcile answers a revoked token as retryable, the object it put is journaled and deleted, no row lands and no counter moves', async () => {
    const r = await rig();
    const payload = new Uint8Array(4096).fill(7);
    const key = await sha256HexOf(payload);
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const body = new ReadableStream<Uint8Array>({ async pull(c) { await gate; c.enqueue(payload); c.close(); } });
    r.clock.now = WINDOW_OPENS;
    const inflight = r.fetch(new Request(`https://s/blobs/${key}`, { method: 'POST', headers: memberHeaders(r.root.token, { 'content-type': 'text/plain', 'content-length': String(payload.byteLength) }), body, duplex: 'half' } as any));
    await new Promise((res) => setTimeout(res, 10));
    expect(count(r.e.sqlite, 'blob_reservations')).toBe(1);
    const successor = await successorOf(r, r.root.token, r.root.expiresAt);
    r.clock.now += BLOB_RESERVATION_TTL_MS + 1;
    const firstUse = r.clock.now;
    expect((await json(await r.post(successor.token, 1))).persisted).toBe(true);
    const carried = bytesWritten(r.e.sqlite, successor.tokenId);
    expect(r.row(r.root.tokenId)).toMatchObject({ revoked_at: firstUse, bytes_written: 0 });
    release();
    const answered = await inflight;
    expect({ status: answered.status, body: await json(answered) }).toEqual({ status: 503, body: { stored: false, code: 'unavailable', reason: 'unavailable' } });
    expect(bytesWritten(r.e.sqlite, r.root.tokenId)).toBe(0);
    expect(bytesWritten(r.e.sqlite, successor.tokenId)).toBe(carried);
    expect(count(r.e.sqlite, 'blobs')).toBe(0);
    expect(count(r.e.sqlite, 'blob_reservations')).toBe(0);
    const [put] = r.e.bucket.puts;
    expect(put).toStartWith(`proj_1/${key}~`);
    expect(journaled(r.e.sqlite)).toEqual([put!]);
    await drainObjectReleases(r.e.serverEnv, r.clock.now);
    expect(r.e.bucket.deletes).toEqual([put!]);
    expect(r.e.bucket.objects.size).toBe(0);
    r.clock.now += 1;
    expect((await json(await r.fetch(blobPost(successor.token, key, payload)))).stored).toBe(true);
  });

  it('mints nothing when a lineage revoke lands between a refresh\'s authentication and its insert: 503 in the refreshed shape, no live row under the revoked root, and the presented token answers 401 next', async () => {
    const r = await rig();
    const s1 = await successorOf(r, r.root.token, r.root.expiresAt);
    r.clock.now += 1;
    const revokedAt = r.clock.now;
    const raced = changingAtStatement(r.e.db, 'claim.credentialInsert', () => {
      r.e.sqlite.query(`UPDATE member_credentials SET revoked_at = ? WHERE lineage_root = (SELECT lineage_root FROM member_credentials WHERE id = ?) AND revoked_at IS NULL`).run(revokedAt, r.root.tokenId);
    });
    r.e.env.MYCO_DB = raced.store;
    const res = await r.capture(() => r.refresh(r.root.token));
    expect(raced.landed()).toBe(true);
    expect({ status: res.status, body: await json(res) }).toEqual({ status: 503, body: { refreshed: false, code: 'unavailable', reason: 'unavailable' } });
    expect(r.emitted('refresh_error')).toEqual([{ kind: 'refresh_error', memberId: 'mem_machine_1', tokenId: r.root.tokenId, error_class: 'revoked' }]);
    expect(count(r.e.sqlite, 'member_credentials')).toBe(2);
    expect(r.e.sqlite.query(`SELECT id FROM member_credentials WHERE lineage_root = ? AND revoked_at IS NULL`).all(r.root.tokenId)).toEqual([]);
    expect(r.row(s1.tokenId)).toMatchObject({ revoked_at: revokedAt });
    expect((await r.refresh(r.root.token)).status).toBe(401);
    expect((await r.post(r.root.token, 1)).status).toBe(401);
  });

  it('changes nothing when a single-token revoke of the presented token lands between a refresh\'s authentication and its batch: 503, its banked unused successor stays live and keeps working, and the presented token answers 401 next', async () => {
    const r = await rig();
    const s1 = await successorOf(r, r.root.token, r.root.expiresAt);
    r.clock.now += 1;
    const revokedAt = r.clock.now;
    const raced = changingAtStatement(r.e.db, 'credential.refreshable', () => {
      r.e.sqlite.query(`UPDATE member_credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`).run(revokedAt, r.root.tokenId);
    });
    r.e.env.MYCO_DB = raced.store;
    const res = await r.refresh(r.root.token);
    expect(raced.landed()).toBe(true);
    expect({ status: res.status, body: await json(res) }).toEqual({ status: 503, body: { refreshed: false, code: 'unavailable', reason: 'unavailable' } });
    expect(count(r.e.sqlite, 'member_credentials')).toBe(2);
    expect(r.row(s1.tokenId)).toMatchObject({ revoked_at: null, first_used_at: null });
    expect(r.row(r.root.tokenId)).toMatchObject({ revoked_at: revokedAt });
    expect((await r.post(r.root.token, 1)).status).toBe(401);
    r.clock.now += 1;
    expect((await json(await r.post(s1.token, 2))).persisted).toBe(true);
    expect(r.row(s1.tokenId)).toMatchObject({ revoked_at: null, first_used_at: r.clock.now });
  });

  it('admits nothing for a predecessor\'s upload whose reservation is taken after activation: retryable, no row and no put', async () => {
    const r = await rig();
    const successor = await successorOf(r, r.root.token, r.root.expiresAt);
    const activation = r.clock.now + 1;
    const raced = changingAtStatement(r.e.db, 'storage.admitBlobUpload', () => {
      r.e.sqlite.query(`UPDATE member_credentials SET bytes_written = (SELECT bytes_written FROM member_credentials WHERE id = ?), first_used_at = ? WHERE id = ?`).run(r.root.tokenId, activation, successor.tokenId);
      r.e.sqlite.query(`UPDATE member_credentials SET revoked_at = ? WHERE id = ?`).run(activation, r.root.tokenId);
    });
    r.e.env.MYCO_DB = raced.store;
    const payload = new Uint8Array(64).fill(3);
    const upload = await r.fetch(blobPost(r.root.token, await sha256HexOf(payload), payload));
    expect({ status: upload.status, body: await json(upload) }).toEqual({ status: 503, body: { stored: false, code: 'unavailable', reason: 'unavailable' } });
    expect(raced.landed()).toBe(true);
    expect(count(r.e.sqlite, 'blob_reservations')).toBe(0);
    expect(count(r.e.sqlite, 'blobs')).toBe(0);
    expect(r.e.bucket.puts).toEqual([]);
    expect(r.row(r.root.tokenId)).toMatchObject({ revoked_at: activation, bytes_written: 0 });
  });

  it('revokes a whole lineage including a banked successor and leaves other sign-ins alone', async () => {
    const r = await rig();
    const next = await successorOf(r, r.root.token, r.root.expiresAt);
    const other = await issueMemberToken(r.e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, r.clock.now);
    await revokeMemberLineage(r.e.db, r.root.tokenId, r.clock.now, 'mem_machine_1');
    for (const credential of [r.root, next]) expect((await r.post(credential.token, 9)).status).toBe(401);
    expect((await json(await r.post(other.token, 9))).persisted).toBe(true);
  });

  it('a member stopping another member\'s credential stops nothing of that lineage', async () => {
    const r = await rig();
    const banked = await successorOf(r, r.root.token, r.root.expiresAt);
    expect(await revokeCredentialAsMember(r.e.db, 'mem_other', banked.tokenId, r.clock.now)).toEqual({ revoked: false, revokedBy: 'mem_other' });
    expect(r.row(r.root.tokenId)).toMatchObject({ revoked_at: null });
    expect(r.row(banked.tokenId)).toMatchObject({ revoked_at: null });
  });

  it('refuses a revoked token on the refresh route, and an expired one on every other route: 401 without a row written', async () => {
    const r = await rig();
    const revoked = await issueMemberToken(r.e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, T0);
    await revokeCredentialAsMember(r.e.db, 'mem_machine_1', revoked.tokenId, T0 + 1);
    r.clock.now = WINDOW_OPENS;
    expect((await r.refresh(revoked.token)).status).toBe(401);
    r.clock.now = r.root.expiresAt + 1;
    expect((await r.refresh(revoked.token)).status).toBe(401);
    expect((await r.post(r.root.token, 1)).status).toBe(401);
    expect((await r.fetch(memberPost(r.root.token, '{}', '/import/plan'))).status).toBe(401);
    expect(count(r.e.sqlite, 'member_credentials')).toBe(2);
  });

  it('rotates a lapsed token once: a replay after its successor is used answers 401 as a lineage replay, and a repeat before that use supersedes the unused successor', async () => {
    const r = await rig();
    r.clock.now = r.root.expiresAt + 1_000;
    const first = await json(await r.refresh(r.root.token));
    r.clock.now += 1;
    const second = await json(await r.refresh(r.root.token));
    expect([first.refreshed, second.refreshed]).toEqual([true, true]);
    expect(r.row(first.tokenId as string)).toMatchObject({ revoked_at: r.clock.now });
    expect(r.e.sqlite.query(`SELECT id FROM member_credentials WHERE predecessor_id = ? AND revoked_at IS NULL`).all(r.root.tokenId)).toEqual([{ id: second.tokenId }]);
    expect((await r.post(first.token as string, 1)).status).toBe(401);
    r.clock.now += 1;
    expect((await json(await r.post(second.token as string, 2))).persisted).toBe(true);
    r.clock.now += 1;
    const replay = await r.capture(() => r.refresh(r.root.token));
    expect(replay.status).toBe(401);
    expect((await r.post(second.token as string, 3)).status).toBe(401);
    expect(r.emitted('lineage_replayed')).toMatchObject([{ tokenId: r.root.tokenId, successorId: second.tokenId }]);
    expect(count(r.e.sqlite, 'member_credentials')).toBe(3);
  });

  it('refuses a lapsed successor never used before the bound passed, though this very request activates it', async () => {
    const r = await rig();
    const successor = await successorOf(r, r.root.token, r.root.expiresAt);
    r.clock.now += MEMBER_LINEAGE_IDLE_MS;
    const refused = await json(await r.refresh(successor.token));
    expect(refused).toEqual({ refreshed: false, code: 'lineage_expired', reason: 'token lineage inactive' });
    expect(r.row(successor.tokenId)).toMatchObject({ first_used_at: r.clock.now });
    expect(count(r.e.sqlite, 'member_credentials')).toBe(2);
  });

  it('never admits a lapsed token of a revoked member', async () => {
    const r = await rig();
    r.e.sqlite.query(`UPDATE members SET revoked_at = ? WHERE id = ?`).run(T0 + 1, 'mem_machine_1');
    r.clock.now = r.root.expiresAt + 1;
    expect((await r.refresh(r.root.token)).status).toBe(401);
    expect(count(r.e.sqlite, 'member_credentials')).toBe(1);
  });
});
