import { KEY_DAY_MS } from '@goondocks/myco-shared/key-lifetime';
import type { IssuedTelemetryKey, TelemetryKeyList } from '@goondocks/myco-shared/telemetry-key-contract';
import { TOKEN_KINDS_STEP } from '@myco-server-worker/db/schema-steps-token-kinds.js';
import { schemaSqlite } from './helpers/schema-template.js';
import { applySchemaSteps } from './helpers/migrate.js';
import { seedCredential, sqliteD1, unlabelled } from './helpers/d1.js';
import { LAST_TELEMETRY } from '@myco-server-worker/db/schema-vNEXT-telemetry.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { PROJECT_MEMBERSHIP_STEP } from '@myco-server-worker/db/schema-steps-project-membership.js';
import { TELEMETRY_EXACT_STEPS } from '@myco-server-worker/db/schema-steps-telemetry-exact.js';
import { recordProjectRemote } from '@myco-server-worker/core/remotes.js';
import { telemetryFixture as fixture } from './helpers/telemetry-fixture.js';
import { describe, expect, it } from 'bun:test';
import { runTelemetryWork } from '@myco-server-worker/core/telemetry-work.js';
import { tombstoneSession } from '@myco-server-worker/core/tombstones.js';
import { reconcileTelemetry } from '@myco-server-worker/core/telemetry-matching.js';
import { invocationsForSession } from '@myco-server-worker/core/telemetry-invocations.js';
import { pruneTelemetry } from '@myco-server-worker/db/telemetry/retention.js';
import {
  TELEMETRY_SPAN_LIMIT,
  TELEMETRY_HOUR_MS,
  TELEMETRY_BODY_BYTES,
  TELEMETRY_INVOCATIONS_PER_PAGE,
  TELEMETRY_MATCH_WAIT_MS,
  TELEMETRY_RETENTION_MS,
  TELEMETRY_SPANS_PER_REQUEST,
  TELEMETRY_SPANS_PER_TRACE,
  TELEMETRY_TEXT_BYTES,
} from '@myco-server-worker/core/telemetry-policy.js';
import { sessionFamily, type SessionFamily } from '@myco-server-worker/read/family.js';
/** Where a session came from, as its family answers it. */
const startedBy = async (db: Parameters<typeof unlabelled>[0], projectId: string, sessionId: string) =>
  ((await sessionFamily(unlabelled(db), { projectId }, sessionId, { quietBefore: null })) as SessionFamily).startedBy;
import { uuid, publishFixture, memberPost } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { ownerCookie, seedMemberRoleAccount, MEMBER_SUB } from './helpers/owner.js';
import {
  telemetryAttribute,
  telemetryBatch,
  telemetryId,
  telemetrySpan,
  telemetryTrace,
} from './helpers/telemetry.js';

const NOW = 1_800_000_000_000;

describe('OpenTelemetry receiver', () => {
  it('ends intake on rotation and expiry and retains both senders’ reports until normal retention', async () => {
    const f = await fixture();
    try {
      const path = '/api/telemetry/keys';
      expect((await f.owner(path, { label: 'sender', expires_in_days: 0 })).status).toBe(400);
      const issued = await (await f.owner(path, { label: 'sender', expires_in_days: 1 })).json() as IssuedTelemetryKey;
      await f.start('worker');
      const batch = telemetryBatch([telemetrySpan(1, { conversation: 'worker', operation: 'invoke_agent' })]);
      const send = (key: string) => f.send(batch, '/v1/traces', { authorization: `Bearer ${key}` });
      const reports = async () => (await invocationsForSession(f.e.db, 'proj_1', 'worker')).rows.map(row => row.keyId).sort();
      expect((await send(issued.key)).status).toBe(200);
      await runTelemetryWork(f.e.db, NOW);
      expect(await reports()).toEqual([issued.id]);
      const rotatedAt = NOW + 1000;
      f.advance(rotatedAt);
      const rotate = (id: string) => f.owner(`${path}/${id}/rotate`, {});
      const rotated = await (await rotate(issued.id)).json() as IssuedTelemetryKey;
      expect(rotated).toMatchObject({ expiresAt: rotatedAt + KEY_DAY_MS, ttlDays: 1 });
      expect((await rotate(issued.id)).status).toBe(404);
      expect((await send(issued.key)).status).toBe(401);
      expect((await send(rotated.key)).status).toBe(200);
      const keys = async () => ((await (await f.owner(path)).json()) as TelemetryKeyList).keys;
      expect((await runTelemetryWork(f.e.db, rotatedAt)).more).toBe(false);
      expect(await reports()).toEqual([issued.id, rotated.id].sort());
      expect((await keys()).find(k => k.id === issued.id)).toMatchObject({
        rotatedTo: rotated.id, revokedAt: null, expiresAt: rotatedAt, usedSpans: 1, accepted: 1,
      });
      f.advance(rotated.expiresAt);
      expect((await send(rotated.key)).status).toBe(401);
      expect((await rotate(rotated.id)).status).toBe(404);
      const list = await keys();
      expect(list.find(k => k.id === rotated.id)?.expiresAt).toBe(rotated.expiresAt);
      expect(list.find(k => k.id === f.id)?.spanQuota).toBe(TELEMETRY_SPAN_LIMIT);
      expect(JSON.stringify(list)).not.toContain(rotated.key);
      const afterCounts = rotated.expiresAt + TELEMETRY_HOUR_MS;
      f.advance(afterCounts);
      expect((await runTelemetryWork(f.e.db, afterCounts)).more).toBe(false);
      expect((await keys()).find(k => k.id === rotated.id)).toMatchObject({ accepted: 0, usedSpans: 1 });
      expect(await reports()).toEqual([issued.id, rotated.id].sort());
      const afterReports = rotatedAt + TELEMETRY_RETENTION_MS + 1;
      f.advance(afterReports);
      await runTelemetryWork(f.e.db, afterReports);
      expect(await reports()).toEqual([]);
      expect((await keys()).map(k => k.id)).toEqual([f.id]);
      const replacement = await (await rotate(f.id)).json() as IssuedTelemetryKey;
      await runTelemetryWork(f.e.db, afterReports);
      expect((await keys()).map(k => k.id)).toEqual([replacement.id]);
    } finally { f.e.sqlite.close(); }
  });

  it('issues a named hashed ingest-only key, shows it once, and meters successful connections', async () => {
    const f = await fixture();
    expect(JSON.stringify(f.e.sqlite.query('SELECT * FROM telemetry_keys').all())).not.toContain(f.key);
    const before = await (await f.owner('/api/telemetry/keys')).json();
    expect(JSON.stringify(before)).not.toContain(f.key);
    expect((await f.send(telemetryTrace('lead', 'worker'))).status).toBe(200);
    expect((await f.send({ resourceLogs: [{ scopeLogs: [{ logRecords: [{}] }] }] }, '/v1/logs')).status).toBe(
      200,
    );
    expect(
      (
        await f.send(
          {
            resourceMetrics: [
              { scopeMetrics: [{ metrics: [{ gauge: { dataPoints: [{ asDouble: 0.5 }] } }] }] },
            ],
          },
          '/v1/metrics',
        )
      ).status,
    ).toBe(200);
    const listed = (await (await f.owner('/api/telemetry/keys')).json()) as {
      keys: Record<string, unknown>[];
    };
    expect(listed.keys).toEqual([
      expect.objectContaining({
        label: 'test sender', ttlDays: 90, expiresAt: NOW + 90 * KEY_DAY_MS, rotatedTo: null,
        lastUsedAt: NOW,
        accepted: 3,
        rejected: 0,
        logs: 0,
        metrics: 0,
      }),
    ]);
    const read = await f.server.handleRequest(
      new Request('https://s/api/projects', { headers: { authorization: `Bearer ${f.key}` } }),
      f.env,
    );
    expect(read.status).toBe(401);
    seedMemberRoleAccount(f.e.sqlite);
    const member = await f.server.handleRequest(
      new Request('https://s/api/telemetry/keys', {
        headers: { cookie: await ownerCookie(f.e.db, NOW, MEMBER_SUB) },
      }),
      f.env,
    );
    expect(member.status).toBe(403);
    const rotate = new Request(`https://s/api/telemetry/keys/${f.id}/rotate`, {
      method: 'POST', headers: { cookie: await ownerCookie(f.e.db, NOW, MEMBER_SUB), origin: 'https://s', 'content-type': 'application/json' }, body: '{}',
    });
    expect((await f.server.handleRequest(rotate, f.env)).status).toBe(403);
    f.e.sqlite.close();
  });

  it('answers malformed, unauthorized, oversized, rate-limited and partial requests as OTLP without redirects', async () => {
    const f = await fixture();
    expect((await f.send({}, '/v1/traces', { authorization: '' })).status).toBe(401);
    expect((await f.send('broken')).status).toBe(400);
    expect((await f.send({ resourceSpans: 1 })).status).toBe(400);
    expect(
      (await f.send({ resourceLogs: [{ scopeLogs: [{ logRecords: [null] }] }] }, '/v1/logs')).status,
    ).toBe(400);
    expect(
      (await f.send({}, '/v1/traces', { 'content-length': String(TELEMETRY_BODY_BYTES + 1) })).status,
    ).toBe(413);
    const oversized = telemetrySpan(2, {
      attributes: [telemetryAttribute('unknown.note', 'x'.repeat(TELEMETRY_TEXT_BYTES + 1))],
    });
    const partial = await f.send(telemetryBatch([telemetrySpan(1), oversized]));
    expect(partial.status).toBe(200);
    expect(await partial.json()).toMatchObject({ partialSuccess: { rejectedSpans: '1' } });
    const excess = await f.send(
      telemetryBatch(
        Array.from({ length: TELEMETRY_SPANS_PER_REQUEST + 1 }, (_, index) =>
          telemetrySpan(index + 10, { trace: index + 10 }),
        ),
      ),
    );
    expect(await excess.json()).toMatchObject({ partialSuccess: { rejectedSpans: '1' } });
    for (let offset = 0; offset < TELEMETRY_SPANS_PER_TRACE; offset += TELEMETRY_SPANS_PER_REQUEST) {
      await f.send(
        telemetryBatch(
          Array.from({ length: TELEMETRY_SPANS_PER_REQUEST }, (_, index) =>
            telemetrySpan(offset + index + 1, { trace: 10_000 }),
          ),
        ),
      );
    }
    expect(
      await (
        await f.send(telemetryBatch([telemetrySpan(TELEMETRY_SPANS_PER_TRACE + 1, { trace: 10_000 })]))
      ).json(),
    ).toMatchObject({ partialSuccess: { rejectedSpans: '1' } });
    f.env.tokenLimit = { limit: async () => ({ success: false }) };
    const limited = await f.send({});
    expect([limited.status, limited.headers.get('retry-after'), limited.headers.get('location')]).toEqual([
      429,
      '60',
      null,
    ]);
    f.e.sqlite.close();
  });

  it('keeps compact immutable spans, lists a cross-Project report as detail with its invocation window, and removes a revoked key’s assertions', async () => {
    const f = await fixture();
    await f.start('lead');
    await f.start('worker /β', 'proj_2');
    await f.capture(
      'worker /β',
      'prompt',
      { promptId: uuid(123), text: 'A worker turn', origin: 'user' },
      'proj_2',
    );
    await publishFixture(f.e, NOW);
    const body = telemetryTrace('lead', 'worker /β');
    body.resourceSpans[0]!.scopeSpans[0]!.spans[2]!.attributes.push(
      telemetryAttribute('unknown.content', 'must be discarded'),
    );
    expect(await (await f.send(body)).json()).toEqual({});
    expect(await (await f.send(body)).json()).toEqual({});
    expect(JSON.stringify(f.e.sqlite.query('SELECT * FROM telemetry_spans').all())).not.toContain(
      'must be discarded',
    );
    await reconcileTelemetry(f.e.db, NOW);
    // A report decides no relation, and a launcher in another Project is never named.
    const family = await sessionFamily(unlabelled(f.e.db), { projectId: 'proj_2' }, 'worker /β', { quietBefore: null });
    expect(family).toMatchObject({ startedBy: null, chain: [] });
    expect(JSON.stringify(family)).not.toContain('lead');
    const facts = await invocationsForSession(f.e.db, 'proj_2', 'worker /β');
    expect(facts.rows).toEqual([
      expect.objectContaining({ agentName: 'worker', startAt: NOW, endAt: NOW + 1000, matchedBy: 'exact' }),
    ]);
    const path = '/api/projects/proj_2/sessions/worker%20%2F%CE%B2/invocations';
    expect(await (await f.owner(path)).json()).toEqual(facts);
    expect((await f.owner(`${path}?cursor=invalid`)).status).toBe(400);
    expect((await f.owner('/api/projects/proj_1/sessions/worker%20%2F%CE%B2/invocations')).status).toBe(404);
    expect(
      (
        await f.server.handleRequest(
          new Request(`https://s${path}`, { headers: { authorization: `Bearer ${f.key}` } }),
          f.env,
        )
      ).status,
    ).toBe(401);

    expect((await invocationsForSession(f.e.db, 'proj_1', 'worker /β')).rows).toEqual([]);
    expect(await (await f.owner(`/api/telemetry/keys/${f.id}/revoke`, {})).json()).toEqual({ revoked: true });
    expect((await f.send(body)).status).toBe(401);
    expect((await invocationsForSession(f.e.db, 'proj_2', 'worker /β')).rows).toEqual([]);
    expect(await startedBy(f.e.db, 'proj_2', 'worker /β')).toBeNull();
    while ((await runTelemetryWork(f.e.db, NOW)).more) {}
    expect(((await (await f.owner('/api/telemetry/keys')).json()) as TelemetryKeyList).keys).toEqual([]);
    f.e.sqlite.close();
  });

  it('pages every stored invocation once through the Project-scoped session read', async () => {
    const f = await fixture();
    await f.start('worker');
    f.advance(NOW + 199_500);
    await f.capture('worker', 'prompt', { promptId: uuid(124), text: 'A later turn', origin: 'user' });
    await publishFixture(f.e, NOW + 199_500);
    const spans = Array.from({ length: TELEMETRY_INVOCATIONS_PER_PAGE + 1 }, (_, index) =>
      telemetrySpan(index + 1, { conversation: 'worker', operation: 'invoke_agent', at: NOW + index * 1000 }),
    );
    expect(await (await f.send(telemetryBatch(spans))).json()).toEqual({});
    await reconcileTelemetry(f.e.db, NOW);
    const path = '/api/projects/proj_1/sessions/worker/invocations';
    const first = (await (await f.owner(path)).json()) as { rows: { spanId: string }[]; nextCursor: string };
    const last = (await (await f.owner(`${path}?cursor=${encodeURIComponent(first.nextCursor)}`)).json()) as {
      rows: { spanId: string }[];
      nextCursor: null;
    };
    expect([...first.rows, ...last.rows].map((row) => row.spanId)).toEqual(spans.map((span) => span.spanId));
    expect(last.nextCursor).toBeNull();
    f.e.sqlite.close();
  });

  it('matches a session arriving after its span, but captured baggage outranks telemetry and retention expires spans', async () => {
    const f = await fixture();
    await f.start('lead');
    await f.send(telemetryTrace('lead', 'later'));
    await reconcileTelemetry(f.e.db, NOW);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'later')).rows).toEqual([]);
    await f.start('later', 'proj_1', { launchParentSessionId: 'captured-parent' });
    await reconcileTelemetry(f.e.db, NOW + 60_000);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'later')).rows).toHaveLength(1);
    // The captured lead decides, and one never captured is the marker, naming nothing.
    expect(await startedBy(f.e.db, 'proj_1', 'later')).toEqual({ outside: true });
    await pruneTelemetry(f.e.db, NOW + TELEMETRY_RETENTION_MS + 1, 500);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'later')).rows).toEqual([]);
    f.e.sqlite.close();
  });

  it('never resolves an unnamed invocation to a nearby session on its repository and ref', async () => {
    const f = await fixture();
    await f.start('lead');
    await recordProjectRemote(f.e.db, 'proj_1', 'example.test/team/repo', NOW, null);
    await f.send(telemetryBatch([
      telemetrySpan(1, { conversation: 'lead' }),
      telemetrySpan(3, { parent: 1, operation: 'invoke_agent', attributes: [
        telemetryAttribute('vcs.repository.url.full', 'https://example.test/team/repo'),
        telemetryAttribute('vcs.ref.head.name', 'feature'),
      ] }),
    ]));
    await reconcileTelemetry(f.e.db, NOW);
    f.advance(NOW + 1_000);
    await f.capture('nearby', 'session.start', { agent: 'codex', startedAt: NOW + 1_000, branch: 'feature' });
    const promptId = uuid(220);
    await f.capture('nearby', 'prompt', { promptId, text: 'A person starts a session', origin: 'user' });
    await publishFixture(f.e, NOW + 1_000);
    await reconcileTelemetry(f.e.db, NOW + 1_000);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'nearby')).rows).toEqual([]);
    const base = '/api/projects/proj_1/sessions/nearby';
    const family = await (await f.owner(base + '/family')).json() as SessionFamily;
    const session = await (await f.owner(base)).json() as { personTurns: number };
    const turns = await (await f.owner(base + '/turns')).json() as { rows: { origin: string }[] };
    const detail = await (await f.owner(base + '/turns/' + promptId)).json() as { prompt: { origin: string } };
    expect([family.startedBy, family.chain]).toEqual([null, []]);
    expect(session.personTurns).toBe(1);
    expect(turns.rows).toMatchObject([{ origin: 'user' }]);
    expect(detail.prompt.origin).toBe('user');
    f.e.sqlite.close();
  });
  it('keeps the person as the opening speaker on the session page and in myco_sessions whatever launchers report', async () => {
    const f = await fixture();
    try {
      for (const id of ['lead', 'other-lead', 'worker']) await f.start(id);
      await f.capture('worker', 'prompt', { promptId: uuid(221), text: 'Read the task', origin: 'user' });
      await publishFixture(f.e, NOW);
      const issued = await issueMemberToken(f.e.db, { memberId: 'mem_machine_1', machineId: 'machine' }, NOW);
      const base = '/api/projects/proj_1/sessions/worker';
      const read = async () => {
        expect(await (await f.owner(base)).json()).toMatchObject({ personTurns: 1, session: { startedBy: null } });
        expect(await (await f.owner(base + '/turns?origins=user,agent_dispatch')).json()).toMatchObject({ rows: [{ origin: 'user' }] });
        const response = await f.server.handleRequest(memberPost(issued.token, { jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'myco_sessions', arguments: { project: 'proj_1', op: 'get', id: 'worker' } } }, '/mcp'), f.env);
        expect(await response.json()).toMatchObject({ result: { structuredContent: { result: {
          started_by: null, personTurns: 1, turns: { rows: [{ origin: 'user' }] },
        } } } });
      };
      await read();
      expect((await f.send(telemetryTrace('lead', 'worker'))).status).toBe(200);
      await reconcileTelemetry(f.e.db, NOW);
      await read();
      const { key } = await (await f.owner('/api/telemetry/keys', { label: 'second sender' })).json() as { key: string };
      expect((await f.send(telemetryTrace('other-lead', 'worker'), '/v1/traces', { authorization: `Bearer ${key}` })).status).toBe(200);
      await reconcileTelemetry(f.e.db, NOW);
      await read();
      expect((await (await f.owner(base + '/invocations')).json() as { rows: unknown[] }).rows).toHaveLength(2);
    } finally { f.e.sqlite.close(); }
  });
  it('upgrades stored inferred facts away while retaining exact reports', async () => {
    const sqlite = schemaSqlite({ through: LAST_TELEMETRY });
    // Current key issuance requires member authority evidence alongside the pre-upgrade telemetry tables.
    await applySchemaSteps(sqliteD1(sqlite), [PROJECT_MEMBERSHIP_STEP, TOKEN_KINDS_STEP]);
    sqlite.run("UPDATE schema_meta SET value=? WHERE key='version'", [String(SERVER_SCHEMA_VERSION)]);
    seedCredential(sqlite, { id: 'mt_upgrade_owner', expiresAt: NOW + TELEMETRY_RETENTION_MS });
    sqlite.query("UPDATE members SET github_id=? WHERE id=?").run('583231', 'mem_machine_1');
    sqlite.query("INSERT INTO projects(project_id,name,created_at) VALUES(?,?,?)").run('proj_1', 'Upgrade', NOW);
    const f = await fixture(sqlite);
    await f.start('lead');
    await f.start('exact-child');
    await f.start('inferred-child');
    await f.send(telemetryBatch([
      telemetrySpan(1, { conversation: 'lead' }),
      telemetrySpan(3, { parent: 1, conversation: 'exact-child', operation: 'invoke_agent' }),
      telemetrySpan(4, { parent: 1, conversation: 'inferred-child', operation: 'invoke_agent' }),
      telemetrySpan(5, { parent: 1, conversation: 'later', operation: 'invoke_agent' }),
    ]));
    await reconcileTelemetry(f.e.db, NOW);
    f.e.sqlite.query("UPDATE telemetry_resolutions SET matched_by='inferred' WHERE session_id=?").run('inferred-child');
    await f.start('later');
    const retained = () => [f.e.sqlite.query("SELECT * FROM telemetry_resolutions WHERE matched_by='exact' ORDER BY span_id").all(),
      f.e.sqlite.query("SELECT * FROM telemetry_lineage_reports WHERE matched_by='exact' ORDER BY session_id").all(),
      f.e.sqlite.query("SELECT * FROM telemetry_session_changes WHERE scope='session' ORDER BY session_id").all()];
    const exact = retained();
    expect(exact.every(rows => rows.length > 0)).toBe(true);
    f.e.sqlite.query("INSERT INTO telemetry_session_changes(project_id,session_id,scope,revision) VALUES(?,'','project',1)").run('proj_1');
    f.e.sqlite.run("UPDATE schema_meta SET value=? WHERE key='version'", [String(LAST_TELEMETRY)]);
    await applySchemaSteps(sqliteD1(f.e.sqlite), TELEMETRY_EXACT_STEPS);
    expect(retained()).toEqual(exact);
    const projectChanges = f.e.sqlite.query("SELECT * FROM telemetry_session_changes WHERE scope='project'").all();
    expect(projectChanges).toEqual([]);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'exact-child')).rows).toMatchObject([{ matchedBy: 'exact' }]);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'inferred-child')).rows).toEqual([]);
    f.e.sqlite.close();
  });

  it('drops a named session that never arrives after the bounded match wait', async () => {
    const f = await fixture();
    await f.start('lead');
    await f.send(telemetryTrace('lead', 'never-arrives'));
    await reconcileTelemetry(f.e.db, NOW + TELEMETRY_MATCH_WAIT_MS + 1);
    expect(
      f.e.sqlite
        .query('SELECT conversation_id FROM telemetry_spans WHERE conversation_id=?')
        .all('never-arrives'),
    ).toEqual([]);
    f.e.sqlite.close();
  });

  it('revisits exact identities after a duplicate is tombstoned', async () => {
    const f = await fixture();
    const settle = async () => {
      while ((await runTelemetryWork(f.e.db, NOW)).more) {}
    };
    await f.start('lead');
    await f.start('duplicate');
    await f.start('duplicate', 'proj_2');
    const exact = telemetryTrace('lead', 'duplicate');
    for (const span of exact.resourceSpans[0]!.scopeSpans[0]!.spans) span.traceId = telemetryId(99, 32);
    await f.send(exact);
    await settle();
    expect((await invocationsForSession(f.e.db, 'proj_1', 'duplicate')).rows).toEqual([]);
    await tombstoneSession(f.env, { projectId: 'proj_2' }, 'duplicate', 'mem_fixture', NOW, 'test deletion');
    await settle();
    expect((await invocationsForSession(f.e.db, 'proj_1', 'duplicate')).rows).toHaveLength(1);
    f.e.sqlite.close();
  });
});
