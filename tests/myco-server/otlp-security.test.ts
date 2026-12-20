import { publishFixture, uuid } from './helpers/fixtures.js';
import { AWS_KEY_ID } from '../helpers/secret-corpus.js';
import { expect, it } from 'bun:test';
import { telemetryFixture as fixture } from './helpers/telemetry-fixture.js';
import { TELEMETRY_NOW as NOW, telemetryAttribute, telemetryBatch, telemetrySpan, telemetryTrace, telemetryId } from './helpers/telemetry.js';
import {
  TELEMETRY_BODY_BYTES,
  TELEMETRY_REQUESTS_PER_KEY,
  TELEMETRY_KEY_LIMIT,
  TELEMETRY_SPAN_LIMIT,
  TELEMETRY_FUTURE_MS,
  TELEMETRY_MATCH_WAIT_MS,
  TELEMETRY_RETENTION_MS,
  TELEMETRY_REQUEUE_PAGE,
} from '@myco-server-worker/core/telemetry-policy.js';
import { reconcileTelemetry } from '@myco-server-worker/core/telemetry-matching.js';
import { runTelemetryWork } from '@myco-server-worker/core/telemetry-work.js';
import { invocationsForSession } from '@myco-server-worker/core/telemetry-invocations.js';
import { changeMembership } from '@myco-server-worker/db/identity/project-memberships.js';
import { placeUnderOwnClaim } from '@myco-server-worker/db/identity/project-memberships.js';
import { drainTelemetryRequeue } from '@myco-server-worker/db/telemetry/requeue.js';
import { unmasked } from './helpers/d1.js';
import { changingAtStatement, sweepChange } from './helpers/store-faults.js';
import { sessionFamily, type SessionFamily } from '@myco-server-worker/read/family.js';
import { eachUnit } from './helpers/two-scale.js';

it('bounds streaming bodies and coalesces new spans behind one deferred work wake', async () => {
  const f = await fixture(),
    pending: Array<() => Promise<void>> = [];
  let wakes = 0;
  f.env.afterResponse = (work) => pending.push(work);
  f.env.wake = async () => {
    wakes++;
  };
  expect((await f.send({}, '/v1/traces', { 'content-type': 'text/plain' })).status).toBe(400);
  expect((await f.send('{')).status).toBe(400);
  await f.send({});
  await f.send({}, '/v1/logs');
  await f.send({}, '/v1/metrics');
  const chunk = new TextEncoder().encode(' '.repeat(8192));
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent > TELEMETRY_BODY_BYTES) {
        controller.close();
        return;
      }
      sent += chunk.length;
      controller.enqueue(chunk);
    },
  });
  expect((await f.send(body)).status).toBe(413);
  expect(pending).toHaveLength(0);
  const good = telemetrySpan(1, { at: NOW + 120000 }),
    old = { ...telemetrySpan(2), startTimeUnixNano: 1_000_000, endTimeUnixNano: 2_000_000 };
  const future = telemetrySpan(3, { at: NOW + TELEMETRY_FUTURE_MS + 1 });
  expect(await (await f.send(telemetryBatch([good, old, future]))).json()).toMatchObject({
    partialSuccess: { rejectedSpans: '2' },
  });
  expect((await f.keys())[0]!.clockSkewMs).toBe(-121000);
  expect(pending).toHaveLength(1);
  expect(wakes).toBe(0);
  await pending.shift()!();
  expect(wakes).toBe(1);
  await f.send(telemetryBatch([good, telemetrySpan(4)]));
  expect(pending).toHaveLength(0);
  f.e.sqlite.close();
});

it('checks the smaller key bucket first and recomputes live-key quotas', async () => {
  const f = await fixture(),
    used = new Map<string, number>();
  let remaining = TELEMETRY_REQUESTS_PER_KEY + 1;
  f.env.tokenLimit = {
    limit: async ({ key }) => {
      const n = (used.get(key) ?? 0) + 1;
      used.set(key, n);
      return { success: n <= TELEMETRY_REQUESTS_PER_KEY };
    },
  };
  f.env.sourceLimit = {
    limit: async ({ key }) => ({ success: key !== 'telemetry:deployment' || remaining-- > 0 }),
  };
  for (let i = 0; i < TELEMETRY_REQUESTS_PER_KEY; i++)
    expect((await f.send({}, '/v1/logs')).status).toBe(200);
  expect((await f.send({}, '/v1/logs')).status).toBe(429);
  expect((await f.keys())[0]!.spanQuota).toBe(TELEMETRY_SPAN_LIMIT);
  const other = await f.issue('Other sender');
  expect((await f.send({}, '/v1/logs', { authorization: `Bearer ${other.key}` })).status).toBe(200);
  f.env.sourceLimit = { limit: async () => ({ success: true }) };
  f.env.tokenLimit = { limit: async () => ({ success: true }) };
  const quota = Math.floor(TELEMETRY_SPAN_LIMIT / TELEMETRY_KEY_LIMIT);
  await eachUnit(
    f.e.db,
    0,
    quota + 1,
    `INSERT INTO telemetry_spans(key_id,trace_id,span_id,name,kind,start_ns,end_ns,start_ms,end_ms,attributes,status,received_at)
 SELECT ?3,printf('%032x',i/512+9000),printf('%016x',i+1),'fixture',1,'0','0',0,0,'{}',0,?4 FROM n`,
    f.id,
    NOW,
  );
  for (let i = 2; i < TELEMETRY_KEY_LIMIT; i++)
    await f.issue(`Sender ${i}`);
  expect((await f.owner('/api/telemetry/keys', { label: 'One too many' })).status).toBe(409);
  const prior = (await f.keys()).find(k => k.label === 'Sender 2')!;
  expect((await f.owner(`/api/telemetry/keys/${prior.id}/rotate`, {})).status).toBe(201);
  expect((await f.keys()).find((row) => row.id === f.id)).toMatchObject({
    usedSpans: quota + 1,
    spanQuota: quota,
    dailySpans: Math.floor(quota / 30),
    quotaReached: true,
  });
  expect(await (await f.send(telemetryBatch([telemetrySpan(1, { trace: 99999 }), telemetrySpan(1, { trace: 99999 })]))).json()).toMatchObject({
    partialSuccess: { rejectedSpans: '2', errorMessage: expect.stringContaining('key span quota') },
  });
  expect(
    await (
      await f.send(telemetryBatch([telemetrySpan(1, { trace: 99999 })]), '/v1/traces', {
        authorization: `Bearer ${other.key}`,
      })
    ).json(),
  ).toEqual({});
  await f.owner(`/api/telemetry/keys/${other.id}/revoke`, {});
  expect(await (await f.send(telemetryBatch([telemetrySpan(1, { trace: 99999 })]))).json()).toEqual({});
  f.e.sqlite.close();
});

it('lists each key\'s reports as detail and never lets one decide a session\'s family, through long leads and revocation', async () => {
  const f = await fixture();
  await f.start('lead');
  await f.start('decoy', 'proj_2');
  await f.start('worker');
  await f.capture('worker', 'prompt', { promptId: uuid(125), text: 'A relayed instruction', origin: 'user' });
  await publishFixture(f.e, NOW);
  const other = await f.issue('Other sender');
  const family = async () => {
    const read = (await sessionFamily(unmasked(f.e.db), { projectId: 'proj_1' }, 'worker', { quietBefore: null })) as SessionFamily;
    return { startedBy: read.startedBy, continues: read.continues, chain: read.chain, chainEnd: read.chainEnd };
  };
  const none = { startedBy: null, continues: null, chain: [], chainEnd: 'root' as const };
  const child = telemetrySpan(3, { parent: 1, conversation: 'worker', operation: 'invoke_agent' });
  await f.send(telemetryBatch([child]));
  await f.send(telemetryBatch([telemetrySpan(1, { conversation: 'decoy' })]), '/v1/traces', {
    authorization: `Bearer ${other.key}`,
  });
  await reconcileTelemetry(f.e.db, NOW);
  expect(await family()).toEqual(none);
  const long = {
    ...telemetrySpan(1, { conversation: 'lead', at: NOW - 2 * 60 * 60 * 1000 }),
    endTimeUnixNano: String(BigInt(NOW + 1000) * 1000000n),
  };
  expect(await (await f.send(telemetryBatch([long]))).json()).toEqual({});
  await reconcileTelemetry(f.e.db, NOW);
  expect(await family()).toEqual(none);
  expect(
    await (
      await f.send(telemetryBatch([child]), '/v1/traces', { authorization: `Bearer ${other.key}` })
    ).json(),
  ).toEqual({});
  await reconcileTelemetry(f.e.db, NOW);
  expect((await invocationsForSession(f.e.db, 'proj_1', 'worker')).rows.map((row) => row.keyLabel).sort()).toEqual(['Other sender', 'test sender']);
  expect(await family()).toEqual(none);
  f.advance(NOW + TELEMETRY_MATCH_WAIT_MS + 10_000);
  await f.owner(`/api/telemetry/keys/${other.id}/revoke`, {});
  expect((await invocationsForSession(f.e.db, 'proj_1', 'worker')).rows.map((row) => row.keyLabel)).toEqual(['test sender']);
  expect(await family()).toEqual(none);

  f.e.sqlite.close();
});

it('stores a span with every captured string masked and its other words kept', async () => {
  const f = await fixture();
  const hidden = '*'.repeat(AWS_KEY_ID.length);
  const span = telemetrySpan(1, { agent: `worker ${AWS_KEY_ID}`, attributes: [
    telemetryAttribute('vcs.repository.url.full', `https://reader:${AWS_KEY_ID}@host.invalid/team/repo`),
    telemetryAttribute('vcs.ref.head.name', `fix/${AWS_KEY_ID}`)] });
  expect((await f.send(telemetryBatch([{ ...span, name: `launch ${AWS_KEY_ID}` }]))).status).toBe(200);
  const stored = f.e.sqlite.query('SELECT * FROM telemetry_spans').get() as { name: string; agent_name: string; attributes: string };
  expect(JSON.stringify(stored)).not.toContain(AWS_KEY_ID);
  expect(stored).toMatchObject({ name: `launch ${hidden}`, agent_name: `worker ${hidden}` });
  expect(JSON.parse(stored.attributes)).toMatchObject({ 'vcs.repository.url.full': expect.stringContaining('@host.invalid/team/repo'), 'vcs.ref.head.name': `fix/${hidden}` });
  f.e.sqlite.close();
});

it('stores an export whole or not at all when its key ends at any point of the request', async () => {
  const f = await fixture(), { sqlite } = f.e;
  const stored = () => [sqlite.query('SELECT COUNT(*) AS spans FROM telemetry_spans').get(), sqlite.query('SELECT accepted,rejected FROM telemetry_counts').all(), sqlite.query('SELECT last_used_at FROM telemetry_keys').get()];
  const nothing = stored(), whole = [{ spans: 1 }, [{ accepted: 1, rejected: 1 }], { last_used_at: NOW }];
  const ends = [() => sqlite.run(`UPDATE telemetry_keys SET revoked_at=${NOW}`), () => sqlite.run('UPDATE telemetry_keys SET rotated_to=id'), () => f.advance(NOW + TELEMETRY_MATCH_WAIT_MS * 20)];
  const undo = () => {
    f.advance(NOW);
    for (const reset of ['DELETE FROM telemetry_spans', 'DELETE FROM telemetry_counts', 'UPDATE telemetry_keys SET last_used_at=NULL,revoked_at=NULL,rotated_to=NULL']) sqlite.run(reset);
  };
  for (const change of ends) {
    const seen = new Set<number>();
    await sweepChange(f.e.db, {
      request: (db) => { f.env.db = db; return f.send(telemetryBatch([telemetrySpan(1), { ...telemetrySpan(2), name: '' }])); },
      change, undo, stored: () => JSON.stringify(stored()) !== JSON.stringify(nothing),
      check: async (answer, { landed }) => {
        seen.add(answer.status);
        if (change !== ends[2]) expect(answer.status).toBe(landed ? 401 : 200);
        expect(stored()).toEqual(answer.status === 200 ? whole : nothing);
        if (answer.status !== 200) expect([answer.headers.get('www-authenticate'), await answer.json()]).toEqual(['Bearer realm="myco-telemetry"', { code: 16, message: 'telemetry key required' }]);
      },
    });
    expect([...seen].sort()).toEqual([200, 401]);
    undo();
  }
  f.env.db = f.e.db;
  // A rotation still arriving when its key ends finds no live key to rotate.
  const late = new ReadableStream<Uint8Array>({ pull: (c) => { f.advance(NOW + TELEMETRY_RETENTION_MS * 4); c.enqueue(new TextEncoder().encode('{}')); c.close(); } }, { highWaterMark: 0 });
  expect((await f.owner(`/api/telemetry/keys/${f.id}/rotate`, late)).status).toBe(404);
  // The store's clock ends a key as well: it expired there an hour ago, and this server's clock is two hours behind.
  f.advance(Date.now() - 7_200_000);
  sqlite.run('UPDATE telemetry_keys SET created_at=1,expires_at=?', [Date.now() - 3_600_000]);
  expect((await f.send(telemetryBatch([telemetrySpan(1, { at: Date.now() - 7_200_000 })]))).status).toBe(401);
  expect(stored()).toEqual(nothing);
  sqlite.close();
});

it('leaves a trace due rather than publishing when its Project or creator changes between matching and commit', async () => {
  const f = await fixture();
  try {
    await f.start('race-worker', 'proj_1');
    await f.start('race-member', 'proj_1');
    await f.send(telemetryBatch([telemetrySpan(1, { trace: 50, conversation: 'race-worker', operation: 'invoke_agent' })]));
    const archived = changingAtStatement(f.e.db, 'telemetryMatching.unchanged', async () => {
      expect((await f.owner('/api/projects/proj_1/archive', {})).status).toBe(200);
    });
    expect(await reconcileTelemetry(archived.store, NOW)).toBe(0);
    expect(archived.landed()).toBe(true);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'race-worker')).rows).toEqual([]);
    expect((await runTelemetryWork(f.e.db, NOW)).more).toBe(false);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'race-worker')).rows).toEqual([]);

    expect((await f.owner('/api/projects/proj_1/unarchive', {})).status).toBe(200);
    while ((await runTelemetryWork(f.e.db, NOW)).more) {}
    const own = { actorId: 'mem_machine_1', memberId: 'mem_machine_1', projectId: 'proj_1', now: NOW };
    for (const [trace, reported, change] of [[51, 0, { ...own, via: 'remove', revision: 2, startRevision: 1 }], [52, 2, { ...own, via: 'add', revision: 3 }],
      [53, 0, { ...own, via: 'remove', revision: 4, startRevision: 4 }]] as const) {
      await f.send(telemetryBatch([telemetrySpan(1, { trace, conversation: 'race-member', operation: 'invoke_agent' })]));
      const changedMembership = changingAtStatement(f.e.db, 'telemetryMatching.unchanged', async () => { await changeMembership(f.e.db, change); });
      expect(await reconcileTelemetry(changedMembership.store, NOW)).toBe(0);
      expect(changedMembership.landed()).toBe(true);
      expect((await invocationsForSession(f.e.db, 'proj_1', 'race-member')).rows).toEqual([]);
      while ((await runTelemetryWork(f.e.db, NOW)).more) {}
      expect((await invocationsForSession(f.e.db, 'proj_1', 'race-member')).rows).toHaveLength(reported);
    }
    await changeMembership(f.e.db, { ...own, via: 'add', revision: 5 });
    // What an administrator's key delivered before anybody was a member is taken back once everybody is placed.
    while ((await runTelemetryWork(f.e.db, NOW)).more) {}
    const delivered = () => f.e.sqlite.query("SELECT count(*) FROM telemetry_resolutions WHERE session_id='race-member'").values();
    await changeMembership(f.e.db, { ...own, via: 'remove', revision: 6, startRevision: 6 });
    f.e.sqlite.exec("DELETE FROM telemetry_requeue; UPDATE project_membership_upgrade SET phase='pending'");
    expect(delivered()).not.toEqual([[0]]);
    await placeUnderOwnClaim(f.e.db, NOW);
    while ((await runTelemetryWork(f.e.db, NOW)).more) {}
    expect(delivered()).toEqual([[0]]);
    await changeMembership(f.e.db, { ...own, via: 'add', revision: 7 });

    // Overlapping wakes: a slow wake ending an old requeue cannot drop a newer request from unarchive.
    await f.start('overlap', 'proj_1');
    await f.send(
      telemetryBatch(
        Array.from({ length: 10 }, (_, i) =>
          telemetrySpan(1, { trace: 60 + i, conversation: 'overlap', operation: 'invoke_agent' }),
        ),
      ),
    );
    while ((await runTelemetryWork(f.e.db, NOW)).more) {}
    expect((await invocationsForSession(f.e.db, 'proj_1', 'overlap')).rows).toHaveLength(10);
    expect((await f.owner('/api/projects/proj_1/archive', {})).status).toBe(200);
    const overlap = changingAtStatement(f.e.db, 'telemetryRequeue.end', async () => {
      while ((await runTelemetryWork(f.e.db, NOW)).more) {}
      expect((await f.owner('/api/projects/proj_1/unarchive', {})).status).toBe(200);
    });
    await drainTelemetryRequeue(overlap.store);
    expect(overlap.landed()).toBe(true);
    while ((await runTelemetryWork(f.e.db, NOW)).more) {}
    expect((await invocationsForSession(f.e.db, 'proj_1', 'overlap')).rows).toHaveLength(10);

    // A requeue costs what the key reported: sessions of the Project the key never named add no page to it.
    expect((await f.owner('/api/projects/proj_1/archive', {})).status).toBe(200);
    while ((await runTelemetryWork(f.e.db, NOW)).more) {}
    f.e.sqlite.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<500) INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at)
      SELECT project_id,'other'||i,machine_id,created_by_token_id,1,1 FROM n, (SELECT * FROM sessions WHERE session_id='overlap')`);
    expect((await f.owner('/api/projects/proj_1/unarchive', {})).status).toBe(200);
    const named = f.e.sqlite.query('SELECT COUNT(*) AS n FROM telemetry_dependency_ids').get() as { n: number };
    for (let page = 0; page < Math.ceil(named.n / TELEMETRY_REQUEUE_PAGE); page++) await drainTelemetryRequeue(f.e.db);
    expect(f.e.sqlite.query('SELECT * FROM telemetry_requeue').all()).toEqual([]);
  } finally {
    f.e.sqlite.close();
  }
});
