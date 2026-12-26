import { READMISSION_STEP } from '@myco-server-worker/db/schema-steps-readmission.js';
import { enterProjects } from './helpers/projects.js';
import { KEY_DAY_MS } from '@goondocks/myco-shared/key-lifetime';
import type { IssuedTelemetryKey } from '@goondocks/myco-shared/telemetry-key-contract';
import { TOKEN_KINDS_STEP } from '@myco-server-worker/db/schema-steps-token-kinds.js';
import { schemaSqlite } from './helpers/schema-template.js';
import { applySchemaSteps } from './helpers/migrate.js';
import { seedCredential, sqliteD1, unmasked } from './helpers/d1.js';
import { LAST_TELEMETRY } from '@myco-server-worker/db/schema-vNEXT-telemetry.js';
import { LAST_ADMITTED_RETIREMENTS } from '@myco-server-worker/db/schema-vNEXT-admitted-retirements.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { PROJECT_MEMBERSHIP_STEP } from '@myco-server-worker/db/schema-steps-project-membership.js';
import { TELEMETRY_EXACT_STEPS } from '@myco-server-worker/db/schema-steps-telemetry-exact.js';
import { TELEMETRY_INTAKE_STEP } from '@myco-server-worker/db/schema-steps-telemetry-intake.js';
import { TELEMETRY_SCOPE_STEPS } from '@myco-server-worker/db/schema-steps-telemetry-scope.js';
import { telemetryFixture as fixture } from './helpers/telemetry-fixture.js';
import { describe, expect, it } from 'bun:test';
import { telemetryWorkDue } from '@myco-server-worker/db/telemetry/work.js';
import { storeTelemetrySpans } from '@myco-server-worker/db/telemetry/ingest.js';
import { parseTraces } from '@myco-server-worker/core/otlp.js';
import { runTelemetryWork } from '@myco-server-worker/core/telemetry-work.js';
import { tombstoneSession } from '@myco-server-worker/core/tombstones.js';
import { reconcileTelemetry } from '@myco-server-worker/core/telemetry-matching.js';
import { invocationsForSession } from '@myco-server-worker/core/telemetry-invocations.js';
import { pruneTelemetry } from '@myco-server-worker/db/telemetry/retention.js';
import {
  TELEMETRY_SPAN_LIMIT,
  TELEMETRY_DAY_MS,
  TELEMETRY_HOUR_MS,
  TELEMETRY_BODY_BYTES,
  TELEMETRY_INVOCATIONS_PER_PAGE,
  TELEMETRY_MATCH_WAIT_MS,
  TELEMETRY_REQUEUE_PAGE,
  TELEMETRY_RETENTION_MS,
  TELEMETRY_SPANS_PER_REQUEST,
  TELEMETRY_SPANS_PER_TRACE,
  TELEMETRY_TEXT_BYTES,
} from '@myco-server-worker/core/telemetry-policy.js';
import { sessionFamily, type SessionFamily } from '@myco-server-worker/read/family.js';
/** Where a session came from, as its family answers it. */
const startedBy = async (db: Parameters<typeof unmasked>[0], projectId: string, sessionId: string) =>
  ((await sessionFamily(unmasked(db), { projectId }, sessionId, { quietBefore: null })) as SessionFamily).startedBy;
import { memberPost, uuid, publishFixture } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { ownerCookie, seedMemberRoleAccount, MEMBER_PRINCIPAL, MEMBER_SUB } from './helpers/owner.js';
import { TELEMETRY_NOW as NOW, telemetryAttribute, telemetryBatch, telemetryId, telemetrySpan, telemetryTrace } from './helpers/telemetry.js';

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
      expect((await runTelemetryWork(f.e.db, rotatedAt)).more).toBe(false);
      expect(await reports()).toEqual([issued.id, rotated.id].sort());
      expect((await f.keys()).find(k => k.id === issued.id)).toMatchObject({
        rotatedTo: rotated.id, revokedAt: null, expiresAt: rotatedAt, usedSpans: 1, accepted: 1,
      });
      f.advance(rotated.expiresAt);
      expect((await send(rotated.key)).status).toBe(401);
      expect((await rotate(rotated.id)).status).toBe(404);
      const list = await f.keys();
      expect(list.find(k => k.id === rotated.id)?.expiresAt).toBe(rotated.expiresAt);
      expect(list.find(k => k.id === f.id)?.spanQuota).toBe(TELEMETRY_SPAN_LIMIT);
      expect(JSON.stringify(list)).not.toContain(rotated.key);
      const afterCounts = rotated.expiresAt + TELEMETRY_HOUR_MS;
      f.advance(afterCounts);
      expect((await runTelemetryWork(f.e.db, afterCounts)).more).toBe(false);
      expect((await f.keys()).find(k => k.id === rotated.id)).toMatchObject({ accepted: 0, usedSpans: 1 });
      expect(await reports()).toEqual([issued.id, rotated.id].sort());
      const afterReports = rotatedAt + TELEMETRY_RETENTION_MS + 1;
      f.advance(afterReports);
      await runTelemetryWork(f.e.db, afterReports);
      expect(await reports()).toEqual([]);
      expect((await f.keys()).map(k => k.id)).toEqual([f.id]);
      const replacement = await (await rotate(f.id)).json() as IssuedTelemetryKey;
      await runTelemetryWork(f.e.db, afterReports);
      expect((await f.keys()).map(k => k.id)).toEqual([replacement.id]);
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
    expect(await f.keys()).toEqual([
      expect.objectContaining({
        label: 'test sender', ttlDays: 365, expiresAt: NOW + 365 * KEY_DAY_MS, rotatedTo: null,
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
    const family = await sessionFamily(unmasked(f.e.db), { projectId: 'proj_2' }, 'worker /β', { quietBefore: null });
    expect(family).toMatchObject({ startedBy: null, chain: [] });
    expect(JSON.stringify(family)).not.toContain('lead');
    const facts = await invocationsForSession(f.e.db, 'proj_2', 'worker /β');
    expect(facts.rows).toEqual([
      expect.objectContaining({ agentName: 'worker', startAt: NOW, endAt: NOW + 1000, matchedBy: 'exact' }),
    ]);
    const path = '/api/projects/proj_2/sessions/worker%20%2F%CE%B2/invocations';
    const response = await (await f.owner(path)).json() as typeof facts;
    expect(response).toEqual(facts);
    expect(Object.keys(response.rows[0]!).sort()).toEqual([
      'agentName', 'endAt', 'keyId', 'keyLabel', 'matchedBy', 'serviceName', 'spanId', 'startAt', 'traceId',
    ]);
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
    expect(await f.keys()).toEqual([]);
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
    f.e.sqlite.run("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('example.test/team/repo','proj_1',1)");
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
      const { key } = await f.issue('second sender');
      expect((await f.send(telemetryTrace('other-lead', 'worker'), '/v1/traces', { authorization: `Bearer ${key}` })).status).toBe(200);
      await reconcileTelemetry(f.e.db, NOW);
      await read();
      expect((await (await f.owner(base + '/invocations')).json() as { rows: unknown[] }).rows).toHaveLength(2);
    } finally { f.e.sqlite.close(); }
  });
  it('upgrades stored inferred facts away while retaining exact reports', async () => {
    const sqlite = schemaSqlite({ through: LAST_TELEMETRY });
    await applySchemaSteps(sqliteD1(sqlite), [PROJECT_MEMBERSHIP_STEP, TOKEN_KINDS_STEP, ...TELEMETRY_SCOPE_STEPS, TELEMETRY_INTAKE_STEP, READMISSION_STEP]);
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

  it('keeps live-session spans hidden until retention while dropping unknown spans past wait expiry, and restores eight-day-old reports on unarchive', async () => {
    const f = await fixture();
    const settle = async (at = NOW) => {
      while ((await runTelemetryWork(f.e.db, at)).more) {}
    };
    const day8 = NOW + TELEMETRY_MATCH_WAIT_MS + TELEMETRY_DAY_MS;
    await f.start('lead');
    await f.start('ambig-hold', 'proj_1');
    await f.start('ambig-hold', 'proj_2');
    await f.start('kept', 'proj_1');
    await f.start('kept', 'proj_2');
    await f.start('archived-hold', 'proj_2');
    await f.start('day8-return', 'proj_1');
    await f.send(telemetryBatch([
      telemetrySpan(5, { trace: 13, conversation: 'ambig-hold', operation: 'invoke_agent' }),
      telemetrySpan(6, { trace: 14, conversation: 'day8-return', operation: 'invoke_agent' }),
    ]));
    await settle();
    expect((await invocationsForSession(f.e.db, 'proj_1', 'day8-return')).rows).toHaveLength(1);
    expect((await f.owner('/api/projects/proj_2/archive', {})).status).toBe(200);
    await f.send(telemetryBatch([
      telemetrySpan(1, { trace: 10, conversation: 'lead' }),
      telemetrySpan(2, { trace: 10, parent: 1, conversation: 'never-arrives', operation: 'invoke_agent' }),
      telemetrySpan(3, { trace: 11, conversation: 'kept', operation: 'invoke_agent' }),
      telemetrySpan(4, { trace: 12, conversation: 'archived-hold', operation: 'invoke_agent' }),
    ]));
    await reconcileTelemetry(f.e.db, day8);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'kept')).rows).toHaveLength(1);
    expect((await invocationsForSession(f.e.db, 'proj_2', 'archived-hold')).rows).toEqual([]);
    expect((await invocationsForSession(f.e.db, 'proj_2', 'ambig-hold')).rows).toEqual([]);
    expect(
      f.e.sqlite
        .query('SELECT conversation_id FROM telemetry_spans WHERE conversation_id IN (?,?,?,?) ORDER BY conversation_id')
        .all('ambig-hold', 'archived-hold', 'kept', 'never-arrives'),
    ).toEqual([{ conversation_id: 'ambig-hold' }, { conversation_id: 'archived-hold' }, { conversation_id: 'kept' }]);
    // Archive an eight-day-old settled report: hidden before any wake, cleared on drain, restored on unarchive.
    expect((await f.owner('/api/projects/proj_1/archive', {})).status).toBe(200);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'day8-return')).rows).toEqual([]);
    await settle(day8);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'day8-return')).rows).toEqual([]);
    expect((await f.owner('/api/projects/proj_1/unarchive', {})).status).toBe(200);
    await settle(day8);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'day8-return')).rows).toHaveLength(1);
    f.e.sqlite.close();
  });

  it('ignores ineligible duplicates, refuses active ambiguity, withdraws on archive or creator revocation and prioritizes new spans over multi-page requeue', async () => {
    const f = await fixture();
    const settle = async (at = NOW) => {
      while ((await runTelemetryWork(f.e.db, at)).more) {}
    };
    await f.start('lead');
    await f.start('duplicate', 'proj_1');
    await f.start('duplicate', 'proj_2');
    const exact = telemetryTrace('lead', 'duplicate');
    for (const span of exact.resourceSpans[0]!.scopeSpans[0]!.spans) span.traceId = telemetryId(99, 32);
    await f.send(exact);
    await settle();
    expect((await invocationsForSession(f.e.db, 'proj_1', 'duplicate')).rows).toEqual([]);
    expect((await invocationsForSession(f.e.db, 'proj_2', 'duplicate')).rows).toEqual([]);
    expect((await f.owner('/api/projects/proj_2/archive', {})).status).toBe(200);
    // Ambiguous trace wrote no resolution, so proj_1 stays empty until the requeue settles it.
    expect((await invocationsForSession(f.e.db, 'proj_1', 'duplicate')).rows).toEqual([]);
    await settle();
    expect((await invocationsForSession(f.e.db, 'proj_1', 'duplicate')).rows).toHaveLength(1);
    expect((await invocationsForSession(f.e.db, 'proj_2', 'duplicate')).rows).toEqual([]);
    expect((await f.owner('/api/projects/proj_2/unarchive', {})).status).toBe(200);
    // Immediate read-time withdrawal before requeue finishes.
    expect((await invocationsForSession(f.e.db, 'proj_1', 'duplicate')).rows).toEqual([]);
    await settle();
    await tombstoneSession(f.env, { projectId: 'proj_2' }, 'duplicate', 'mem_fixture', NOW, 'test deletion');
    await settle();
    expect((await invocationsForSession(f.e.db, 'proj_1', 'duplicate')).rows).toHaveLength(1);
    // Multi-page requeue (>= 65 traces) yields immediately to a new span on the next wake and completes every page.
    await f.start('backlog', 'proj_1');
    await f.start('fresh-target', 'proj_1');
    const backlogCount = Math.max(66, TELEMETRY_REQUEUE_PAGE + 2);
    expect((await f.owner('/api/projects/proj_1/archive', {})).status).toBe(200);
    await f.send(
      telemetryBatch(
        Array.from({ length: backlogCount }, (_, i) =>
          telemetrySpan(1, { trace: 200 + i, conversation: 'backlog', operation: 'invoke_agent' }),
        ),
      ),
    );
    await settle();
    expect((await invocationsForSession(f.e.db, 'proj_1', 'backlog')).rows).toEqual([]);
    expect((await f.owner('/api/projects/proj_1/unarchive', {})).status).toBe(200);
    await f.send(telemetryBatch([telemetrySpan(1, { trace: 999, conversation: 'fresh-target', operation: 'invoke_agent' })]));
    await reconcileTelemetry(f.e.db, NOW);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'fresh-target')).rows).toHaveLength(1);
    await settle();
    expect((await invocationsForSession(f.e.db, 'proj_1', 'backlog')).rows).toHaveLength(backlogCount);
    // Removing the creator withdraws their reports, ends their key as its own expiry would, and drops spans at theirs.
    f.e.sqlite.query("UPDATE members SET github_id=?,role='admin' WHERE id=?").run(MEMBER_SUB, MEMBER_PRINCIPAL.id);
    const secondAdmin = async (path: string, body: unknown) => f.server.handleRequest(
      new Request(`https://s${path}`, {
        method: 'POST',
        headers: { cookie: await ownerCookie(f.e.db, NOW, MEMBER_SUB), origin: 'https://s', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      f.env,
    );
    const issued = await (await secondAdmin('/api/telemetry/keys', { label: 'second admin sender' })).json() as IssuedTelemetryKey;
    // Another administrator's rotation leaves the key its creator's, and so its reports.
    const rotated = await (await f.owner(`/api/telemetry/keys/${issued.id}/rotate`, {})).json() as IssuedTelemetryKey;
    await enterProjects(f.e.db, MEMBER_PRINCIPAL.id, 'proj_1');
    const undelivered = async () => (await f.keys()).filter(k => k.createdBy === MEMBER_PRINCIPAL.id).map(k => [k.id, k.undelivered]).sort();
    expect(await undelivered()).toEqual([[issued.id, null], [rotated.id, null]].sort());
    await f.start('rev-target', 'proj_1');
    const report = () => f.send(telemetryBatch([telemetrySpan(1, { trace: 101, conversation: 'rev-target', operation: 'invoke_agent' })]), '/v1/traces', { authorization: `Bearer ${rotated.key}` });
    await report();
    await settle();
    expect((await invocationsForSession(f.e.db, 'proj_1', 'rev-target')).rows).toHaveLength(1);
    const ownership = await (await f.owner('/api/ownership')).json() as { revision: string };
    expect((await f.owner('/api/ownership', { revision: ownership.revision, ownerMemberId: 'mem_machine_1' })).status).toBe(200);
    expect((await f.owner(`/api/members/${MEMBER_PRINCIPAL.id}/revoke`, {})).status).toBe(200);
    expect((await invocationsForSession(f.e.db, 'proj_1', 'rev-target')).rows).toEqual([]);
    expect((await report()).status).toBe(401);
    expect(await undelivered()).toEqual([[rotated.id, null]]);
    await settle(NOW + TELEMETRY_MATCH_WAIT_MS + 1);
    expect(f.e.sqlite.query('SELECT span_id FROM telemetry_spans WHERE key_id=?').all(rotated.id)).toEqual([]);
    f.e.sqlite.close();
  });

  it('requeues archived Projects, coalesces fresh intake wakes after upgrade and archive, and restores old reports on unarchive', async () => {
    const sqlite = schemaSqlite({ through: LAST_ADMITTED_RETIREMENTS });
    const day8 = NOW + TELEMETRY_MATCH_WAIT_MS + TELEMETRY_DAY_MS;
    seedCredential(sqlite, { id: 'mt_up_requeue', expiresAt: NOW + TELEMETRY_RETENTION_MS });
    sqlite.query('UPDATE members SET github_id=? WHERE id=?').run('583231', 'mem_machine_1');
    sqlite.query("INSERT INTO projects(project_id,name,created_at,archived_at) VALUES('proj_1','Active',?,NULL),('proj_2','Archived',?,?)").run(NOW, NOW, NOW);
    sqlite.query("INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','s-active','m','mt_up_requeue',?,?),('proj_2','s-arch','m','mt_up_requeue',?,?)").run(NOW, NOW, NOW, NOW);
    sqlite.query("INSERT INTO telemetry_keys(id,key_hash,label,created_by,created_at,ttl_days,expires_at) VALUES('tk_up','h','up','mem_machine_1',?,90,?)").run(NOW, NOW + 90 * KEY_DAY_MS);
    sqlite.query("INSERT INTO telemetry_spans(trace_id,span_id,key_id,name,kind,start_ns,end_ns,start_ms,end_ms,conversation_id,operation,attributes,status,received_at) VALUES(?1,'0000000000000001','tk_up','n',3,'0','0',0,1,'s-active','invoke_agent','{}',0,?3),(?2,'0000000000000002','tk_up','n',3,'0','0',0,1,'s-arch','invoke_agent','{}',0,?3)").run(telemetryId(1, 32), telemetryId(2, 32), NOW);
    sqlite.query("INSERT INTO telemetry_dependency_ids(trace_id,key_id,session_id) VALUES(?1,'tk_up','s-active'),(?2,'tk_up','s-arch')").run(telemetryId(1, 32), telemetryId(2, 32));
    sqlite.query("INSERT INTO telemetry_resolutions(trace_id,span_id,key_id,project_id,session_id,matched_by,invocation) VALUES(?1,'0000000000000001','tk_up','proj_1','s-active','exact',1),(?2,'0000000000000002','tk_up','proj_2','s-arch','exact',1)").run(telemetryId(1, 32), telemetryId(2, 32));
    sqlite.query('UPDATE telemetry_trace_keys SET next_check=NULL').run();
    const db = sqliteD1(sqlite);
    sqlite.query('UPDATE telemetry_totals SET work_due=?').run(day8 + TELEMETRY_DAY_MS);
    await applySchemaSteps(db);
    await enterProjects(db, 'mem_machine_1', 'proj_1', 'proj_2');
    expect(await telemetryWorkDue(db, day8)).toBe(true);
    const fresh = async (trace: number) => {
      const { spans } = parseTraces(telemetryBatch([telemetrySpan(1, { trace, at: day8 })]), String, day8);
      return (await storeTelemetrySpans(db, { key: 'tk_up', now: day8, spans })).wake;
    };
    expect([await fresh(3), await fresh(4)]).toEqual([true, false]);
    while ((await runTelemetryWork(db, day8)).more) {}
    expect((await invocationsForSession(db, 'proj_1', 's-active')).rows).toHaveLength(1);
    expect((await invocationsForSession(db, 'proj_2', 's-arch')).rows).toEqual([]);
    expect(sqlite.query("SELECT project_id FROM telemetry_resolutions WHERE key_id='tk_up'").all()).toEqual([{ project_id: 'proj_1' }]);
    sqlite.query("UPDATE projects SET archived_at=NULL WHERE project_id='proj_2'").run();
    while ((await runTelemetryWork(db, day8)).more) {}
    expect((await invocationsForSession(db, 'proj_2', 's-arch')).rows).toHaveLength(1);
    sqlite.query("UPDATE projects SET archived_at=? WHERE project_id='proj_2'").run(day8);
    expect([await fresh(5), await fresh(6)]).toEqual([true, false]);
    sqlite.close();
  });
});
