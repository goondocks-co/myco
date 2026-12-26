import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { describe, expect, it, spyOn } from 'bun:test';
import { createServer } from '@myco-server-worker/pipeline.js';
import { FOREIGN_LINEAGE_REVOKER } from '@myco-server-worker/constants.js';
import { DEVICE_TTL_MS } from '@myco-server-worker/auth/device.js';
import { issueEnrollmentAuthority, listInvitations } from '@myco-server-worker/auth/enrollment.js';
import { issueIdentityLinkAuthority, previewIdentityLinkAuthority } from '@myco-server-worker/auth/identity-link.js';
import { backupArtifact, createBackup, deploymentId, previewRestore } from '@myco-server-worker/core/backup.js';
import { NEXT_TOKEN_KINDS } from '@myco-server-worker/db/schema-vNEXT-token-kinds.js';
import { restoreArtifact } from './helpers/restore-artifact.js';
import { ENROLLMENT_RETENTION_MS, reclaimFinishedAuthorities } from '@myco-server-worker/db/identity/authority-retention.js';
import { sha256Hex } from '@myco-server-worker/hash.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV, ownerCookie } from './helpers/owner.js';
import { changingAt, changingAtStatement, counting, failingStatement } from './helpers/store-faults.js';

const NOW = Date.now();
const OWNER = 'mem_machine_1';
const MEMBER = 'mem_machine_2';
const ADMIN = 'mem_machine_3';
const json = async (r: Response): Promise<Record<string, any>> => await r.json() as Record<string, any>;

function rig() {
  const e = sqliteEnv();
  e.sqlite.run(`UPDATE deployment_ownership SET member_id = '${OWNER}', revision = 1 WHERE id = 1`);
  e.sqlite.run(`UPDATE members SET role = 'member', github_id = '770001' WHERE id = '${MEMBER}'`);
  e.sqlite.run(`UPDATE members SET role = 'admin', github_id = '770003' WHERE id = '${ADMIN}'`);
  let now = NOW;
  let source = '192.0.2.10';
  const server = createServer({ now: () => now, sourceOf: () => source, fetchImpl: () => { throw new Error('unexpected OAuth'); } });
  const env = { ...e.serverEnv, secrets: OWNER_ENV };
  const post = (path: string, body: unknown, cookie?: string, origin = 'https://s') => server.handleRequest(new Request(`https://s${path}`, {
    method: 'POST', headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body instanceof ReadableStream ? body : JSON.stringify(body),
  }), env);
  const start = async (machineId = `device_${crypto.randomUUID()}`) => json(await post('/auth/device/start', { machineId, machineName: 'Test laptop', os: 'darwin' }));
  const poll = (code: string) => post('/auth/device/poll', { device_code: code }).then(json);
  const decide = async (code: string, decision: 'approve' | 'deny' | 'preview' = 'approve', who = '770001') => post(`/api/device/${decision}`, { user_code: code }, await ownerCookie(e.db, now, who));
  const advance = (ms = 5000) => { now += ms; };
  const count = () => (e.sqlite.query('SELECT COUNT(*) AS n FROM member_credentials').get() as { n: number }).n;
  return { e, env, post, start, poll, decide, advance, count, now: () => now, source: (value: string) => { source = value; } };
}

type Rig = ReturnType<typeof rig>;

/**
 * A decision made once per point of its request, on a fresh device request each time, with `change` landing just before
 * that call: before authentication, between it and the write, or after the decision stored. `decided` says whether the
 * decision was already stored when the change landed.
 */
async function decisionAtEveryPoint(
  decision: 'approve' | 'deny', who: string, change: (r: Rig) => void,
  check: (outcome: { at: number; r: Rig; start: Record<string, any>; status: number; decided: boolean }) => Promise<void>,
): Promise<void> {
  const decided = (r: Rig) => (r.e.sqlite.query('SELECT decision FROM device_requests').get() as { decision: string | null }).decision !== null;
  const decide = async (r: Rig, wrap: (db: Rig['env']['db']) => Rig['env']['db']) => {
    const start = await r.start();
    const db = r.env.db;
    r.env.db = wrap(db);
    try { return { start, status: (await r.decide(start.user_code, decision, who)).status }; } finally { r.env.db = db; }
  };
  const counted = rig();
  let calls = () => 0;
  try { await decide(counted, (db) => { const counter = counting(db); calls = counter.calls; return counter.store; }); } finally { counted.e.sqlite.close(); }
  const total = calls();
  expect(total).toBeGreaterThan(2);
  for (let at = 1; at <= total; at++) {
    const r = rig();
    try {
      let landedDecided = false;
      const { start, status } = await decide(r, (db) => changingAt(db, at, () => { landedDecided = decided(r); change(r); }).store);
      await check({ at, r, start, status, decided: landedDecided });
    } finally { r.e.sqlite.close(); }
  }
}

describe('exchanges a backup adds to a recovered copy', () => {
  for (const [written, schemaVersion, open] of [['before token kinds', NEXT_TOKEN_KINDS - 1, false], ['since token kinds', NEXT_TOKEN_KINDS, true]] as const) {
    it(`written ${written}: pending ones ${open ? 'stay open' : 'end at the restore'}, and settled ones keep their record`, async () => {
      const [source, copy] = [rig(), rig()];
      try {
        copy.e.sqlite.run("UPDATE schema_meta SET value = ? WHERE key = 'deployment_id'", [await deploymentId(source.e.db)]);
        source.e.sqlite.run('INSERT INTO deployment_ownership_audit(revision,member_id,actor_id,created_at) VALUES (1,?,?,1)', [OWNER, OWNER]);
        const invitation = await issueEnrollmentAuthority(source.e.db, NOW, { role: 'member', issuer: { kind: 'operator' } });
        const link = await issueIdentityLinkAuthority(source.e.db, MEMBER, NOW, { issuedBy: OWNER });
        const [approved, spent, denied] = [await source.start('approved_machine'), await source.start('spent_machine'), await source.start('denied_machine')];
        for (const [started, decision] of [[approved, 'approve'], [spent, 'approve'], [denied, 'deny']] as const) await source.decide(started.user_code, decision);
        expect((await source.poll(spent.device_code)).joined).toBe(true);
        const settled = (r: Rig) => ["SELECT id,used_at,revoked_at FROM enrollment_authorities WHERE id IN (SELECT id FROM device_requests WHERE machine_id='spent_machine')",
          "SELECT machine_id,decision,expires_at FROM device_requests WHERE machine_id<>'approved_machine' ORDER BY machine_id",
          'SELECT * FROM device_decision_audit ORDER BY request_id'].map(sql => r.e.sqlite.query(sql).all());

        source.e.sqlite.run("UPDATE schema_meta SET value = ? WHERE key = 'version'", [schemaVersion]);
        const saved = await createBackup(source.e.db, source.e.bucket, { producer: 'before', now: NOW });
        const { text } = (await backupArtifact(source.e.db, source.e.bucket, saved.id))!;
        let planned: unknown;
        await previewRestore(source.e.db, source.e.bucket, saved.id, { plan: async (rows) => { planned = rows.get('enrollment_authorities')!.find(row => row.id === invitation.id)!.revoked_at; return { summary: { convert: 0, merge: 0 }, decisions: [] }; } }, NOW);
        expect(planned).toBe(open ? null : NOW);
        await restoreArtifact(copy.e.db, { text, authorization: { kind: 'recovery' }, now: NOW });

        expect((await listInvitations(copy.e.db, NOW)).rows.map(row => row.id)).toEqual(open ? expect.arrayContaining([invitation.id]) : []);
        expect((await previewIdentityLinkAuthority(copy.e.db, link!.key, NOW)).ok).toBe(open);
        expect((await copy.poll(approved.device_code)).joined).toBe(open ? true : undefined);
        expect(settled(copy)).toEqual(settled(source));
      } finally { source.e.sqlite.close(); copy.e.sqlite.close(); }
    });
  }
});

describe('device authorization', () => {
  it('refuses a key that expires while the request presenting it is still arriving', async () => {
    const r = rig();
    const join = await issueEnrollmentAuthority(r.e.db, NOW, { role: 'member', issuer: { kind: 'operator' } }), link = await issueIdentityLinkAuthority(r.e.db, MEMBER, NOW, { issuedBy: OWNER });
    const device = await r.start(), runner = await json(await r.post('/auth/runner/start', { name: 'late', machineId: 'rm_late', machineName: 'Mini', os: 'darwin', candidate: `mycorun_${'A'.repeat(43)}` }));
    await r.decide(device.user_code);
    const cookie = await ownerCookie(r.e.db, NOW, '99887766'), held = r.count();
    r.e.sqlite.run(`UPDATE members SET github_id = NULL WHERE id = '${MEMBER}'`);
    for (const [path, sent, refusal] of [['/members/join', { key: join.key, machineId: 'late' }, { joined: false, code: 'enrollment_expired' }],
      ['/auth/link', { key: link!.key, confirm: true }, { error: 'link_denied' }], ['/auth/device/poll', { device_code: device.device_code }, { error: 'expired_token' }], ['/auth/runner/poll', { device_code: runner.device_code }, { error: 'expired_token' }]] as const) {
      const body = new ReadableStream({ pull: (c) => { r.advance(30 * 86_400_000); c.enqueue(new TextEncoder().encode(JSON.stringify(sent))); c.close(); } }, { highWaterMark: 0 });
      expect(await json(await r.post(path, body, cookie))).toMatchObject(refusal);
      r.advance(NOW - r.now());
    }
    expect(r.count()).toBe(held);
    r.e.sqlite.close();
  });

  it('refuses approval and issuance for a foreign-lineage held member until the owner re-admits them', async () => {
    const r = rig();
    try {
      const approved = await r.start('held_approved');
      const pending = await r.start('held_pending');
      expect((await r.decide(approved.user_code, 'approve', '770003')).status).toBe(200);
      const before = r.count();
      r.e.sqlite.query('UPDATE members SET revoked_at = ?, revoked_by = ? WHERE id = ?').run(NOW, FOREIGN_LINEAGE_REVOKER, ADMIN);
      expect((await r.decide(pending.user_code, 'approve', '770003')).status).toBe(401);
      expect(await r.poll(approved.device_code)).toEqual({ error: 'invalid_grant' });
      expect(r.count()).toBe(before);
      expect(r.e.sqlite.query('SELECT used_at FROM enrollment_authorities WHERE member_id = ?').all(ADMIN)).toEqual([{ used_at: null }]);
      expect(r.e.sqlite.query("SELECT decision FROM device_requests WHERE machine_id = 'held_pending'").get()).toEqual({ decision: null });
      expect(r.e.sqlite.query("SELECT machine_id FROM machine_claims WHERE machine_id IN ('held_approved','held_pending')").all()).toEqual([]);

      const readmitted = await r.post(`/api/members/${ADMIN}/role`, { role: 'admin', expected_revision: '0' }, await ownerCookie(r.e.db, NOW));
      expect(readmitted.status).toBe(200);
      expect(r.e.sqlite.query('SELECT revoked_at,revoked_by,role FROM members WHERE id = ?').get(ADMIN)).toEqual({ revoked_at: null, revoked_by: null, role: 'admin' });
      expect(r.e.sqlite.query('SELECT actor_id,role FROM member_role_audit WHERE member_id = ?').all(ADMIN)).toEqual([{ actor_id: OWNER, role: 'admin' }]);
      expect((await r.decide(pending.user_code, 'approve', '770003')).status).toBe(200);
      expect(await r.poll(pending.device_code)).toMatchObject({ joined: true, memberId: ADMIN, role: 'admin' });
      r.advance();
      expect(await r.poll(approved.device_code)).toMatchObject({ joined: true, memberId: ADMIN, role: 'admin' });
      expect(r.count()).toBe(before + 2);
    } finally { r.e.sqlite.close(); }
  });

  it('starts digest-only, shows trusted machine/IP/scope, approves self, and redeems once through join', async () => {
    const r = rig();
    const logs: string[] = [];
    const log = spyOn(console, 'log').mockImplementation(value => { logs.push(String(value)); });
    try {
      const before = r.count();
      const start = await r.start('new_device');
      expect(start).toMatchObject({ interval: 5, expires_in: 600, verification_uri: 'https://s/device' });
      expect(start.user_code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      expect(start.verification_uri_complete).toBe(`https://s/device?code=${start.user_code}`);
      const stored = r.e.sqlite.query('SELECT * FROM device_requests').all();
      expect(JSON.stringify(stored)).not.toContain(start.device_code);
      expect(JSON.stringify(stored)).not.toContain(start.user_code);
      expect(await r.poll(start.device_code)).toEqual({ error: 'authorization_pending' });
      expect(await json(await r.decide(start.user_code, 'preview'))).toMatchObject({ machineName: 'Test laptop', os: 'darwin', ip: '192.0.2.10', scope: 'membership' });
      expect(await json(await r.decide(start.user_code))).toEqual({ approved: true });
      r.advance();
      const joined = await r.poll(start.device_code);
      expect(joined).toMatchObject({ joined: true, memberId: MEMBER, role: 'member', projectId: null });
      expect(typeof joined.token).toBe('string');
      expect(r.count()).toBe(before + 1);
      expect(r.e.sqlite.query('SELECT member_id FROM machine_claims WHERE machine_id = ?').get('new_device')).toEqual({ member_id: MEMBER });
      expect(r.e.sqlite.query('SELECT decision, decided_by, decided_at FROM device_requests').get()).toEqual({ decision: 'approved', decided_by: MEMBER, decided_at: NOW });
      expect(await r.poll(start.device_code)).toEqual({ error: 'invalid_grant' });
      expect((await r.decide(start.user_code, 'preview')).status).toBe(409);
      expect((await r.decide(start.user_code, 'deny')).status).toBe(409);
      expect((await r.decide(start.user_code)).status).toBe(409);
      expect(r.count()).toBe(before + 1);
      log.mockRestore();
      expect(logs.join('\n')).not.toContain(start.device_code);
      expect(logs.join('\n')).not.toContain(joined.token);
    } finally { log.mockRestore(); r.e.sqlite.close(); }
  });

  it('persists slow_down increments and admits only the new interval', async () => {
    const r = rig();
    try {
      const start = await r.start();
      expect(await r.poll(start.device_code)).toEqual({ error: 'authorization_pending' });
      expect(await r.poll(start.device_code)).toEqual({ error: 'slow_down', interval: 10 });
      r.advance(5000);
      expect(await r.poll(start.device_code)).toEqual({ error: 'slow_down', interval: 15 });
      r.advance(15000);
      expect(await r.poll(start.device_code)).toEqual({ error: 'authorization_pending' });
      expect(await r.poll(start.device_code)).toEqual({ error: 'slow_down', interval: 20 });
    } finally { r.e.sqlite.close(); }
  });

  it('denies and expires without granting a credential', async () => {
    const r = rig();
    try {
      const before = r.count();
      const denied = await r.start();
      expect(await json(await r.decide(denied.user_code, 'deny'))).toEqual({ denied: true });
      expect(await r.poll(denied.device_code)).toEqual({ error: 'access_denied' });
      expect((await r.decide(denied.user_code)).status).toBe(409);
      const expired = await r.start();
      r.advance(DEVICE_TTL_MS);
      expect(await r.poll(expired.device_code)).toEqual({ error: 'expired_token' });
      expect((await r.decide(expired.user_code)).status).toBe(409);
      expect(r.count()).toBe(before);
    } finally { r.e.sqlite.close(); }
  });

  it('owner and non-owner admins add only their own machine at their live admin role', async () => {
    const r = rig();
    try {
      for (const [github, memberId] of [['583231', OWNER], ['770003', ADMIN]] as const) {
        const start = await r.start();
        const response = await r.decide(start.user_code, 'approve', github);
        expect(response.status).toBe(200);
        const joined = await r.poll(start.device_code);
        expect(joined).toMatchObject({ joined: true, memberId, role: 'admin', owner: memberId === OWNER, memberLabel: 'octocat' });
      }
      const start = await r.start();
      for (const extra of [{ memberId: OWNER }, { role: 'admin' }, { role: 'owner' }]) {
        expect((await r.post('/api/device/approve', { user_code: start.user_code, ...extra }, await ownerCookie(r.e.db, NOW, '770003'))).status).toBe(400);
      }
    } finally { r.e.sqlite.close(); }
  });

  it('no cookie or cross-origin request approves a machine; both public routes charge the source bucket', async () => {
    const r = rig();
    try {
      const start = await r.start();
      expect((await r.post('/api/device/approve', { user_code: start.user_code })).status).toBe(401);
      expect((await r.post('/api/device/approve', { user_code: start.user_code }, await ownerCookie(r.e.db, NOW, '770001'), 'https://attacker')).status).toBe(403);
      r.env.sourceLimit = { limit: async () => ({ success: false }) };
      expect((await r.post('/auth/device/start', { machineId: 'new', machineName: 'New', os: 'linux' })).status).toBe(429);
      expect((await r.post('/auth/device/poll', { device_code: start.device_code })).status).toBe(429);
      expect((await r.decide(start.user_code, 'preview')).status).toBe(200);
      r.env.tokenLimit = { limit: async () => ({ success: false }) };
      expect((await r.decide(start.user_code, 'preview')).status).toBe(429);
    } finally { r.e.sqlite.close(); }
  });

  it('unapproved device secrets cannot use the invite join route, and concurrent redemption mints once', async () => {
    const r = rig();
    try {
      const start = await r.start('racing_device');
      expect(await json(await r.post('/members/join', { key: start.device_code, machineId: 'racing_device' }))).toMatchObject({ joined: false, code: 'enrollment_unknown' });
      await r.decide(start.user_code);
      expect(await json(await r.post('/members/join', { key: start.device_code, machineId: 'substituted_machine' }))).toMatchObject({ joined: false, code: 'enrollment_unknown' });
      const before = r.count();
      const replies = await Promise.all([r.poll(start.device_code), r.poll(start.device_code)]);
      expect(replies.filter(x => x.joined === true)).toHaveLength(1);
      expect(r.count()).toBe(before + 1);
    } finally { r.e.sqlite.close(); }
  });

  it('a machine whose sign-in was ended for use from two places signs in again when its own member approves it', async () => {
    const r = rig();
    try {
      for (const ended of [false, true]) {
        const start = await r.start('device_back');
        expect(await json(await r.decide(start.user_code))).toEqual({ approved: true });
        r.advance();
        expect(await r.poll(start.device_code)).toMatchObject({ joined: true, memberId: MEMBER });
        if (!ended) r.e.sqlite.run(`UPDATE member_credentials SET revoked_at = ${r.now()}, revoked_by = 'lineage-replay' WHERE machine_id = 'device_back'`);
      }
      expect(r.e.sqlite.query("SELECT COUNT(*) AS live FROM member_credentials WHERE machine_id = 'device_back' AND revoked_at IS NULL").get()).toEqual({ live: 1 });
    } finally { r.e.sqlite.close(); }
  });

  it('revocation after approval voids redemption and a claimed machine stays with its existing member', async () => {
    const r = rig();
    try {
      const start = await r.start();
      await r.decide(start.user_code);
      r.e.sqlite.run(`UPDATE members SET revoked_at = ${NOW} WHERE id = '${MEMBER}'`);
      expect(await r.poll(start.device_code)).toEqual({ error: 'invalid_grant' });
      r.e.sqlite.run(`UPDATE members SET revoked_at = NULL WHERE id = '${MEMBER}'`);
      const claimed = await r.start('device_foreign');
      r.e.sqlite.run(`INSERT INTO machine_claims (machine_id,member_id,claimed_at) VALUES ('device_foreign','${OWNER}',${NOW})`);
      // The approval itself refuses the machine, by the rule its join is held to, and leaves the request for its own member.
      const refused = await r.decide(claimed.user_code);
      expect([refused.status, await json(refused)]).toEqual([409, { error: 'identity_claimed' }]);
      expect(r.e.sqlite.query("SELECT decision, (SELECT COUNT(*) FROM member_credentials WHERE machine_id='device_foreign') AS credentials FROM device_requests WHERE machine_id='device_foreign'").get()).toEqual({ decision: null, credentials: 0 });
      // A claim that lands between an approval and its redemption is refused at the redemption.
      const raced = await r.start('device_raced');
      expect((await r.decide(raced.user_code)).status).toBe(200);
      r.e.sqlite.run(`INSERT INTO machine_claims (machine_id,member_id,claimed_at) VALUES ('device_raced','${OWNER}',${NOW})`);
      expect(await r.poll(raced.device_code)).toEqual({ error: 'identity_claimed' });
    } finally { r.e.sqlite.close(); }
  });

  it('approval rechecks live authority wherever an admin demotion or member revocation lands, and never grants authority the approver lost', async () => {
    for (const demoted of [false, true]) {
      await decisionAtEveryPoint('approve', demoted ? '770003' : '770001', (r) => {
        if (demoted) r.e.sqlite.run(`UPDATE members SET role = 'member' WHERE id = '${ADMIN}'`);
        else r.e.sqlite.run(`UPDATE members SET revoked_at = ${NOW} WHERE id = '${MEMBER}'`);
      }, async ({ at, r, start, status, decided }) => {
        const label = { at, demoted };
        if (decided) { expect({ ...label, status }).toEqual({ ...label, status: 200 }); return; }
        if (status === 200) {
          // Demoted before the approval read its authority: the device joins with the authority the approver still holds.
          expect({ ...label, joined: await r.poll(start.device_code) }).toEqual({ ...label, joined: expect.objectContaining({ joined: true, memberId: ADMIN, role: 'member' }) });
          return;
        }
        expect({ ...label, status, refused: status >= 400 && status < 500 }).toEqual({ ...label, status, refused: true });
        expect({ ...label, decision: r.e.sqlite.query('SELECT decision FROM device_requests').get() }).toEqual({ ...label, decision: { decision: null } });
        expect({ ...label, poll: await r.poll(start.device_code) }).toEqual({ ...label, poll: { error: 'authorization_pending' } });
        expect({ ...label, authority: await r.e.serverEnv.db.prepare('SELECT id FROM enrollment_authorities WHERE key_hash = ?').bind(await sha256Hex(MYCO_TOKENS.device.digestInput(start.device_code))).first() })
          .toEqual({ ...label, authority: null });
      });
    }
  });
  it('caps concurrent pending starts per trusted source before insert and applies a tighter start window', async () => {
    const r = rig();
    try {
      const replies = await Promise.all(Array.from({ length: 6 }, (_, i) => r.post('/auth/device/start', { machineId: `cap_${i}`, machineName: 'Laptop', os: 'linux' })));
      expect(replies.filter(reply => reply.status === 200)).toHaveLength(5);
      expect(replies.filter(reply => reply.status === 429)).toHaveLength(1);
      expect(r.e.sqlite.query('SELECT COUNT(*) AS n FROM device_requests').get()).toEqual({ n: 5 });
      r.source('192.0.2.20');
      for (let i = 0; i < 10; i++) {
        const started = await r.start();
        expect(typeof started.user_code).toBe('string');
        expect((await r.decide(started.user_code, 'deny')).status).toBe(200);
      }
      expect((await r.post('/auth/device/start', { machineId: 'too_many', machineName: 'Laptop', os: 'linux' })).status).toBe(429);
      r.advance(60000);
      expect(typeof (await r.start()).user_code).toBe('string');
    } finally { r.e.sqlite.close(); }
  });

  it('reclaims all expired undecided requests in bounded batches and preserves durable approval and denial audits', async () => {
    const r = rig();
    try {
      const approved = await r.start();
      const denied = await r.start();
      expect((await r.decide(approved.user_code)).status).toBe(200);
      expect((await r.decide(denied.user_code, 'deny')).status).toBe(200);
      const pending = await r.start();
      for (let i = 0; i < 4; i++) await r.start();
      r.advance(DEVICE_TTL_MS);
      await reclaimFinishedAuthorities(r.env.db, r.now(), 2);
      expect(r.e.sqlite.query('SELECT COUNT(*) AS n FROM device_requests WHERE decision IS NULL').get()).toEqual({ n: 3 });
      await reclaimFinishedAuthorities(r.env.db, r.now(), 100);
      expect(r.e.sqlite.query('SELECT COUNT(*) AS n FROM device_requests WHERE decision IS NULL').get()).toEqual({ n: 0 });
      expect(r.e.sqlite.query('SELECT COUNT(*) AS n FROM device_requests').get()).toEqual({ n: 2 });
      expect(await r.poll(pending.device_code)).toEqual({ error: 'invalid_grant' });
      const audit = r.e.sqlite.query('SELECT * FROM device_decision_audit ORDER BY decision').all();
      expect(audit).toHaveLength(2);
      expect(audit[0]).toMatchObject({ member_id: MEMBER, decision: 'approved', source_hash: await sha256Hex('192.0.2.10') });
      expect(audit[1]).toMatchObject({ member_id: MEMBER, decision: 'denied' });
      expect(JSON.stringify(audit)).not.toContain(approved.device_code);
      expect(JSON.stringify(audit)).not.toContain(approved.user_code);
      expect(JSON.stringify(audit)).not.toContain('192.0.2.10');
      expect(() => r.e.sqlite.run("UPDATE device_decision_audit SET decision = 'denied'")).toThrow('immutable');
      r.advance(ENROLLMENT_RETENTION_MS);
      await reclaimFinishedAuthorities(r.env.db, r.now(), 100);
      expect(r.e.sqlite.query('SELECT COUNT(*) AS n FROM device_requests').get()).toEqual({ n: 0 });
      expect(r.e.sqlite.query('SELECT * FROM device_decision_audit ORDER BY decision').all()).toEqual(audit);
    } finally { r.e.sqlite.close(); }
  });

  it('rejects metadata controls, bidi, formatting and nonprintable characters before storing rows', async () => {
    const r = rig();
    try {
      for (const invalid of ['control\u0001', 'bidi\u202e', 'format\u200b', 'line\u2028', 'private\ue000']) {
        for (const field of ['machineName', 'os']) {
          expect((await r.post('/auth/device/start', { machineId: 'metadata', machineName: 'Laptop', os: 'linux', [field]: invalid })).status).toBe(400);
        }
      }
      expect(r.e.sqlite.query('SELECT COUNT(*) AS n FROM device_requests').get()).toEqual({ n: 0 });
      expect((await r.post('/auth/device/start', { machineId: 'metadata', machineName: 'Café 💻', os: 'macOS' })).status).toBe(200);
    } finally { r.e.sqlite.close(); }
  });

  it('preview reports the trusted approver IP, age and an existing machine claim', async () => {
    const r = rig();
    try {
      const start = await r.start('already_mine');
      r.e.sqlite.run(`INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES ('already_mine','${MEMBER}',${NOW})`);
      r.advance(42000);
      r.source('192.0.2.20');
      expect(await json(await r.decide(start.user_code, 'preview'))).toMatchObject({ ip: '192.0.2.10', approverIp: '192.0.2.20', ageSeconds: 42, alreadyYours: true });
      expect((await r.decide(start.user_code, 'deny')).status).toBe(200);
      expect((await r.decide(start.user_code, 'preview')).status).toBe(409);
    } finally { r.e.sqlite.close(); }
  });

  it('a failed audit write rolls approval and denial back with the decision', async () => {
    for (const decision of ['approve', 'deny'] as const) {
      const r = rig();
      try {
        const start = await r.start();
        const audit = failingStatement(r.env.db, 'device.decisionAudit');
        r.env.db = audit.store;
        expect((await r.decide(start.user_code, decision)).status).toBe(503);
        expect(audit.failures()).toBe(1);
        expect(r.e.sqlite.query('SELECT decision FROM device_requests').get()).toEqual({ decision: null });
        expect(r.e.sqlite.query('SELECT COUNT(*) AS n FROM device_decision_audit').get()).toEqual({ n: 0 });
        expect(r.e.sqlite.query('SELECT COUNT(*) AS n FROM enrollment_authorities').get()).toEqual({ n: 0 });
      } finally { r.e.sqlite.close(); }
    }
  });

  for (const decision of ['approve', 'deny'] as const) it(`a ${decision} that loses its authority as it is stored answers 409 and records nothing, and the next one leaves one receipt`, async () => {
    const r = rig();
    try {
      const start = await r.start(), db = r.env.db;
      const stored = () => r.e.sqlite.query('SELECT (SELECT COUNT(*) FROM device_requests WHERE decision IS NOT NULL) AS decided, (SELECT COUNT(*) FROM device_decision_audit) AS receipts, (SELECT COUNT(*) FROM enrollment_authorities) AS invitations').get();
      const lost = changingAtStatement(db, 'device.decide', () => r.e.sqlite.run(`UPDATE deployment_ownership SET member_id = '${ADMIN}', revision = revision + 1 WHERE id = 1`));
      r.env.db = lost.store;
      expect((await r.decide(start.user_code, decision)).status).toBe(409);
      expect({ landed: lost.landed(), stored: stored() }).toEqual({ landed: true, stored: { decided: 0, receipts: 0, invitations: 0 } });
      r.env.db = db;
      expect([(await r.decide(start.user_code, decision)).status, (await r.decide(start.user_code, decision)).status]).toEqual([200, 409]);
      expect(stored()).toEqual({ decided: 1, receipts: 1, invitations: decision === 'approve' ? 1 : 0 });
    } finally { r.e.sqlite.close(); }
  });

  it('denial rechecks live member authority wherever a revocation lands', async () => {
    await decisionAtEveryPoint('deny', '770001', (r) => r.e.sqlite.run(`UPDATE members SET revoked_at = ${NOW} WHERE id = '${MEMBER}'`), async ({ at, r, status, decided }) => {
      if (decided) { expect({ at, status }).toEqual({ at, status: 200 }); return; }
      expect({ at, status, refused: status >= 400 && status < 500 }).toEqual({ at, status, refused: true });
      expect({ at, decision: r.e.sqlite.query('SELECT decision FROM device_requests').get() }).toEqual({ at, decision: { decision: null } });
      expect({ at, audit: r.e.sqlite.query('SELECT COUNT(*) AS n FROM device_decision_audit').get() }).toEqual({ at, audit: { n: 0 } });
    });
  });

});
