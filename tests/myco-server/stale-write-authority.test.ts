import { describe, expect, it } from 'bun:test';
import { authorizeOperation, admittedStore } from '@myco-server-worker/auth/authorization.js';
import { httpPolicy } from '@myco-server-worker/auth/http-authorization.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { issueExternalGrant } from '@myco-server-worker/auth/grants.js';
import { MEMBER_TOKEN_TTL_MS } from '@myco-server-worker/auth/tokens.js';
import { issueMemberToken } from './helpers/member-token.js';
import worker from '@myco-server-worker/index.js';
import { callTool } from '@myco-server-worker/mcp/server.js';
import type { PreparedStatement } from '@myco-server-worker/core/adapters.js';
import { MAX_PROJECTS, PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { asCaller } from './helpers/capture.js';
import { envelope, memberPost, sqliteEnv, uuid } from './helpers/fixtures.js';
import { sweepChange } from './helpers/store-faults.js';
import { asOwnerPatch, OWNER_ENV, ownerCookie } from './helpers/owner.js';

const NOW = Date.now();
const MEMBER = 'mem_machine_2';
const MEMBER_MACHINE = 'machine_2';
const SAVE = { op: 'save', project: 'proj_1', type: 'gotcha', content: 'a write this principal no longer holds', agent_line: 'When probing, keep the evidence.' };
const AUTHORIZATION_READ = /FROM members m LEFT JOIN deployment_ownership o|FROM member_credentials c JOIN members m ON m\.id=c\.member_id|FROM external_grants WHERE id=\?1 AND revoked_at IS NULL/;

/** A Deployment whose store runs `change` immediately after the request's authorization read answers. */
function rig() {
  const state: { saw: boolean; change?: (fixture: ReturnType<typeof sqliteEnv>) => void; fired: boolean } = { saw: false, fired: false };
  const fixture = sqliteEnv({ onSql: sql => { if (AUTHORIZATION_READ.test(sql)) state.saw = true; } });
  const raw = fixture.env.MYCO_DB;
  fixture.env.MYCO_DB = new Proxy(raw, {
    get(target, property, receiver) {
      if (property !== 'batch') return Reflect.get(target, property, receiver);
      return async (statements: PreparedStatement[]) => {
        const results = await target.batch(statements);
        if (state.saw && state.change !== undefined && !state.fired) { state.fired = true; state.change(fixture); }
        return results;
      };
    },
  });
  return { fixture, state };
}
type Rig = ReturnType<typeof rig>;
const stored = ({ fixture }: Rig) => ['spores', 'plans', 'events', 'session_artifacts'].flatMap(table => fixture.sqlite.query(`SELECT * FROM ${table}`).all());
const spores = ({ fixture }: Rig) => (fixture.sqlite.query('SELECT COUNT(*) AS n FROM spores').get() as { n: number }).n;
const memberToken = ({ fixture }: Rig) => issueMemberToken(fixture.db, { memberId: MEMBER, machineId: MEMBER_MACHINE }, NOW);
const memberCaller = ({ fixture }: Rig, tokenId: string, projectId?: string) => asCaller(fixture.serverEnv, { kind: 'member', memberId: MEMBER, machineId: MEMBER_MACHINE, tokenId }, { projectId, now: NOW });
const grantCaller = ({ fixture }: Rig, grantId: string) => asCaller(fixture.serverEnv, { kind: 'grant', projectId: 'proj_1', grantId }, { now: NOW });

const REVOKE_CREDENTIAL = (id: string) => (f: ReturnType<typeof sqliteEnv>) => { f.sqlite.run('UPDATE member_credentials SET revoked_at = ? WHERE id = ?', [NOW, id]); };
const EXPIRE_CREDENTIAL = (id: string) => (f: ReturnType<typeof sqliteEnv>) => { f.sqlite.run('UPDATE member_credentials SET expires_at = ? WHERE id = ?', [NOW - 1, id]); };
const END_BINDING = (id: string) => (f: ReturnType<typeof sqliteEnv>) => { f.sqlite.run('UPDATE member_credentials SET binding_ended_at = ? WHERE id = ?', [NOW, id]); };
const REMOVE_MEMBER = () => (f: ReturnType<typeof sqliteEnv>) => { f.sqlite.run('UPDATE members SET revoked_at = ? WHERE id = ?', [NOW, MEMBER]); };

describe('a tool write whose authority ended after its authorization', () => {
  for (const [name, change, tool, args] of [['credential revoked', REVOKE_CREDENTIAL, 'myco_spores', SAVE],
    ['credential expired', EXPIRE_CREDENTIAL, 'myco_plans', { op: 'save', project: 'proj_1', session_id: 'held', plan_key: 'k', content: 'c' }],
    ['member removed', REMOVE_MEMBER, 'myco_outcomes', { op: 'report', project: 'proj_1', session_id: 'held', kind: 'tag', artifact_id: 'v1', url: 'https://example.com/v1' }],
    ['credential\'s binding to its Project ended', END_BINDING, 'myco_spores', SAVE]] as const) {
    it(`refuses a member's write when the ${name}, and saves nothing`, async () => {
      const r = rig();
      try {
        const token = await memberToken(r);
        r.fixture.sqlite.run("INSERT INTO sessions (project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at) VALUES ('proj_1','held',?,?,1,1)", [MEMBER_MACHINE, token.tokenId]);
        if (change === END_BINDING) r.fixture.sqlite.run("UPDATE member_credentials SET rotates=0,purpose='sandbox',bound_project_id='proj_1',source_enrollment_id='e' WHERE id=?", [token.tokenId]);
        r.state.change = change(token.tokenId);
        const call = callTool(memberCaller(r, token.tokenId, 'proj_1'), tool, args);
        await expect(call).rejects.toMatchObject({ code: 'tool_call_failed', message: expect.stringContaining('Nothing was saved') });
        expect(r.state.fired).toBe(true);
        expect(stored(r)).toEqual([]);
      } finally { r.fixture.sqlite.close(); }
    });
  }

  it('saves while the member still holds, and asks an administrator whose role was set again meanwhile to repeat an erase, which then erases', async () => {
    const r = rig();
    try {
      r.fixture.sqlite.run("UPDATE members SET role='admin' WHERE id=?", [MEMBER]);
      const { tokenId } = await memberToken(r), caller = memberCaller(r, tokenId, 'proj_1');
      const { id } = (await callTool(caller, 'myco_spores', SAVE)).result as { id: string };
      await callTool(memberCaller(r, tokenId), 'myco_spores', { ...SAVE, content: 'a second write from before a Project is named' });
      expect(spores(r)).toBe(2);
      Object.assign(r.state, { saw: false, change: () => r.fixture.sqlite.run('UPDATE members SET role_revision=role_revision+1 WHERE id=?', [MEMBER]) });
      const erase = () => callTool(caller, 'myco_spores', { op: 'erase', project: 'proj_1', id, expect_revision: 0 });
      await expect(erase()).rejects.toMatchObject({ code: 'tool_call_failed', message: expect.stringContaining('Repeat this call') });
      expect((await erase()).result).toMatchObject({ spore: id, already: false });
    } finally { r.fixture.sqlite.close(); }
  });

  it('judges by the clock at its commit a write that takes time, from a grant and from a member naming the Project in the call', async () => {
    const r = rig();
    try {
      let clock = NOW;
      const server = createServer({ now: () => clock, sourceOf: () => '127.0.0.1', fetchImpl: fetch });
      const grant = await issueExternalGrant(r.fixture.db, { projectId: 'proj_1' }, 'key', 'mem_machine_1', NOW);
      const { project: _project, ...input } = SAVE;
      for (const [credential, args] of [[grant.key, input], [(await memberToken(r)).token, SAVE]] as const) {
        Object.assign(r.state, { saw: false, fired: false, change: () => { clock = NOW + 365 * 86_400_000; } });
        clock = NOW;
        const response = await server.handleRequest(memberPost(credential, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_spores', arguments: args } }, '/mcp', { [PROJECT_HEADER]: '' }), r.fixture.serverEnv);
        expect(await response.json()).toMatchObject({ result: { structuredContent: { result: { ok: false, code: 'tool_call_failed', error: expect.stringContaining('Nothing was saved') } } } });
      }
      expect(spores(r)).toBe(0);
    } finally { r.fixture.sqlite.close(); }
  });

  for (const [name, change] of [
    ['revoked', (id: string) => (f: ReturnType<typeof sqliteEnv>) => { f.sqlite.run('UPDATE external_grants SET revoked_at = ? WHERE id = ?', [NOW, id]); }],
    ["expired by the store's clock, though not by the server's", (id: string) => (f: ReturnType<typeof sqliteEnv>) => { f.sqlite.run('UPDATE external_grants SET expires_at = ? WHERE id = ?', [NOW + 1, id]); }],
    ['moved to another Project', (id: string) => (f: ReturnType<typeof sqliteEnv>) => { f.sqlite.run("UPDATE external_grants SET project_id = 'proj_2' WHERE id = ?", [id]); }],
  ] as const) {
    it(`refuses a grant's write when it is ${name}, and saves nothing`, async () => {
      const r = rig();
      try {
        const grant = await issueExternalGrant(r.fixture.db, { projectId: 'proj_1' }, 'key', 'mem_machine_1', NOW);
        r.state.change = change(grant.id);
        const { project: _project, ...input } = SAVE;
        const call = callTool(grantCaller(r, grant.id), 'myco_spores', input);
        await expect(call).rejects.toMatchObject({ code: 'tool_call_failed', message: expect.stringContaining('access key') });
        expect(r.state.fired).toBe(true);
        expect(spores(r)).toBe(0);
      } finally { r.fixture.sqlite.close(); }
    });
  }
});

describe('a member route whose authority ended after its authorization', () => {
  const save = { id: 'stale-route-spore', observationType: 'gotcha', content: 'a route write this credential no longer holds', agentLine: 'When probing, keep the evidence.' };

  it('answers retryable on the credential routes, saves nothing, and the retry meets the revocation', async () => {
    const r = rig();
    try {
      const token = await memberToken(r);
      r.state.change = REVOKE_CREDENTIAL(token.tokenId);
      const response = await worker.fetch(memberPost(token.token, save, '/spores/save'), r.fixture.env);
      expect(response.status).toBe(503);
      expect(r.state.fired).toBe(true);
      expect(spores(r)).toBe(0);
      expect((await worker.fetch(memberPost(token.token, save, '/spores/save'), r.fixture.env)).status).toBe(401);
    } finally { r.fixture.sqlite.close(); }
  });

  it('imports nothing once its administrator is demoted, not even the agent the record names, and says so when asked again', async () => {
    const r = rig();
    try {
      const { token } = await memberToken(r);
      r.fixture.sqlite.run("UPDATE members SET role='admin' WHERE id=?", [MEMBER]);
      await settingsWriter(r.fixture.db).setLeaf('import.spores_enabled', true, 'mem_machine_1', NOW);
      r.state.change = f => { f.sqlite.run("UPDATE members SET role='member' WHERE id=?", [MEMBER]); };
      const imported = async () => (await worker.fetch(memberPost(token, { ...save, channel: 'import', agentId: 'importing-agent' }, '/spores/save'), r.fixture.env)).json();
      expect([await imported(), await imported()]).toMatchObject([{ persisted: false, code: 'unavailable' }, { persisted: false, code: 'not_admin' }]);
      expect([r.state.fired, spores(r), r.fixture.sqlite.query("SELECT id FROM agents WHERE id='importing-agent'").all()]).toEqual([true, 0, []]);
    } finally { r.fixture.sqlite.close(); }
  });

  it('neither renews nor ends the lineage of a credential another request ended first', async () => {
    for (const path of ['/tokens/refresh', '/members/credential/revoke']) {
      const r = rig();
      try {
        const token = await issueMemberToken(r.fixture.db, { memberId: MEMBER, machineId: MEMBER_MACHINE }, NOW - MEMBER_TOKEN_TTL_MS + 3_600_000);
        r.state.change = REVOKE_CREDENTIAL(token.tokenId);
        expect((await worker.fetch(memberPost(token.token, {}, path), r.fixture.env)).status).toBe(503);
        expect(r.fixture.sqlite.query('SELECT id,revoked_by FROM member_credentials WHERE lineage_root=?').all(token.tokenId)).toEqual([{ id: token.tokenId, revoked_by: null }]);
      } finally { r.fixture.sqlite.close(); }
    }
  });

  it('reads a member neither the setting nor the event of whoever claimed their machine after the authorization', async () => {
    const r = rig();
    try {
      const q = r.fixture.sqlite;
      q.run("UPDATE members SET github_id='770002',role='member' WHERE id=?", [MEMBER]);
      const mine = await memberToken(r);
      const read = async (leaf: string) => {
        q.run('INSERT OR REPLACE INTO machine_claims(machine_id,member_id,claimed_at) VALUES(?,?,1)', [MEMBER_MACHINE, MEMBER]);
        r.state.saw = r.state.fired = false;
        const response = await worker.fetch(new Request(`https://s/api/machines/${MEMBER_MACHINE}/${leaf}`, { headers: { cookie: await ownerCookie(r.fixture.db, NOW, '770002'), 'cf-connecting-ip': '1.2.3.4' } }), { ...r.fixture.env, ...OWNER_ENV });
        return { status: response.status, body: await response.text() };
      };
      const written = (id: string, tokenId: string) => q.run(`INSERT INTO events(project_id,session_id,event_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at)
        VALUES('proj_1','s',?,?,'prompt','cli','{}','h',?,?)`, [id, tokenId, NOW, NOW]);
      q.run("INSERT INTO sessions(project_id,session_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1','s',?,0,0)", [mine.tokenId]);
      written('my_event', mine.tokenId);
      expect([await read('settings'), await read('activity')]).toEqual([{ status: 200, body: expect.stringContaining('capture.plan_dirs') }, { status: 200, body: expect.stringContaining('my_event') }]);
      const theirs = await issueMemberToken(r.fixture.db, { memberId: 'mem_machine_1', machineId: MEMBER_MACHINE }, NOW);
      let moved = 0;
      r.state.change = f => {
        f.sqlite.run("UPDATE machine_claims SET member_id='mem_machine_1' WHERE machine_id=?", [MEMBER_MACHINE]);
        f.sqlite.run("INSERT OR REPLACE INTO machine_settings(machine_id,leaf,value,updated_at,updated_by) VALUES(?,'capture.plan_dirs','[\"their/plans\"]',1,'mem_machine_1')", [MEMBER_MACHINE]);
        written(`their_event_${++moved}`, theirs.tokenId);
      };
      const settings = await read('settings');
      expect([settings.status, settings.body.includes('their/plans'), r.state.fired]).toEqual([403, false, true]);
      expect([await read('activity'), r.state.fired]).toEqual([{ status: 200, body: '{"rows":[],"cursor":null}' }, true]);
    } finally { r.fixture.sqlite.close(); }
  });

  it('refuses to set a machine that another member claimed after the authorization', async () => {
    const r = rig();
    try {
      r.fixture.sqlite.run("INSERT OR REPLACE INTO machine_claims(machine_id,member_id,claimed_at) VALUES('machine_1','mem_machine_1',1)");
      r.state.change = f => { f.sqlite.run("UPDATE machine_claims SET member_id=? WHERE machine_id='machine_1'", [MEMBER]); };
      const response = await worker.fetch(new Request('https://s/api/machines/machine_1/settings/capture.plan_dirs', { method: 'PUT', body: '{"value":["docs/plans"]}',
        headers: { cookie: await ownerCookie(r.fixture.db, NOW), origin: 'https://s', 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' } }), { ...r.fixture.env, ...OWNER_ENV });
      expect([response.status, r.fixture.sqlite.query('SELECT COUNT(*) AS n FROM machine_settings').get()]).toEqual([403, { n: 0 }]);
    } finally { r.fixture.sqlite.close(); }
  });

  for (const [name, remote, body, change, status] of [
    ['another Project took its remote', 'github.com/acme/kept', { projectId: 'proj_1' }, "INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('github.com/acme/kept','proj_2',1)", 409],
    ['another member claimed its machine', 'github.com/acme/kept', { projectId: 'proj_1' }, `UPDATE machine_claims SET member_id='mem_machine_1' WHERE machine_id='${MEMBER_MACHINE}'`, 404],
    ['creating its Project was turned off', null, {}, "INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('capture.auto_create_projects','false',1,'mem_machine_1')", 409],
    ['its machine was told to join another', null, null, `UPDATE machine_settings SET value='{"aaaaaaaaaaaaaaaa":"proj_2"}'`, 409],
  ] as const) {
    it(`places no repository once ${name} after the authorization, and keeps asking about it`, async () => {
      const r = rig();
      try {
        const q = r.fixture.sqlite, key = 'a'.repeat(16);
        q.run("UPDATE members SET github_id='770002',role='member' WHERE id=?", [MEMBER]);
        const { token } = await memberToken(r);
        q.run('INSERT OR REPLACE INTO machine_claims(machine_id,member_id,claimed_at) VALUES(?,?,1)', [MEMBER_MACHINE, MEMBER]);
        q.run("INSERT INTO uncaptured_roots(machine_id,root_key,member_id,label,remote,reason,held,first_seen_at,last_seen_at) VALUES(?,?,?,'kept',?,'no_remote','held',1,1)", [MEMBER_MACHINE, key, MEMBER, remote]);
        q.run(`INSERT INTO machine_settings(machine_id,leaf,value,updated_at,updated_by) VALUES(?,'capture.connect_roots','{"${key}":""}',1,?)`, [MEMBER_MACHINE, MEMBER]);
        const stored = () => ['projects', 'project_remotes', 'machine_settings', 'uncaptured_roots'].map(table => q.query(`SELECT * FROM ${table}`).all());
        let after: unknown[][] = [];
        r.state.change = f => { f.sqlite.run(change); after = stored(); };
        const response = await worker.fetch(body === null ? memberPost(token, { rootKey: key, label: 'kept' }, '/members/projects/resolve')
          : new Request(`https://s/api/uncaptured/${MEMBER_MACHINE}/${key}/connect`, { method: 'POST', body: JSON.stringify(body),
            headers: { cookie: await ownerCookie(r.fixture.db, NOW, '770002'), origin: 'https://s', 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' } }), { ...r.fixture.env, ...OWNER_ENV });
        expect([r.state.fired, response.status, stored()]).toEqual([true, status, after]);
      } finally { r.fixture.sqlite.close(); }
    });
  }

  for (const [name, path, seed, change, status, code] of [
    ['Project for a credential that was revoked', '/members/projects', '', 'UPDATE member_credentials SET revoked_at=1', 503, 'unavailable'],
    ['Project for a member once creation was turned off', '/members/projects', "UPDATE members SET role='member' WHERE id='mem_machine_2'",
      "INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('capture.auto_create_projects','false',1,'mem_machine_1')", 200, 'auto_create_off'],
    ['link key for an administrator who was demoted', '/members/link-github', 'UPDATE members SET github_id=NULL',
      "UPDATE members SET role='member',role_revision=role_revision+1 WHERE id='mem_machine_2'", 503, 'unavailable'],
    ['link key once another administrator had linked', '/members/link-github', 'UPDATE members SET github_id=NULL',
      "UPDATE members SET github_id='5' WHERE id='mem_machine_3'", 200, 'link_requires_admin'],
  ] as const) {
    it(`creates no ${name} after the authorization`, async () => {
      const r = rig();
      try {
        const { token } = await memberToken(r);
        if (seed) r.fixture.sqlite.run(seed);
        const held = () => r.fixture.sqlite.query('SELECT (SELECT COUNT(*) FROM projects) AS projects,(SELECT COUNT(*) FROM identity_link_authorities) AS keys').get();
        const before = held();
        r.state.change = f => { f.sqlite.run(change); };
        const response = await worker.fetch(memberPost(token, path === '/members/projects' ? { name: 'Stale project' } : {}, path, { 'x-myco-project': 'proj_first_named' }), r.fixture.env);
        expect({ fired: r.state.fired, status: response.status, body: await response.json() }).toMatchObject({ fired: true, status, body: { persisted: false, code } });
        expect(held()).toEqual(before);
      } finally { r.fixture.sqlite.close(); }
    });
  }

  it('answers retryable when the credential ends after the first event of an unseen Project registered it', async () => {
    const r = rig();
    try {
      const { token, tokenId } = await memberToken(r);
      const held = () => (r.fixture.sqlite.query('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
      let sent = 0, registered = false;
      const answers = new Set<number>();
      await sweepChange(r.fixture.env.MYCO_DB, {
        request: store => worker.fetch(memberPost(token, envelope({ eventId: uuid(100 + ++sent) }), '/events', { 'x-myco-project': `proj_unseen_${sent}` }), { ...r.fixture.env, MYCO_DB: store }),
        change: () => {
          registered = r.fixture.sqlite.query('SELECT 1 FROM projects WHERE project_id=?').get(`proj_unseen_${sent}`) !== null;
          REVOKE_CREDENTIAL(tokenId)(r.fixture);
        },
        stored: () => held() > 0,
        undo: () => r.fixture.sqlite.run('UPDATE member_credentials SET revoked_at=NULL'),
        check: (response, { landed, afterStored }) => { if (landed && registered && !afterStored) answers.add(response.status); },
      });
      expect([...answers]).toEqual([503]);
    } finally { r.fixture.sqlite.close(); }
  });

  it('creates the Project a first link names with its key, and neither where the server holds no more Projects', async () => {
    const r = rig();
    try {
      const { token } = await memberToken(r);
      r.fixture.sqlite.run('UPDATE members SET github_id=NULL');
      const link = async (project: string) => {
        const response = await worker.fetch(memberPost(token, {}, '/members/link-github', { 'x-myco-project': project }), r.fixture.env);
        return [response.status, (await response.json() as { persisted: boolean }).persisted, r.fixture.sqlite.query('SELECT name FROM projects WHERE project_id=?').get(project),
          (r.fixture.sqlite.query('SELECT COUNT(*) AS n FROM identity_link_authorities').get() as { n: number }).n];
      };
      expect(await link('proj_first_named')).toEqual([200, true, { name: 'proj_first_named' }, 1]);
      r.fixture.sqlite.run('UPDATE active_project_count SET active=?', [MAX_PROJECTS]);
      expect(await link('proj_one_too_many')).toEqual([503, false, null, 1]);
    } finally { r.fixture.sqlite.close(); }
  });

  it('leaves a Project that took the requested id after the authorization to its creator', async () => {
    const r = rig();
    try {
      r.state.change = f => { f.sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES('proj_wanted','Theirs',1)"); };
      const response = await worker.fetch(new Request('https://s/api/projects', { method: 'POST', body: '{"projectId":"proj_wanted","name":"Mine"}',
        headers: { cookie: await ownerCookie(r.fixture.db, NOW), origin: 'https://s', 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4' } }), { ...r.fixture.env, ...OWNER_ENV });
      expect([response.status, (await response.json() as { reason: string }).reason]).toEqual([400, 'project already exists']);
      expect(r.fixture.sqlite.query("SELECT name FROM projects WHERE project_id='proj_wanted'").get()).toEqual({ name: 'Theirs' });
    } finally { r.fixture.sqlite.close(); }
  });

  it('rechecks credential expiry on a returning write, even if the request clock still reads admission time', async () => {
    const { db, sqlite } = sqliteEnv();
    try {
      const now = Date.now();
      const { tokenId } = await issueMemberToken(db, { memberId: MEMBER, machineId: MEMBER_MACHINE }, now);
      const decision = await authorizeOperation(db, httpPolicy({ kind: 'header', operation: 'existing' }, 'plan', 'edit', 'project'),
        { kind: 'member', memberId: MEMBER, tokenId }, { projectId: 'proj_1' }, now);
      if (decision.kind !== 'authorized') throw new Error(decision.code);
      const scoped = admittedStore(decision, () => now);
      const update = scoped.prepare("UPDATE projects SET name=? WHERE project_id='proj_1' RETURNING name");
      expect(await update.bind('live').first()).toEqual({ name: 'live' });
      await db.prepare('UPDATE member_credentials SET expires_at=? WHERE id=?').bind(Date.now(), tokenId).run();
      await expect(update.bind('expired').first()).rejects.toThrow('token revoked');
      expect(await db.prepare("SELECT name FROM projects WHERE project_id='proj_1'").first()).toEqual({ name: 'live' });
    } finally { sqlite.close(); }
  });

  it('refuses a dashboard member route for a member removed after its authorization', async () => {
    const r = rig();
    try {
      r.fixture.sqlite.run("INSERT OR IGNORE INTO machine_claims(machine_id,member_id,claimed_at) VALUES('machine_1','mem_machine_1',1)");
      r.state.change = f => { f.sqlite.run("UPDATE members SET revoked_at = ? WHERE id = 'mem_machine_1'", [NOW]); };
      const label = () => r.fixture.sqlite.query("SELECT label FROM machine_claims WHERE machine_id = 'machine_1'").get();
      const before = label();
      const response = await worker.fetch(await asOwnerPatch(r.fixture.db, '/api/machines/machine_1', { label: 'renamed' }), { ...r.fixture.env, ...OWNER_ENV });
      expect(response.status).toBe(403);
      expect(r.state.fired).toBe(true);
      expect(label()).toEqual(before);
    } finally { r.fixture.sqlite.close(); }
  });
});
