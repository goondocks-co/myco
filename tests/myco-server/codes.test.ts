import { MAX_PLAN_TEXT_BYTES } from '@goondocks/myco-shared/member-protocol';
import { CAPTURE_RULE_BUNDLES } from '@goondocks/myco-shared/capture-rules-data';
import { describe, it, expect } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { MEMBER_LINEAGE_IDLE_MS, MEMBER_TOKEN_REFRESH_WINDOW_MS, MEMBER_TOKEN_TTL_MS, NO_RUNTIME_CLAIMS } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from './helpers/member-token.js';
import {
  MAX_BLOB_BYTES,
  MAX_CLOCK_SKEW_MS,
  PROJECT_HEADER,
  HARNESS_MEMBER_ID,
} from '@myco-server-worker/constants.js';
import { MAX_BODY_BYTES } from '@myco-server-worker/ingest/body.js';
import { sha256HexOf, utf8 } from '@myco-server-worker/hash.js';
import { CLASSIFIERS, UNAVAILABLE, type Classifier } from '@myco-server-worker/telemetry.js';
import { ENROLLMENT_TTL_MS, ensureMember, issueEnrollmentAuthority, revokeEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { recordDispatch } from '@myco-server-worker/db/runs/claim.js';
import { blobPost, envelope, memberHeaders, memberPost, sqliteEnv, uuid } from './helpers/fixtures.js';

const json = async (res: Response) => res.json() as Promise<Record<string, unknown>>;

/** A migrated environment with a member of machine_1, a second member of machine_2 in the same project, a member without a machine identity, and a run credential of the harness member. */
async function rig() {
  const e = sqliteEnv({ workerLogin: true });
  const now = Date.now();
  const t1 = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now);
  const t2 = await issueMemberToken(e.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, now);
  const anonymous = await issueMemberToken(e.db, { memberId: 'mem_anon', machineId: null }, now);
  // A member the Deployment holds without making an administrator. Every row
  // predating roles is an admin by default, so a non-admin is created as one.
  await ensureMember(e.db, 'mem_plain', now, 'member', 'a member who administers nothing');
  const plain = await issueMemberToken(e.db, { memberId: 'mem_plain', machineId: 'machine_3' }, now);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'myco-agent', 'built-in', 1, ?)`, [now]);
  await ensureMember(e.db, HARNESS_MEMBER_ID, now, 'member', 'harness runtime');
  const harness = await issueMemberToken(e.db, { memberId: HARNESS_MEMBER_ID, machineId: 'harness' }, now);
  /** A `running` row in proj_1 dispatched under the harness credential. */
  const running = async (task = 'embedding-reconcile') => {
    expect(await recordDispatch(e.db, { projectId: 'proj_1' }, { id: 'run_1', agentId: 'myco-agent', task, provider: 'embedding', model: null, runContext: JSON.stringify({ timeoutSeconds: 300 }), dispatchedBy: harness.tokenId, startedAt: now })).toBe(true);
    e.sqlite.run(`UPDATE agent_runs SET status = 'running' WHERE project_id = 'proj_1' AND id = 'run_1'`);
  };
  const mcp = (token: string, extra: Record<string, string> = {}) => fetch(memberPost(token, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), '/mcp', extra));
  /** A member of machine_1 whose refresh window is open now. */
  const windowed = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, now - (MEMBER_TOKEN_TTL_MS - MEMBER_TOKEN_REFRESH_WINDOW_MS / 2));
  const fetch = (req: Request) => worker.fetch(req, e.env);
  const post = (token: string, over: Record<string, unknown>) => fetch(memberPost(token, envelope(over)));
  const upload = async (bytes: Uint8Array<ArrayBuffer>) => {
    const key = await sha256HexOf(bytes);
    expect((await json(await fetch(blobPost(t1.token, key, bytes)))).stored).toBe(true);
    return key;
  };
  /** A transcript segment of `tx` by machine_1. */
  const segment = (n: number, baseOffset: number, blob: string, length: number, extra: Record<string, unknown> = {}) =>
    post(t1.token, { eventId: uuid(900 + n), kind: 'transcript.segment', payload: { transcriptId: `tx_${'b'.repeat(32)}`, baseOffset, length, blob, ...extra } });
  /** Two segments uploaded and the first one stored at offset 0. */
  const transcript = async () => {
    const a = utf8('first-line\n');
    const b = utf8('second\n');
    const ka = await upload(a);
    const kb = await upload(b);
    expect((await json(await segment(0, 0, ka, a.byteLength))).persisted).toBe(true);
    return { a, b, ka, kb };
  };
  /** A join presenting `key`, from a machine of its own so no join can collide with another. */
  const join = (key: string, machineId = 'machine_join', over: Record<string, unknown> = {}) =>
    fetch(new Request('https://s/members/join', { method: 'POST', headers: { 'cf-connecting-ip': '1.2.3.4', 'content-type': 'application/json' }, body: JSON.stringify({ key, machineId, ...over }) }));
  return { e, t1, t2, anonymous, plain, harness, running, mcp, windowed, now, fetch, post, upload, segment, transcript, join };
}
type Rig = Awaited<ReturnType<typeof rig>>;

const bytes = utf8('code-bytes');

/** One request per classifier that the deployed entry answers with that code. */
const DRIVERS: Record<Classifier, (r: Rig) => Promise<Response>> = {
  stale: async (r) => {
    r.e.sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES ('stale','stale','built-in',1,1)");
    r.e.sqlite.run("INSERT INTO spores(project_id,id,agent_id,observation_type,status,content,created_at) VALUES ('proj_1','stale','stale','gotcha','obsolete','retired',1)");
    return r.fetch(memberPost(r.t1.token, { eventId: 'stale', agentId: 'stale', sporeId: 'stale', action: 'obsolete', reason: 'retire fixture', status: 'obsolete' }, '/spores/resolve'));
  },
  spore_erased: async (r) => {
    r.e.sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES ('erased','erased','built-in',1,1)");
    r.e.sqlite.run("INSERT INTO spores(project_id,id,agent_id,observation_type,status,content,created_at,erased_at) VALUES ('proj_1','erased','erased','gotcha','obsolete','',1,2)");
    r.e.sqlite.query(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('import.spores_enabled', 'true', ?, 'mem_machine_1')`).run(r.now);
    return r.fetch(memberPost(r.t1.token, { channel: 'import', eventId: 'erased', agentId: 'erased', sporeId: 'erased', action: 'obsolete', reason: 'older history', status: 'obsolete' }, '/spores/resolve'));
  },
  refused: (r) => r.fetch(memberPost(r.t1.token, '[]', '/tokens/refresh')),
  invalid_field: (r) => r.post(r.t1.token, { createdAt: -1 }),
  field_retired: async (r) => { await r.running(); return r.fetch(memberPost(r.harness.token, { runId: 'run_1', update: { actions_taken: 'x' } }, '/runs/update')); },
  parse: (r) => r.fetch(memberPost(r.t1.token, 'not json')),
  body_cap: (r) => r.fetch(memberPost(r.t1.token, 'x'.repeat(MAX_BODY_BYTES + 1))),
  blob_cap: (r) => r.fetch(new Request(`https://s/blobs/${'a'.repeat(64)}`, { method: 'POST', headers: memberHeaders(r.t1.token, { 'content-type': 'text/plain', 'content-length': String(MAX_BLOB_BYTES + 1) }), body: new Uint8Array(8) })),
  plan_cap: async (r) => {
    const blob = await r.upload(new Uint8Array(MAX_PLAN_TEXT_BYTES + 1));
    const response = await r.post(r.t1.token, { kind: 'plan', payload: { planKey: uuid(3), blob } });
    const { reason } = await json(response.clone());
    expect(reason).toContain(String(MAX_PLAN_TEXT_BYTES + 1));
    expect(reason).toContain(String(MAX_PLAN_TEXT_BYTES));
    expect(reason).toContain('transcript');
    return response;
  },
  content_length: (r) => {
    const body = new ReadableStream({ pull(c) { c.enqueue(new Uint8Array([1])); c.close(); } });
    return r.fetch(new Request(`https://s/blobs/${'a'.repeat(64)}`, { method: 'POST', body, headers: memberHeaders(r.t1.token, { 'content-type': 'text/plain' }), duplex: 'half' } as any));
  },
  media_type: async (r) => r.fetch(blobPost(r.t1.token, await sha256HexOf(bytes), bytes, 'nonsense')),
  digest_mismatch: (r) => r.fetch(blobPost(r.t1.token, 'c'.repeat(64), bytes)),
  empty_body: async (r) => r.fetch(blobPost(r.t1.token, await sha256HexOf(new Uint8Array(0)), new Uint8Array(0))),
  blob_absent: (r) => r.post(r.t1.token, { payload: { promptId: uuid(2), blob: 'd'.repeat(64), origin: 'user' } }),
  project_archived: (r) => {
    r.e.sqlite.query(`UPDATE projects SET archived_at = 1, archived_by = 'mem_machine_1' WHERE project_id = 'proj_1'`).run();
    return r.post(r.t1.token, {});
  },
  offset_gap: async (r) => { const t = await r.transcript(); return r.segment(1, t.a.byteLength + 5, t.kb, t.b.byteLength); },
  offset_overlap: async (r) => { const t = await r.transcript(); return r.segment(2, 0, t.kb, t.b.byteLength); },
  blob_length_mismatch: async (r) => { const t = await r.transcript(); return r.segment(3, t.a.byteLength, t.kb, t.b.byteLength + 1); },
  identity_mismatch: async (r) => {
    expect((await json(await r.post(r.t1.token, {}))).persisted).toBe(true);
    return r.post(r.t2.token, { eventId: uuid(3), payload: { promptId: uuid(4), text: 'theirs', origin: 'user' } });
  },
  no_machine_identity: (r) => r.post(r.anonymous.token, {}),
  no_project: (r) => r.fetch(memberPost(r.t1.token, {}, '/context/session', { [PROJECT_HEADER]: 'proj_absent' })),
  repository_held: (r) => {
    r.e.sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES('proj_theirs','theirs',1)");
    r.e.sqlite.run("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('github.com/acme/theirs','proj_theirs',1)");
    return r.fetch(memberPost(r.plain.token, { rootKey: 'a'.repeat(16), label: 'theirs', remote: 'https://github.com/acme/theirs.git' }, '/members/projects/resolve'));
  },
  project_header: (r) => r.fetch(memberPost(r.t1.token, envelope({}), '/events', { [PROJECT_HEADER]: '' })),
  enrollment_unknown: (r) => r.join('u'.repeat(43)),
  identity_claimed: async (r) => {
    const held = await issueEnrollmentAuthority(r.e.db, r.now, { issuer: { kind: 'operator' }, role: 'member' });
    expect((await json(await r.join(held.key, 'machine_held'))).joined).toBe(true);
    const other = await issueEnrollmentAuthority(r.e.db, r.now, { issuer: { kind: 'operator' }, role: 'member' });
    return r.join(other.key, 'machine_held');
  },
  enrollment_used: async (r) => {
    const key = await issueEnrollmentAuthority(r.e.db, r.now, { issuer: { kind: 'operator' }, role: 'member' });
    expect((await json(await r.join(key.key, 'machine_used'))).joined).toBe(true);
    return r.join(key.key, 'machine_used2');
  },
  enrollment_expired: async (r) => {
    const key = await issueEnrollmentAuthority(r.e.db, r.now - ENROLLMENT_TTL_MS * 2, { issuer: { kind: 'operator' }, role: 'member' });
    return r.join(key.key, 'machine_expired');
  },
  enrollment_no_project: async (r) => {
    const key = await issueEnrollmentAuthority(r.e.db, r.now, { issuer: { kind: 'operator' }, role: 'member' });
    return r.join(key.key, 'machine_no_project', { forProject: true });
  },
  enrollment_revoked: async (r) => {
    const key = await issueEnrollmentAuthority(r.e.db, r.now, { issuer: { kind: 'operator' }, role: 'member' });
    expect(await revokeEnrollmentAuthority(r.e.db, key.id, r.now, 'mem_machine_1')).toEqual({ revoked: true });
    return r.join(key.key, 'machine_revoked');
  },
  unknown_kind: (r) => r.post(r.t1.token, { kind: 'made.up', payload: {} }),
  unknown_field: (r) => r.post(r.t1.token, { extra: 1 }),
  id_grammar: (r) => r.post(r.t1.token, { eventId: 'not-a-uuid' }),
  clock_skew: (r) => r.post(r.t1.token, { createdAt: Date.now() + MAX_CLOCK_SKEW_MS + 60_000 }),
  event_id_conflict: async (r) => {
    expect((await json(await r.post(r.t1.token, {}))).persisted).toBe(true);
    return r.post(r.t1.token, { payload: { promptId: uuid(2), text: 'other', origin: 'user' } });
  },
  projection_conflict: async (r) => {
    const blob = await r.upload(bytes);
    const payload = { attachmentId: uuid(2), blob };
    expect((await json(await r.post(r.t1.token, { kind: 'attachment', payload }))).persisted).toBe(true);
    return r.post(r.t1.token, { eventId: uuid(5), kind: 'attachment', payload });
  },
  // #1147 — transcript-first ingest
  session_tombstoned: async (r) => {
    expect((await json(await r.post(r.t1.token, {}))).persisted).toBe(true);
    r.e.sqlite.query(`INSERT INTO session_tombstones (project_id, session_id, reason, created_at, created_by)
                      SELECT project_id, session_id, NULL, ?, 'mem_machine_1' FROM sessions LIMIT 1`).run(r.now);
    return r.post(r.t1.token, { eventId: uuid(700), payload: { promptId: uuid(701), text: 'after the delete', origin: 'user' } });
  },
  record_identity_scheme_unsupported: async (r) => {
    const t = await r.transcript();
    const identity = CAPTURE_RULE_BUNDLES.find(bundle => bundle.name === 'claude-code')!.recordIdentity!;
    const scheme = identity.scheme;
    try {
      Object.assign(identity, { scheme: 'unsupported-v1' });
      return await r.segment(4, t.a.byteLength, t.kb, t.b.byteLength);
    } finally { Object.assign(identity, { scheme }); }
  },
  transcript_replaced: async (r) => {
    const t = await r.transcript();
    r.e.sqlite.query(`UPDATE transcripts SET head_hash = ?`).run('a'.repeat(64));
    return r.segment(4, t.a.byteLength, t.kb, t.b.byteLength, { headHash: 'c'.repeat(64) });
  },
  // #1151 — worker mode. A member the Deployment holds but does not make an
  // administrator reaches no Deployment-scoped route.
  not_admin: (r) => r.fetch(memberPost(r.plain.token, '{}', '/members/ownership')),
  // #1148 — an import-channel write to a Deployment that has import switched
  // off. The check is composed into the shared checks for that channel alone,
  // so the same envelope on `cli` stores.
  import_disabled: async (r) => {
    r.e.sqlite.query(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES ('import.enabled', ?, ?, 'mem_machine_1')`).run(JSON.stringify(false), r.now);
    return r.post(r.t1.token, { eventId: uuid(710), channel: 'import', payload: { promptId: uuid(711), text: 'imported', origin: 'user' } });
  },
  run_scope: async (r) => { await r.running('title-summary'); return r.fetch(memberPost(r.harness.token, { runId: 'run_1', update: {} }, '/runs/update')); },
  no_run: (r) => r.mcp(r.harness.token),
  refresh_too_early: (r) => r.fetch(memberPost(r.t1.token, '{}', '/tokens/refresh')),
  // A lapsed token whose lineage has not refreshed for the inactivity bound.
  lineage_expired: (r) => {
    const issuedAt = r.now - MEMBER_LINEAGE_IDLE_MS;
    r.e.sqlite.query(`UPDATE member_credentials SET issued_at = ?, expires_at = ? WHERE id = ?`).run(issuedAt, issuedAt + MEMBER_TOKEN_TTL_MS, r.windowed.tokenId);
    return r.fetch(memberPost(r.windowed.token, '{}', '/tokens/refresh'));
  },
  // A member credential asking to link GitHub on a Deployment whose admin is already linked.
  link_requires_admin: (r) => r.fetch(memberPost(r.t1.token, '{}', '/members/link-github')),
  // A credential its issuer minted for an environment, asking to rotate.
  non_rotating: async (r) => {
    const fixed = await issueMemberToken(r.e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, r.now, null, NO_RUNTIME_CLAIMS, { rotates: false });
    return r.fetch(memberPost(fixed.token, '{}', '/tokens/refresh'));
  },
};

/** What a refusal of a captured record or its bytes says of sending the same bytes again: never accepted, or perhaps later. */
const FINAL: Partial<Record<Classifier, boolean>> = {
  blob_cap: true, blob_length_mismatch: true, body_cap: true, digest_mismatch: true, event_id_conflict: true, id_grammar: true, identity_mismatch: true, invalid_field: true, media_type: true, parse: true, plan_cap: true, session_tombstoned: true, spore_erased: true, stale: true,
  blob_absent: false, clock_skew: false, content_length: false, empty_body: false, field_retired: false, import_disabled: false, no_machine_identity: false, offset_gap: false, offset_overlap: false, project_archived: false, project_header: false, record_identity_scheme_unsupported: false, transcript_replaced: false, unknown_field: false, unknown_kind: false,
};

describe('refusal codes', () => {
  it('answers every classifier in CLASSIFIERS as the wire code of a refusal through the deployed entry, and no other code; telemetry names the same classifier', async () => {
    expect(Object.keys(DRIVERS).sort()).toEqual([...CLASSIFIERS].sort());
    expect(new Set(CLASSIFIERS).size).toBe(CLASSIFIERS.length);
    const observed: Record<string, unknown>[] = [];
    const finals: Record<string, unknown> = {};
    for (const classifier of CLASSIFIERS) {
      const r = await rig();
      const lines: string[] = [];
      const orig = console.log;
      console.log = (s: string) => { lines.push(s); };
      let res: Response;
      try {
        res = await DRIVERS[classifier](r);
      } finally { console.log = orig; }
      const body = await json(res);
      // Each member route answers under its own key, and the join route under `joined`;
      // a refusal is that key false, never an absent key or a bare error object. The
      // answered route speaks JSON-RPC: its refusal is an error envelope at 400 whose
      // `data.code` is the classifier.
      const answered = body.jsonrpc === '2.0' && typeof body.error === 'object' && body.error !== null;
      const error = answered ? body.error as { message?: unknown; data?: { code?: unknown } } : null;
      const refusing = answered || body.persisted === false || body.stored === false || body.refreshed === false || body.projected === false || body.joined === false;
      const code = error === null ? body.code : error.data?.code;
      const reason = error === null ? body.reason : error.message;
      observed.push({ classifier, status: res.status, code, refusing, reason: typeof reason === 'string' && reason.length > 0 });
      const last = JSON.parse(lines[lines.length - 1]) as Record<string, unknown>;
      if ('reason' in last) expect({ classifier, telemetry: last.reason }).toEqual({ classifier, telemetry: classifier });
      if ('final' in body) finals[classifier] = body.final;
    }
    expect(finals).toEqual(FINAL);
    const ANSWERED_ONLY = new Set<Classifier>(['no_run']);
    expect(observed).toEqual(CLASSIFIERS.map((classifier) => ({ classifier, status: ANSWERED_ONLY.has(classifier) ? 400 : 200, code: classifier, refusing: true, reason: true })));
  });

  it('answers a server-side failure on every member route with 503 and the unavailable code, which is not a classifier', async () => {
    expect(CLASSIFIERS).not.toContain(UNAVAILABLE);
    const r = await rig();
    r.e.sqlite.query(`DROP TABLE events`).run();
    const events = await r.post(r.t1.token, {});
    expect({ status: events.status, body: await json(events) }).toEqual({ status: 503, body: { persisted: false, code: UNAVAILABLE, reason: UNAVAILABLE } });
    r.e.sqlite.query(`DROP TABLE blob_reservations`).run();
    const blobs = await r.fetch(blobPost(r.t1.token, await sha256HexOf(bytes), bytes));
    expect({ status: blobs.status, body: await json(blobs) }).toEqual({ status: 503, body: { stored: false, code: UNAVAILABLE, reason: UNAVAILABLE } });
  });
});
