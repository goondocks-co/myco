import { AWS_KEY_ID } from '../helpers/secret-corpus.js';
import { asOwner, OWNER_ENV } from './helpers/owner.js';
import { refusingWrites } from './helpers/refusing-writes.js';
import type { PreparedStatement, RelationalStore } from '@myco-server-worker/core/adapters.js';
import type { Database } from 'bun:sqlite';
import { registerBlob } from './helpers/d1.js';
import { describe, it, expect } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { issueMemberToken } from './helpers/member-token.js';
import { BLOB_RESERVATION_TTL_MS, MAX_BLOB_BYTES, PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { classifyR2BlobFailure } from '@myco-server-worker/platform/cloudflare/env.js';
import { classifyBlobStore } from '@myco-server-worker/telemetry.js';
import { canonicalMediaType, MAX_MEDIA_TYPE_CHARS } from '@myco-server-worker/ingest/blobs.js';
import { sha256HexOf, utf8 } from '@myco-server-worker/hash.js';
import { blobPost, bytesWritten, count, envelope, journaled, memberHeaders, memberPost, noOutboundFetch, registeredObject, RETIRED_BYTE_CEILING, sqliteEnv } from './helpers/fixtures.js';
import { freeOrphanedBlobs } from '@myco-server-worker/ingest/retention.js';
import { drainObjectReleases } from '@myco-server-worker/core/object-release.js';
import { GENERATION_GRAMMAR } from '@myco-server-worker/core/blob-objects.js';
import { changingAt, changingAtStatement, counting } from './helpers/store-faults.js';

const json = async (res: Response) => res.json() as Promise<Record<string, unknown>>;
const bytes = utf8('hello blob');
const keyOf = (b: Uint8Array<ArrayBuffer>) => sha256HexOf(b);
const blobRow = (e: ReturnType<typeof sqliteEnv>, key: string) => e.sqlite.query(`SELECT size, media_type, token_id FROM blobs WHERE key = ?`).get(key);
/** Carries the token's count to the retired 1 GiB ceiling as a stored blob of that size, counted as the store path would. */
const fillToCeiling = (e: ReturnType<typeof sqliteEnv>, tokenId: string) => {
  registerBlob(e.sqlite, { projectId: 'proj_1', key: 'f'.repeat(64), size: RETIRED_BYTE_CEILING, mediaType: 'text/plain; charset=utf-8', tokenId, receivedAt: 0 });
  e.sqlite.query(`UPDATE member_credentials SET bytes_written = ? WHERE id = ?`).run(RETIRED_BYTE_CEILING, tokenId);
};
const reservations = (e: ReturnType<typeof sqliteEnv>) => count(e.sqlite, 'blob_reservations');
/** Carries the token's count to the retired ceiling by event traffic alone: the counter moves with no blobs row behind it. */
const fillToCeilingFromEvents = (e: ReturnType<typeof sqliteEnv>, tokenId: string) =>
  e.sqlite.query(`UPDATE member_credentials SET bytes_written = ? WHERE id = ?`).run(RETIRED_BYTE_CEILING, tokenId);
/** Revokes a credential in place, as a revocation landing mid-request does. */
const revokeIn = (sqlite: Database, tokenId: string) => sqlite.query(`UPDATE member_credentials SET revoked_at = 1 WHERE id = ? AND revoked_at IS NULL`).run(tokenId);
const UNAVAILABLE_BODY = { stored: false, code: 'unavailable', reason: 'unavailable' };
const storedSum = (e: ReturnType<typeof sqliteEnv>, tokenId: string) =>
  (e.sqlite.query(`SELECT COALESCE(SUM(size),0) s FROM blobs WHERE token_id = ?`).get(tokenId) as { s: number }).s;

/** Runs the only store deleter until its journal is empty. */
const drain = async (e: ReturnType<typeof sqliteEnv>) => { while (count(e.sqlite, 'object_releases') > 0) await drainObjectReleases(e.serverEnv, Date.now()); };

/**
 * An upload sent once per point of its request, on a fresh Deployment each time, with `race` landing just before that
 * call. `ownStored` says whether this upload had registered its own row when the race landed.
 */
async function racedUploads(request: (token: string, key: string) => Request, race: (e: ReturnType<typeof sqliteEnv>, tokenId: string, key: string) => void) {
  const fresh = async () => {
    const e = sqliteEnv();
    return { e, t: await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now()), key: await keyOf(bytes) };
  };
  const counted = await fresh();
  const counter = counting(counted.e.env.MYCO_DB);
  counted.e.env.MYCO_DB = counter.store;
  await worker.fetch(request(counted.t.token, counted.key), counted.e.env);
  counted.e.sqlite.close();
  const outcomes = [];
  for (let at = 1; at <= counter.calls(); at++) {
    const { e, t, key } = await fresh();
    let ownStored = false;
    e.env.MYCO_DB = changingAt(e.env.MYCO_DB, at, () => {
      ownStored = (blobRow(e, key) as { token_id: string } | null)?.token_id === t.tokenId;
      race(e, t.tokenId, key);
    }).store;
    outcomes.push({ at, e, t, key, ownStored, answer: await json(await worker.fetch(request(t.token, key), e.env)) });
  }
  expect(outcomes.length).toBeGreaterThan(2);
  return outcomes;
}
const otherWriter = (e: ReturnType<typeof sqliteEnv>, key: string) =>
  registerBlob(e.sqlite, { projectId: 'proj_1', key, size: bytes.byteLength, mediaType: 'text/plain; charset=utf-8', tokenId: 'other', receivedAt: 0 });
/** A request declaring `declared` bytes whose body carries `body`. */
const declaring = (token: string, key: string, body: Uint8Array<ArrayBuffer>, declared: number) => new Request(`https://s/blobs/${key}`, {
  method: 'POST',
  headers: memberHeaders(token, { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(declared) }),
  body,
});

describe('blob route', () => {
  it('reuses a binary registration across attachment events without reading the object', async () => {
    const e = sqliteEnv();
    try {
      const { token } = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
      const content = Uint8Array.of(255, 1, 2), blob = await keyOf(content);
      expect(await json(await worker.fetch(blobPost(token, blob, content, 'application/octet-stream'), e.env))).toMatchObject({ stored: true });
      for (let i = 0; i < 2; i++) {
        const event = envelope({ eventId: crypto.randomUUID(), kind: 'attachment', payload: { attachmentId: crypto.randomUUID(), blob } });
        expect(await json(await worker.fetch(memberPost(token, event), e.env))).toMatchObject({ persisted: true });
      }
      expect(e.bucket.gets).toEqual([]);
    } finally { e.sqlite.close(); }
  });

  it.each([
    ['application/octet-stream', 'split'], ['application/octet-stream', 'damaged'],
    ['image/png', 'uploaded'], ['image/png', 'historical'],
  ] as const)('masks UTF-8 in reused %s attachments (%s)', async (mediaType, scenario) => {
    const e = sqliteEnv();
    try {
      const { token } = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
      const content = utf8(`é ${AWS_KEY_ID}`), blob = await keyOf(content);
      const upload = blobPost(token, blob, content, mediaType);
      const request = scenario === 'split' ? new Request(upload, { body: new ReadableStream({
        start(c) { c.enqueue(content.slice(0, 1)); c.enqueue(content.slice(1)); c.close(); },
      }) }) : upload;
      expect(await json(await worker.fetch(request, e.env))).toMatchObject({ stored: true });
      const encoding = () => e.sqlite.query('SELECT utf8 FROM blobs WHERE key = ?').get(blob);
      if (scenario === 'historical' || scenario === 'damaged') e.sqlite.run('UPDATE blobs SET utf8 = NULL WHERE key = ?', [blob]);
      else expect(encoding()).toEqual({ utf8: 1 });
      const attach = (attachmentId: string) => worker.fetch(memberPost(token, envelope({
        eventId: crypto.randomUUID(), kind: 'attachment', payload: { attachmentId, blob },
      })), e.env);
      if (scenario === 'damaged') {
        const stored = e.bucket.objects.get(registeredObject(e.sqlite, 'proj_1', blob)!)!;
        stored.bytes[0] = 0xff;
        expect((await attach(crypto.randomUUID())).status).toBe(503);
        expect(encoding()).toEqual({ utf8: null });
        stored.bytes[0] = content[0]!;
      }
      for (let i = 0; i < 2; i++) {
        const id = crypto.randomUUID();
        expect(await json(await attach(id))).toMatchObject({ persisted: true });
        const response = await worker.fetch(await asOwner(e.db, '/api/projects/proj_1/processed/attachment/' + id), { ...e.env, ...OWNER_ENV });
        expect(await response.text()).toBe('é ' + '*'.repeat(AWS_KEY_ID.length));
      }
      expect(encoding()).toEqual({ utf8: 1 });
    } finally { e.sqlite.close(); }
  });

  it('canonicalizes media types and refuses anything outside the RFC 7231 grammar', () => {
    expect(canonicalMediaType('text/plain; charset=utf-8')).toBe('text/plain; charset=utf-8');
    expect(canonicalMediaType('Text/Plain;charset=UTF-8')).toBe('text/plain; charset=utf-8');
    expect(canonicalMediaType('image/png')).toBe('image/png');
    expect(canonicalMediaType('text/plain')).toBe('text/plain; charset=utf-8');
    expect(canonicalMediaType('application/vnd.api+json; version="2"')).toBe('application/vnd.api+json; version=2');
    expect(canonicalMediaType('application/vnd.api+json; profile="a b"')).toBe('application/vnd.api+json; profile=a b');
    // A quoted value carrying a separator is refused: a canonical form must not re-parse as more parameters than it had.
    for (const bad of [null, '', 'text', 'text/', '/plain', 'text/plain; charset', 'text/plain; =x', 'text plain', `text/${'a'.repeat(MAX_MEDIA_TYPE_CHARS)}`, 'text/plain; charset=utf-8; a=b; c=<', 'text/plain; name="a;b"', 'text/plain; charset=utf-8; name="x=y"', 'text/plain; name="a\r\nb"']) {
      expect({ bad, canonical: canonicalMediaType(bad) }).toEqual({ bad, canonical: null });
    }
  });

  it('reclaims an upload admitted before its first audit while preserving historical registrations', async () => {
    const e = sqliteEnv();
    const now = Date.now();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
    const key = await keyOf(bytes);
    const historical = 'a'.repeat(64);
    registerBlob(e.sqlite, { projectId: 'proj_1', key: historical, size: 1, receivedAt: now - 1 });
    try {
      expect(await json(await worker.fetch(blobPost(t.token, key, bytes), e.env))).toMatchObject({ stored: true });
      await freeOrphanedBlobs(e.serverEnv, Date.now() + BLOB_RESERVATION_TTL_MS + 1);
      expect(blobRow(e, key)).toBeNull();
      expect(blobRow(e, historical)).not.toBeNull();
    } finally { e.sqlite.close(); }
  });

  it('ages an upload from when it was registered, not from when its request began', async () => {
    const e = sqliteEnv();
    let now = Date.now();
    const server = createServer({ now: () => now, sourceOf: () => '1.2.3.4', fetchImpl: noOutboundFetch });
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
    const key = await keyOf(bytes);
    const putReal = e.bucket.put.bind(e.bucket);
    e.bucket.put = async (k, v, o) => { now += BLOB_RESERVATION_TTL_MS + 5; return putReal(k, v, o); };
    expect(await json(await server.handleRequest(blobPost(t.token, key, bytes), e.serverEnv))).toMatchObject({ stored: true });
    expect(e.sqlite.query('SELECT received_at FROM blobs WHERE key = ?').get(key)).toEqual({ received_at: now });
  });

  it('stores bytes under their own generation, records the row with the stored size and that generation, and charges the token', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const key = await keyOf(bytes);
    const res = await worker.fetch(blobPost(t.token, key, bytes, 'Text/Plain; charset=UTF-8'), e.env);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ stored: true, duplicate: false, key, size: bytes.byteLength, mediaType: 'text/plain; charset=utf-8' });
    expect(blobRow(e, key)).toEqual({ size: bytes.byteLength, media_type: 'text/plain; charset=utf-8', token_id: t.tokenId });
    const { generation } = e.sqlite.query(`SELECT generation FROM blobs WHERE key = ?`).get(key) as { generation: string };
    expect(generation).toMatch(GENERATION_GRAMMAR);
    expect(registeredObject(e.sqlite, 'proj_1', key)).toBe(`proj_1/${key}~${generation}`);
    expect(e.bucket.puts).toEqual([`proj_1/${key}~${generation}`]);
    expect(e.bucket.objects.get(`proj_1/${key}~${generation}`)).toEqual({ size: bytes.byteLength, contentType: 'text/plain; charset=utf-8', bytes });
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(bytes.byteLength);
    expect(journaled(e.sqlite)).toEqual([]);
  });

  it('admits an upload past the retired 1 GiB lifetime ceiling, filled by blobs or by event bodies alike: stored, and counted on top (#1416)', async () => {
    for (const fill of [fillToCeiling, fillToCeilingFromEvents]) {
      const e = sqliteEnv();
      const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
      fill(e, t.tokenId);
      const key = await keyOf(bytes);
      const res = await worker.fetch(blobPost(t.token, key, bytes), e.env);
      expect({ fill: fill.name, body: await json(res) }).toEqual({ fill: fill.name, body: { stored: true, duplicate: false, key, size: bytes.byteLength, mediaType: 'text/plain; charset=utf-8' } });
      expect(e.bucket.puts).toEqual([registeredObject(e.sqlite, 'proj_1', key)!]);
      expect(reservations(e)).toBe(0);
      expect(bytesWritten(e.sqlite, t.tokenId)).toBe(RETIRED_BYTE_CEILING + bytes.byteLength);
    }
  });

  it('lands a charge that carries the count past any size: another request moving the counter at any point of the upload refuses nothing', async () => {
    const upload = async (wrap: (db: RelationalStore, e: ReturnType<typeof sqliteEnv>) => RelationalStore) => {
      const e = sqliteEnv();
      const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
      e.env.MYCO_DB = wrap(e.env.MYCO_DB, e);
      return { e, t, res: await worker.fetch(blobPost(t.token, await keyOf(bytes), bytes), e.env) };
    };
    let calls = () => 0;
    const counted = await upload((db) => { const watched = counting(db); calls = watched.calls; return watched.store; });
    const total = calls();
    counted.e.sqlite.close();
    expect(total).toBeGreaterThan(2);
    for (let at = 1; at <= total; at++) {
      const { e, t, res } = await upload((db, fixture) =>
        changingAt(db, at, () => fixture.sqlite.query(`UPDATE member_credentials SET bytes_written = bytes_written + ?`).run(RETIRED_BYTE_CEILING)).store);
      try {
        expect({ at, status: res.status, stored: (await json(res)).stored }).toEqual({ at, status: 200, stored: true });
        expect({ at, blobs: count(e.sqlite, 'blobs'), reservations: reservations(e), charged: bytesWritten(e.sqlite, t.tokenId) })
          .toEqual({ at, blobs: 1, reservations: 0, charged: RETIRED_BYTE_CEILING + bytes.byteLength });
      } finally { e.sqlite.close(); }
    }
  });

  it('never takes bytes it did not put: an object already under the content\'s name is left alone, and the upload stores and charges its own', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const key = await keyOf(bytes);
    e.bucket.seed(`proj_1/${key}`, { size: bytes.byteLength, contentType: 'text/plain; charset=utf-8', bytes });
    const res = await worker.fetch(declaring(t.token, key, bytes, 1), e.env);
    expect(await json(res)).toEqual({ stored: true, duplicate: false, key, size: bytes.byteLength, mediaType: 'text/plain; charset=utf-8' });
    const object = registeredObject(e.sqlite, 'proj_1', key)!;
    expect(object).not.toBe(`proj_1/${key}`);
    expect(e.bucket.puts).toEqual([object]);
    expect(e.bucket.heads).toEqual([]);
    // The size charged is the size the store recorded for this upload's own bytes, not the length it declared.
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(bytes.byteLength);
    expect((blobRow(e, key) as { size: number }).size).toBe(bytesWritten(e.sqlite, t.tokenId));
    expect(e.bucket.objects.has(`proj_1/${key}`)).toBe(true);
    expect(journaled(e.sqlite)).toEqual([]);
  });

  it('answers a duplicate and journals its own bytes when another writer registers the content first, wherever that lands, releasing its reservation uncharged', async () => {
    for (const { at, e, t, key, ownStored, answer } of await racedUploads((token, key) => declaring(token, key, bytes, 1), (e, _tokenId, key) => otherWriter(e, key))) {
      try {
        if (ownStored) {
          expect({ at, answer, row: blobRow(e, key) }).toEqual({ at, answer: expect.objectContaining({ stored: true, duplicate: false }), row: expect.objectContaining({ token_id: t.tokenId }) });
          continue;
        }
        expect({ at, answer }).toEqual({ at, answer: { stored: true, duplicate: true, key, size: bytes.byteLength, mediaType: 'text/plain; charset=utf-8' } });
        expect({ at, charged: bytesWritten(e.sqlite, t.tokenId), reservations: reservations(e), journaled: journaled(e.sqlite) })
          .toEqual({ at, charged: 0, reservations: 0, journaled: [...e.bucket.puts].sort() });
        await drain(e);
        expect({ at, deleted: e.bucket.deletes, row: blobRow(e, key) })
          .toEqual({ at, deleted: e.bucket.puts, row: { size: bytes.byteLength, media_type: 'text/plain; charset=utf-8', token_id: 'other' } });
      } finally { e.sqlite.close(); }
    }
  });

  it('admits both of two in-flight uploads past the retired ceiling', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    fillToCeiling(e, t.tokenId);
    const other = utf8('other blob');
    const [a, b] = await Promise.all([
      worker.fetch(blobPost(t.token, await keyOf(bytes), bytes), e.env),
      worker.fetch(blobPost(t.token, await keyOf(other), other), e.env),
    ]);
    expect([(await json(a)).stored, (await json(b)).stored]).toEqual([true, true]);
    expect(e.bucket.puts.length).toBe(2);
    expect(reservations(e)).toBe(0);
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(RETIRED_BYTE_CEILING + bytes.byteLength + other.byteLength);
  });

  it('lands an event posted while an upload is in flight beside it, past the retired ceiling, and leaves no object without a row', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const event = envelope();
    const eventBytes = utf8(JSON.stringify(event)).byteLength;
    fillToCeilingFromEvents(e, t.tokenId);
    const key = await keyOf(bytes);
    // Held behind a property: the answer lands inside the store's own call, and
    // a bare binding reads as its initializer at every site after it.
    const interleaved: { answer: Record<string, unknown> | null } = { answer: null };
    const put = e.bucket.put.bind(e.bucket);
    e.bucket.put = async (objectKey, value, options) => {
      if (interleaved.answer === null) interleaved.answer = await json(await worker.fetch(memberPost(t.token, event), e.env));
      return put(objectKey, value, options);
    };
    const upload = await json(await worker.fetch(blobPost(t.token, key, bytes), e.env));
    expect(interleaved.answer).toEqual({ persisted: true, projected: true });
    expect(upload).toEqual({ stored: true, duplicate: false, key, size: bytes.byteLength, mediaType: 'text/plain; charset=utf-8' });
    expect(count(e.sqlite, 'events')).toBe(1);
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(RETIRED_BYTE_CEILING + eventBytes + bytes.byteLength);
    expect(reservations(e)).toBe(0);
    const rowed = new Set([registeredObject(e.sqlite, 'proj_1', key)]);
    expect([...e.bucket.objects.keys()].filter((k) => !rowed.has(k))).toEqual([]);
  });

  it('lands an upload that outlives its reservation while nothing consumed it: the reconcile holds it for a fresh TTL and the row registers', async () => {
    const e = sqliteEnv();
    let now = Date.now();
    const server = createServer({ now: () => now, sourceOf: () => '1.2.3.4', fetchImpl: noOutboundFetch });
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
    const key = await keyOf(bytes);
    const event = envelope();
    const during: { answer: Record<string, unknown> | null } = { answer: null };
    const putReal = e.bucket.put.bind(e.bucket);
    e.bucket.put = async (k, v, o) => {
      now += BLOB_RESERVATION_TTL_MS + 1;
      during.answer = await json(await server.handleRequest(memberPost(t.token, event), e.serverEnv));
      return putReal(k, v, o);
    };
    const res = await json(await server.handleRequest(blobPost(t.token, key, bytes), e.serverEnv));
    expect(during.answer).toEqual({ persisted: true, projected: true });
    expect(res).toEqual({ stored: true, duplicate: false, key, size: bytes.byteLength, mediaType: 'text/plain; charset=utf-8' });
    expect(journaled(e.sqlite)).toEqual([]);
    expect(count(e.sqlite, 'blobs')).toBe(1);
    expect(reservations(e)).toBe(0);
  });

  it('holds a reconciled reservation for a fresh TTL: another upload by the same credential after the original expiry does not consume it, and both land', async () => {
    const e = sqliteEnv();
    const startedAt=Date.now();
    let now = startedAt;
    const server = createServer({ now: () => now, sourceOf: () => '1.2.3.4', fetchImpl: noOutboundFetch });
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
    const key = await keyOf(bytes);
    const other = utf8('other blob');
    const putReal = e.bucket.put.bind(e.bucket);
    let advanced = false;
    e.bucket.put = async (k, v, o) => { if (!advanced) { advanced = true; now += BLOB_RESERVATION_TTL_MS + 1; } return putReal(k, v, o); };
    const during: { answer: Record<string, unknown> | null } = { answer: null };
    let fired = false;
    const db = e.env.MYCO_DB;
    e.env.MYCO_DB = {
      ...db,
      batch: async (statements: PreparedStatement[]) => {
        const moved = await db.batch(statements);
        const held=e.sqlite.query('SELECT expires_at FROM blob_reservations WHERE project_id=? AND key=?')
          .get('proj_1',key) as {expires_at:number}|null;
        if (!fired && held!==null && held.expires_at>startedAt+BLOB_RESERVATION_TTL_MS) {
          fired = true;
          during.answer = await json(await server.handleRequest(blobPost(t.token, await keyOf(other), other), e.serverEnv));
        }
        return moved;
      },
    };
    const res = await json(await server.handleRequest(blobPost(t.token, key, bytes), e.serverEnv));
    during.answer ??= await json(await server.handleRequest(blobPost(t.token,await keyOf(other),other),e.serverEnv));
    expect(during.answer).toEqual({ stored: true, duplicate: false, key: await keyOf(other), size: other.byteLength, mediaType: 'text/plain; charset=utf-8' });
    expect(res).toEqual({ stored: true, duplicate: false, key, size: bytes.byteLength, mediaType: 'text/plain; charset=utf-8' });
    expect(count(e.sqlite, 'blobs')).toBe(2);
    expect(journaled(e.sqlite)).toEqual([]);
    expect(reservations(e)).toBe(0);
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(bytes.byteLength + other.byteLength);
  });

  it('refuses as retryable, and never registers, an upload paused past its authority after its bytes landed: the drain consumed the authority and deleted exactly those bytes, and the retry stores a fresh generation', async () => {
    const e = sqliteEnv();
    let now = Date.now();
    const server = createServer({ now: () => now, sourceOf: () => '1.2.3.4', fetchImpl: noOutboundFetch });
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
    const key = await keyOf(bytes);
    const put = e.bucket.put.bind(e.bucket);
    let paused = false;
    e.bucket.put = async (objectKey, value, options) => {
      const stored = await put(objectKey, value, options);
      if (!paused) {
        paused = true;
        now += BLOB_RESERVATION_TTL_MS + 1;
        await drainObjectReleases(e.serverEnv,now,()=>now);
      }
      return stored;
    };
    const first = await server.handleRequest(blobPost(t.token, key, bytes), e.serverEnv);
    expect(first.status).toBe(503);
    expect(await json(first)).toEqual({ stored: false, code: 'unavailable', reason: 'unavailable' });
    const abandoned = journaled(e.sqlite)[0]!;
    expect(abandoned).toBeDefined();
    expect(e.bucket.objects.has(abandoned)).toBe(false);
    expect([count(e.sqlite, 'blobs'), reservations(e), bytesWritten(e.sqlite, t.tokenId)]).toEqual([0, 0, 0]);
    expect(journaled(e.sqlite)).toEqual([abandoned]);
    await drainObjectReleases(e.serverEnv,now,()=>now);
    expect(journaled(e.sqlite)).toEqual([]);

    expect(await json(await server.handleRequest(blobPost(t.token, key, bytes), e.serverEnv)))
      .toEqual({ stored: true, duplicate: false, key, size: bytes.byteLength, mediaType: 'text/plain; charset=utf-8' });
    const registered = registeredObject(e.sqlite, 'proj_1', key)!;
    expect(registered).not.toBe(abandoned);
    expect(e.bucket.objects.has(registered)).toBe(true);
  });

  for (const taken of [0, 1]) it(`returns a retryable refusal when the drain consumes a reconciled upload before publication${taken ? ', also once another machine stored the same bytes' : ''}`, async () => {
    const e = sqliteEnv();
    const startedAt=Date.now();
    let now = startedAt;
    const server = createServer({ now: () => now, sourceOf: () => '1.2.3.4', fetchImpl: noOutboundFetch });
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
    const key = await keyOf(bytes);
    const put=e.bucket.put.bind(e.bucket);
    e.bucket.put=async(...args)=>{const stored=await put(...args);now+=1;return stored;};
    let fired = false;
    const db = e.env.MYCO_DB;
    e.env.MYCO_DB = {
      ...db,
      batch: async (statements: PreparedStatement[]) => {
        const moved = await db.batch(statements);
        const held=e.sqlite.query('SELECT expires_at FROM blob_reservations WHERE project_id=? AND key=?')
          .get('proj_1',key) as {expires_at:number}|null;
        if (!fired && held!==null && held.expires_at>startedAt+BLOB_RESERVATION_TTL_MS) {
          fired = true;
          if (taken) otherWriter(e, key);
          now += BLOB_RESERVATION_TTL_MS + 1;
          await drainObjectReleases(e.serverEnv,now,()=>now);
        }
        return moved;
      },
    };
    const res = await server.handleRequest(blobPost(t.token, key, bytes), e.serverEnv);
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({stored:false,code:'unavailable'});
    expect(e.bucket.objects.size).toBe(0);
    expect([count(e.sqlite,'blobs'),reservations(e),bytesWritten(e.sqlite,t.tokenId)]).toEqual([taken,0,0]);
    expect(await json(await server.handleRequest(blobPost(t.token, key, bytes), e.serverEnv))).toMatchObject({ stored: true, duplicate: taken === 1 });
  });

  it('keeps a completed upload through a whole acknowledged deletion of another upload of the same content: each deletes only its own generation', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const other = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now());
    const key = await keyOf(bytes);
    const put = e.bucket.put.bind(e.bucket);
    const refused: { answer: Record<string, unknown> | null } = { answer: null };
    let nested = false;
    e.bucket.put = async (objectKey, value, options) => {
      const stored = await put(objectKey, value, options);
      if (nested) {
        // The other upload's bytes have landed; its credential is revoked before it reconciles.
        revokeIn(e.sqlite, other.tokenId);
      } else if (refused.answer === null) {
        // This upload's bytes have landed and it has not registered. Another upload of the same bytes stores its own
        // copy, is refused at reconcile, and its clean-up is deleted and acknowledged before this one resumes.
        nested = true;
        refused.answer = await json(await worker.fetch(blobPost(other.token, key, bytes), e.env));
        nested = false;
        await drain(e);
      }
      return stored;
    };
    const res = await json(await worker.fetch(blobPost(t.token, key, bytes), e.env));
    expect(refused.answer).toEqual(UNAVAILABLE_BODY);
    expect(res).toEqual({ stored: true, duplicate: false, key, size: bytes.byteLength, mediaType: 'text/plain; charset=utf-8' });
    const [own, theirs] = e.bucket.puts;
    expect(e.bucket.deletes).toEqual([theirs!]);
    expect(registeredObject(e.sqlite, 'proj_1', key)).toBe(own!);
    expect(e.bucket.objects.get(own!)?.bytes).toEqual(bytes);
  });

  it('keeps what another writer registered while this upload, refused wherever its credential is revoked, was in flight: it journals only its own generation', async () => {
    const race = (e: ReturnType<typeof sqliteEnv>, tokenId: string, key: string) => { otherWriter(e, key); revokeIn(e.sqlite, tokenId); };
    let refusedInFlight = false;
    for (const { at, e, t, key, ownStored, answer } of await racedUploads((token, key) => blobPost(token, key, bytes), race)) {
      try {
        if (ownStored) continue;
        // Refused, or answered as the other writer's duplicate: never stored as its own.
        expect({ at, own: answer.stored === true && answer.duplicate === false }).toEqual({ at, own: false });
        if (e.bucket.puts.length > 0) refusedInFlight = true;
        expect({ at, journaled: journaled(e.sqlite), reservations: reservations(e) }).toEqual({ at, journaled: [...e.bucket.puts].sort(), reservations: 0 });
        await drain(e);
        expect({ at, deleted: e.bucket.deletes, row: blobRow(e, key), charged: bytesWritten(e.sqlite, t.tokenId) })
          .toEqual({ at, deleted: e.bucket.puts, row: { size: bytes.byteLength, media_type: 'text/plain; charset=utf-8', token_id: 'other' }, charged: 0 });
      } finally { e.sqlite.close(); }
    }
    expect(refusedInFlight).toBe(true);
  });

  for (const [name, end, restore] of [
    ['credential expires', 'UPDATE member_credentials SET expires_at=1', `UPDATE member_credentials SET expires_at=${Date.now() + 10_000_000}`],
    ['credential is bound to another Project', "UPDATE member_credentials SET bound_project_id='proj_2',rotates=0,purpose='sandbox',source_enrollment_id='e'", "UPDATE member_credentials SET bound_project_id=NULL,rotates=1,purpose='person',source_enrollment_id=NULL"],
    ['member is removed', "UPDATE members SET revoked_at=1 WHERE id='mem_machine_1'", 'UPDATE members SET revoked_at=NULL'],
    ['Project is archived', 'UPDATE projects SET archived_at=1', 'UPDATE projects SET archived_at=NULL'],
  ] as const) it(`registers, credits and attributes nothing when the ${name} after the bytes landed, releases them, and stores the retry`, async () => {
    const e = sqliteEnv();
    try {
      const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now()), key = await keyOf(bytes);
      const upload = async () => json(await worker.fetch(blobPost(t.token, key, bytes), e.env));
      const put = e.bucket.put.bind(e.bucket);
      let ended = false;
      e.bucket.put = async (...args) => { const object = await put(...args); if (!ended) { ended = true; e.sqlite.run(end); } return object; };
      expect(await upload()).toEqual(UNAVAILABLE_BODY);
      expect([e.bucket.puts.length, blobRow(e, key), bytesWritten(e.sqlite, t.tokenId), count(e.sqlite, 'raw_resources'), reservations(e), journaled(e.sqlite)]).toEqual([1, null, 0, 0, 0, e.bucket.puts]);
      await drain(e);
      expect(e.bucket.objects.size).toBe(0);
      e.sqlite.run(restore);
      expect(await upload()).toMatchObject({ stored: true, duplicate: false });
      expect(await upload()).toMatchObject({ stored: true, duplicate: true });
      expect([bytesWritten(e.sqlite, t.tokenId), count(e.sqlite, 'raw_resources')]).toEqual([bytes.byteLength, 1]);
    } finally { e.sqlite.close(); }
  });

  it('registers nothing under a reservation that no longer stands for these exact bytes, and journals them', async () => {
    for (const change of ["key='other'", "token_id='other'", 'size=size+1', "project_id='proj_2'"]) {
      const e = sqliteEnv();
      const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
      e.env.MYCO_DB = changingAtStatement(e.env.MYCO_DB, 'storage.registerContent', () => { e.sqlite.run(`UPDATE blob_reservations SET ${change}`); }).store;
      expect(await json(await worker.fetch(blobPost(t.token, await keyOf(bytes), bytes), e.env)), change).toEqual(UNAVAILABLE_BODY);
      expect([count(e.sqlite, 'blobs'), count(e.sqlite, 'raw_resources'), bytesWritten(e.sqlite, t.tokenId), reservations(e), journaled(e.sqlite)], change).toEqual([0, 0, 0, 0, e.bucket.puts]);
      e.sqlite.close();
    }
  });

  it('leaves no permanent count on any fault between reserving and recording, and lands past an abandoned reservation', async () => {
    for (const fault of ['database unavailable','PUT rejected','PUT answer lost','database unavailable after PUT','registration batch fails'] as const) {
      const e=sqliteEnv();
      const t=await issueMemberToken(e.db,{memberId:'mem_machine_1',machineId:'machine_1'},Date.now());
      let unavailable=fault==='database unavailable';
      const db=e.env.MYCO_DB;
      e.env.MYCO_DB=refusingWrites(db,'store unavailable',()=>{
        if(!unavailable) return false;
        unavailable=false;
        return true;
      });
      const put=e.bucket.put.bind(e.bucket);
      e.bucket.put=async(...args)=>{
        if(fault==='PUT rejected') throw new Error('store unavailable');
        const object=await put(...args);
        if(fault==='PUT answer lost') throw new Error('PUT answer lost');
        if(fault==='database unavailable after PUT') unavailable=true;
        return object;
      };
      if(fault==='registration batch fails') e.sqlite.run("CREATE TRIGGER fail_registration BEFORE INSERT ON blobs BEGIN SELECT RAISE(ABORT,'registration batch fails'); END");
      const before=bytesWritten(e.sqlite,t.tokenId);
      const response=await worker.fetch(blobPost(t.token,await keyOf(bytes),bytes),e.env);
      expect(response.status,fault).toBe(503);
      expect(await json(response),fault).toMatchObject({stored:false,code:'unavailable'});
      expect([bytesWritten(e.sqlite,t.tokenId),reservations(e)],fault).toEqual([before,0]);
      expect(bytesWritten(e.sqlite,t.tokenId),fault).toBe(storedSum(e,t.tokenId));
      e.sqlite.close();
    }

    // A reservation left behind by a request that never returned, however large, holds nothing back.
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    e.sqlite.query(`INSERT INTO blob_reservations (reservation_id, project_id, key, token_id, size, expires_at) VALUES ('abandoned', 'proj_1', ?, ?, ?, ?)`)
      .run('a'.repeat(64), t.tokenId, RETIRED_BYTE_CEILING, Date.now() - 1);
    const res = await worker.fetch(blobPost(t.token, await keyOf(bytes), bytes), e.env);
    expect(await json(res)).toEqual({ stored: true, duplicate: false, key: await keyOf(bytes), size: bytes.byteLength, mediaType: 'text/plain; charset=utf-8' });
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(storedSum(e, t.tokenId));
  });

  it('consumes every expired reservation of the token as it reserves, journaling the bytes of each, and keeps the live ones', async () => {
    // A request that dies between reserving and recording leaves its row behind. The row stops counting at its expiry,
    // and the next reservation consumes it, so the table is bounded by the requests in flight, not by the faults seen.
    // Its bytes may have landed under its generation, so they are journaled for the drain in the same transaction.
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const other = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now());
    const dead = [1, 2, 3].map(() => crypto.randomUUID());
    const seed = (id: string, tokenId: string, expiresAt: number) =>
      e.sqlite.query(`INSERT INTO blob_reservations (reservation_id, project_id, key, token_id, size, expires_at) VALUES (?, 'proj_1', ?, ?, 1, ?)`)
        .run(id, 'a'.repeat(64), tokenId, expiresAt);
    dead.forEach((id, n) => seed(id, t.tokenId, Date.now() - n - 1));
    seed('live', t.tokenId, Date.now() + BLOB_RESERVATION_TTL_MS);
    seed('other-dead', other.tokenId, Date.now() - 1);
    expect(reservations(e)).toBe(5);

    const res = await worker.fetch(blobPost(t.token, await keyOf(bytes), bytes), e.env);
    expect((await json(res)).stored).toBe(true);
    expect(e.sqlite.query(`SELECT reservation_id FROM blob_reservations ORDER BY reservation_id`).all())
      .toEqual([{ reservation_id: 'live' }, { reservation_id: 'other-dead' }]);
    expect(journaled(e.sqlite)).toEqual(dead.map((id) => `proj_1/${'a'.repeat(64)}~${id}`).sort());
  });

  it('holds stored bytes to the blob ceiling, so a store that answers with more than the route admits charges nothing and journals the bytes', async () => {
    // The route caps the length the caller declares. The store measures what it stored, and the same ceiling
    // decides whether it may be registered.
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const key = await keyOf(bytes);
    const put = e.bucket.put.bind(e.bucket);
    e.bucket.put = async (objectKey, value, options) => { await put(objectKey, value, options); return { size: MAX_BLOB_BYTES + 1 }; };
    const res = await worker.fetch(blobPost(t.token, key, bytes), e.env);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ stored: false, code: 'blob_cap', final: true, reason: expect.stringContaining('the limit is') });
    expect(count(e.sqlite, 'blobs')).toBe(0);
    expect(reservations(e)).toBe(0);
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(0);
    expect(journaled(e.sqlite)).toEqual(e.bucket.puts);
  });

  it('answers the same member’s repeated upload as a duplicate, uncharged, without writing or consulting the store', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const t3 = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_3' }, Date.now());
    const key = await keyOf(bytes);
    await worker.fetch(blobPost(t.token, key, bytes), e.env);
    const again = await worker.fetch(blobPost(t3.token, key, bytes, 'image/png'), e.env);
    expect(await json(again)).toEqual({ stored: true, duplicate: true, key, size: bytes.byteLength, mediaType: 'text/plain; charset=utf-8' });
    expect(e.bucket.puts).toEqual([registeredObject(e.sqlite, 'proj_1', key)!]);
    expect(e.bucket.heads).toEqual([]);
    expect(journaled(e.sqlite)).toEqual([]);
    expect(bytesWritten(e.sqlite, t3.tokenId)).toBe(0);
    expect(blobRow(e, key)).toEqual({ size: bytes.byteLength, media_type: 'text/plain; charset=utf-8', token_id: t.tokenId });
  });

  it('refuses a digest mismatch terminally, writing no object and no row and releasing the reservation', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const wrongKey = await keyOf(utf8('not these bytes'));
    const res = await worker.fetch(blobPost(t.token, wrongKey, bytes), e.env);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ stored: false, code: 'digest_mismatch', final: true, reason: 'digest mismatch' });
    expect(e.bucket.objects.size).toBe(0);
    expect(count(e.sqlite, 'blobs')).toBe(0);
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(0);
    e.bucket.failNextPut = 'put: The SHA-256 checksum you specified did not match what we received. (10037)';
    const key = await keyOf(bytes);
    expect(await json(await worker.fetch(blobPost(t.token, key, bytes), e.env))).toEqual({ stored: false, code: 'digest_mismatch', final: true, reason: 'digest mismatch' });
    e.bucket.failNextPut = 'R2 put failed (10037)';
    expect(await json(await worker.fetch(blobPost(t.token, key, bytes), e.env))).toEqual({ stored: false, code: 'digest_mismatch', final: true, reason: 'digest mismatch' });
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(0);
    // The R2 error code is Cloudflare's to recognise, not the shared classifier's:
    // shared code matches the digest TEXT, the adapter matches the CODE.
    expect(classifyBlobStore(new Error('anything (10037)'))).toBe('other');
    expect(classifyBlobStore(new Error('anything (10037)'), classifyR2BlobFailure)).toBe('digest');
    expect(classifyBlobStore(new Error('put: length of the provided value does not match the declared length'))).toBe('other');
  });

  it('answers any other store failure with 503, journals the generation a put that threw may still have written, and the retry stores under a fresh one', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const key = await keyOf(bytes);
    e.bucket.failNextPut = 'R2 is having a moment';
    const res = await worker.fetch(blobPost(t.token, key, bytes), e.env);
    expect(res.status).toBe(503);
    expect(await json(res)).toEqual({ stored: false, code: 'unavailable', reason: 'unavailable' });
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(0);
    expect(journaled(e.sqlite)).toEqual([e.bucket.puts[0]!]);
    expect(reservations(e)).toBe(0);
    expect(await json(await worker.fetch(blobPost(t.token, key, bytes), e.env))).toEqual({ stored: true, duplicate: false, key, size: bytes.byteLength, mediaType: 'text/plain; charset=utf-8' });
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(bytes.byteLength);
    expect(registeredObject(e.sqlite, 'proj_1', key)).toBe(e.bucket.puts[1]);
    expect(e.bucket.puts[1]).not.toBe(e.bucket.puts[0]);
  });

  it('refuses an empty body before reserving', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const empty = new Uint8Array(0);
    expect(await json(await worker.fetch(blobPost(t.token, await keyOf(empty), empty), e.env))).toEqual({ stored: false, code: 'empty_body', final: false, reason: 'empty body' });
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(0);
    expect(e.bucket.puts).toEqual([]);
  });

  it('refuses an invalid content-type before reserving, and requires content-length and the cap before the body', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const key = await keyOf(bytes);
    expect(await json(await worker.fetch(blobPost(t.token, key, bytes, 'nonsense'), e.env))).toEqual({ stored: false, code: 'media_type', final: true, reason: 'invalid content-type' });
    expect(bytesWritten(e.sqlite, t.tokenId)).toBe(0);
    const noType = new Request(`https://s/blobs/${key}`, { method: 'POST', headers: memberHeaders(t.token, { 'content-length': String(bytes.byteLength) }), body: bytes });
    noType.headers.delete('content-type');
    expect(await json(await worker.fetch(noType, e.env))).toEqual({ stored: false, code: 'media_type', final: true, reason: 'invalid content-type' });
    const big = new Request(`https://s/blobs/${key}`, { method: 'POST', headers: memberHeaders(t.token, { 'content-type': 'text/plain', 'content-length': String(MAX_BLOB_BYTES + 1) }), body: bytes });
    expect(await json(await worker.fetch(big, e.env))).toEqual({ stored: false, code: 'blob_cap', final: true, reason: expect.stringContaining('the limit is') });
    expect(e.bucket.puts).toEqual([]);
  });

  it('scopes blobs by project: the same bytes uploaded under two projects are two rows and two objects', async () => {
    const e = sqliteEnv();
    const t1 = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const t2 = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now());
    const key = await keyOf(bytes);
    // The Project comes from the request, not the credential: the second upload has to
    // name proj_2 explicitly, or both land in the same Project and the second is a duplicate.
    expect((await json(await worker.fetch(blobPost(t1.token, key, bytes), e.env))).duplicate).toBe(false);
    expect((await json(await worker.fetch(blobPost(t2.token, key, bytes, undefined, { [PROJECT_HEADER]: 'proj_2' }), e.env))).duplicate).toBe(false);
    expect(count(e.sqlite, 'blobs')).toBe(2);
    expect([...e.bucket.objects.keys()].sort()).toEqual([registeredObject(e.sqlite, 'proj_1', key)!, registeredObject(e.sqlite, 'proj_2', key)!].sort());
    expect([...e.bucket.objects.keys()].map((k) => k.split('~')[0]).sort()).toEqual([`proj_1/${key}`, `proj_2/${key}`]);
  });

  it('accepts a body at the cap and rejects a path that is not a lowercase hex digest', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const big = new Uint8Array(1024);
    const key = await keyOf(big);
    expect((await json(await worker.fetch(blobPost(t.token, key, big, 'application/octet-stream'), e.env))).stored).toBe(true);
    for (const path of [`/blobs/${key.toUpperCase()}`, `/blobs/${key.slice(1)}`, '/blobs/']) {
      const res = await worker.fetch(new Request(`https://s${path}`, { method: 'POST', headers: memberHeaders(t.token, { 'content-type': 'text/plain', 'content-length': '1' }), body: new Uint8Array(1) }), e.env);
      expect({ path, status: res.status }).toEqual({ path, status: 401 });
    }
  });
});
