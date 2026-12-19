import { describe, expect, it } from 'bun:test';
import { lastActivityAt } from '@myco-server-worker/core/activity.js';
import { changeMemberRole } from '@myco-server-worker/db/identity/ownership.js';
import { projectKey, admittedProjects, admittedStore, authorizeOperation, credentialResourceOf, deploymentIdentity, memberSubject, unrestrictedAdmission, type AuthorizationDeclaration } from '@myco-server-worker/auth/authorization.js';
import { issueExternalGrant } from '@myco-server-worker/auth/grants.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import type { SessionOperation } from '@myco-server-worker/auth/operation-handler.js';
import { authorizeHttp, httpPolicy } from '@myco-server-worker/auth/http-authorization.js';
import { authorizeTool } from '@myco-server-worker/auth/mcp-authorization.js';
import { handleRevokeCredential } from '@myco-server-worker/api/access.js';
import { handleRenameProject } from '@myco-server-worker/api/projects.js';
import { handleSetStorageCleanup } from '@myco-server-worker/api/storage-cleanup.js';
import { MemberWriteRefused } from '@myco-server-worker/auth/member-write-refusal.js';
import { changingAtStatement } from './helpers/store-faults.js';
import { issueMemberToken } from './helpers/member-token.js';
import { readAuthorization } from '@myco-server-worker/db/auth/authorization.js';
import type { PreparedStatement, RelationalStore } from '@myco-server-worker/core/adapters.js';
import { TOOL_REGISTRY } from '@myco-server-worker/mcp/registry.js';
import { asCaller } from './helpers/capture.js';
import { withDocumentStores } from './helpers/document-stores.js';
import { askedBy, asOwnerPost, asOwnerPatch, asOwner, LINKED_SUB, MEMBER_SUB, OWNER_ENV } from './helpers/owner.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { ROUTES } from '@myco-server-worker/routes.js';
import { recordDispatch } from '@myco-server-worker/db/runs/claim.js';
import { getRun } from '@myco-server-worker/db/runs/lifecycle.js';
import { HARNESS_MEMBER_ID, PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { commit } from '@myco-server-worker/db/index.js';
import { membershipChange } from '@myco-server-worker/db/identity/project-memberships.js';
import { memberPost, memoryBlobStore, noOutboundFetch, recordingLimiter, sqliteEnv } from './helpers/fixtures.js';

const NOW = 1_800_000_000_000;

/** Interleave a second writer after the first batch that exposes the requested state. */
function afterFirstRead(db: RelationalStore, change: (store: RelationalStore) => Promise<unknown>,
  ready: (store: RelationalStore) => Promise<boolean> = async () => true): RelationalStore {
  let fired = false;
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property !== 'batch') return Reflect.get(target, property, receiver);
      return async (statements: PreparedStatement[]) => {
        const results = await target.batch(statements);
        if (!fired && await ready(target)) { fired = true; await change(target); }
        return results;
      };
    },
  });
}

async function people() {
  const fixture = sqliteEnv();
  await ensureMember(fixture.db, 'mem_owner', 1, 'admin');
  await ensureMember(fixture.db, 'mem_ada', 2, 'admin');
  await ensureMember(fixture.db, 'mem_lin', 3, 'member');
  await fixture.db.prepare("UPDATE members SET github_id = 'gh_' || id WHERE id IN ('mem_owner','mem_ada')").run();
  await fixture.db.prepare("UPDATE deployment_ownership SET member_id='mem_owner',revision=revision+1 WHERE id=1").run();
  return fixture;
}

const live = async (db: RelationalStore, tokenId: string) => (await db.prepare('SELECT revoked_at AS revoked FROM member_credentials WHERE id = ?').bind(tokenId).first<{ revoked: number | null }>())?.revoked === null;

describe('the request authorization snapshot', () => {
  it('answers identity, subject, owner and resource together', async () => {
    const { db } = await people();
    const token = await issueMemberToken(db, { memberId: 'mem_lin', machineId: 'machine_1' }, NOW);
    const snapshot = await readAuthorization(db, { subjectMember: 'mem_lin', targetMember: 'mem_owner', ownership: true, credential: token.tokenId, selection: { ids: ['proj_1'] }, liveCredential: { tokenId: token.tokenId, memberId: 'mem_lin', now: NOW } });
    expect(snapshot.deploymentId).toBe(await deploymentIdentity(db));
    expect(snapshot.subjectMember).toMatchObject({ id: 'mem_lin', role: 'member', owner: 'mem_owner' });
    expect(snapshot.targetMember?.id).toBe('mem_owner');
    expect(snapshot.ownership).toEqual({ memberId: 'mem_owner' });
    expect(snapshot.credential).toEqual({ member_id: 'mem_lin', owner: 'mem_owner' });
    expect(snapshot.credentialLive).toBe(true);
  });

  it('returns immutable evidence for the admitted Project and no evidence for a miss', async () => {
    const { db } = await people();
    const read = (projectId: string) => authorizeOperation(db, httpPolicy({ kind: 'path' }, 'processed', 'read', 'project'),
      { kind: 'member', memberId: 'mem_lin' }, { params: { projectId } }, NOW);
    const admitted = await read('proj_1');
    if (admitted.kind !== 'authorized' || admitted.scope.kind !== 'one') throw new Error('expected a Project');
    expect(admitted.scope.project).toMatchObject({ projectId: 'proj_1', startRevision: null });
    expect(Object.isFrozen(admitted.scope.project)).toBe(true);
    const copy = { ...admitted.scope } as typeof admitted.scope;
    expect(() => projectKey(copy)).toThrow('Expected an admitted Project');
    expect(await read('absent')).toEqual({ kind: 'refused', code: 'no_project', message: 'Project not found' });
  });

  it('hands the whole server only to a signed-in administrator asking about the server', async () => {
    const { db, serverEnv } = await people();
    const { tokenId } = await issueMemberToken(db, { memberId: 'mem_ada', machineId: 'machine_1' }, NOW);
    const server = httpPolicy({ kind: 'server' }, 'settings', 'read', 'deployment'), project = httpPolicy({ kind: 'path' }, 'settings', 'admin', 'project');
    const admit = async (declaration: AuthorizationDeclaration, memberId: string, credential?: string) => {
      const decision = await authorizeOperation(db, declaration, { kind: 'member', memberId, tokenId: credential }, { params: { projectId: 'proj_1' } }, NOW);
      if (decision.kind !== 'authorized') throw new Error(decision.code);
      return () => unrestrictedAdmission(decision);
    };
    expect((await admit(server, 'mem_ada'))()).toBe('mem_ada');
    for (const refused of [await admit(server, 'mem_lin'), await admit(project, 'mem_ada'), await admit(server, 'mem_ada', tokenId)])
      expect(refused).toThrow('Expected an administrator admission over the whole server');
    expect((await askedBy(handleSetStorageCleanup, serverEnv, { now: NOW, memberId: 'mem_ada', body: { paused: true } })).status).toBe(200);
  });

  it('serves no administrator operation over the server to an administrator\'s credential', async () => {
    const { db, sqlite, serverEnv } = await people();
    sqlite.run("INSERT INTO runners(id,name,created_at) VALUES ('rn_1','one',1)");
    sqlite.run("INSERT INTO telemetry_keys(id,key_hash,label,created_by,created_at,ttl_days,expires_at) VALUES ('tk_1','h','one','mem_ada',1,90,?)", [NOW * 2]);
    const { tokenId } = await issueMemberToken(db, { memberId: 'mem_ada', machineId: 'machine_1' }, NOW);
    const stored = sqlite.serialize(), served: string[] = [];
    for (const route of ROUTES) {
      if (route.auth !== 'session' || route.handler.declaration.action !== 'admin') continue;
      const { source } = route.handler.declaration;
      if (source.kind !== 'server' && source.kind !== 'oneOrServer' && !(source.kind === 'path' && source.parameter === 'keyId')) continue;
      const params = { runnerId: 'rn_1', keyId: 'tk_1', memberId: 'mem_lin', leaf: 'agent.scheduled_tasks_enabled', name: 'openai' };
      const answer = await askedBy(route.handler as SessionOperation, serverEnv, { now: NOW, memberId: 'mem_ada', tokenId, params }).catch((error: Error) => error);
      if (!(answer instanceof Error) || !/^Expected an? (administrator|session|dashboard) admission/.test(answer.message)) served.push(`${route.method} ${route.path}`);
    }
    expect(served).toEqual([]);
    expect(sqlite.serialize().equals(stored)).toBe(true);
  });

  it('writes to the admitted Project whatever the request names, and refuses a copied decision or one from before a demotion', async () => {
    const { db, serverEnv: env } = await people();
    const untrusted = { env, now: NOW, origin: 'https://s', params: { projectId: 'proj_2' }, searchParams: new URLSearchParams('project=proj_2'), body: { name: 'fresh', project: 'proj_2' }, form: 'object' as const };
    const admit = async () => {
      const decision = await authorizeOperation(db, handleRenameProject.declaration, { kind: 'member', memberId: 'mem_ada', githubId: 'gh_mem_ada' }, { params: { projectId: 'proj_1' } }, NOW);
      if (decision.kind !== 'authorized') throw new Error(decision.code);
      return decision;
    };
    const rename = (decision: Awaited<ReturnType<typeof admit>>) => handleRenameProject.invoke(decision, untrusted, Date.now);
    const names = async () => (await db.prepare("SELECT name FROM projects WHERE project_id IN ('proj_1','proj_2') ORDER BY project_id").all()).results;
    const before = await names(), stale = await admit();
    const demoted = await changeMemberRole(db, 'mem_owner', 'mem_ada', 'member', '0', NOW);
    await changeMemberRole(db, 'mem_owner', 'mem_ada', 'admin', demoted.roleRevision, NOW + 1);
    await expect(rename(stale)).rejects.toThrow('write authority');
    await expect(rename({ ...await admit() })).rejects.toThrow('Wrong operation admission');
    expect(await names()).toEqual(before);
    expect((await rename(await admit())).status).toBe(200);
    expect(await names()).toEqual([{ name: 'fresh' }, before[1]]);
  });

  it('answers a Project race as a dashboard miss and leaves the old name intact', async () => {
    const { db, env } = await people();
    const server = createServer({ now: Date.now, sourceOf: () => '127.0.0.1', fetchImpl: noOutboundFetch });
    const raced = afterFirstRead(db, store => commit(store, ...membershipChange({
      actorId: 'mem_owner', memberId: 'mem_machine_1', projectId: 'proj_1', via: 'add', revision: 0, now: Date.now(),
    })), async store => (await lastActivityAt(store)) !== null);
    const request = await asOwnerPatch(db, '/api/projects/proj_1', { name: 'stale' });
    const response = await server.handleRequest(request, serverEnvFromBindings({ ...env, ...OWNER_ENV, MYCO_DB: raced }));
    expect([response.status, await response.json()]).toEqual([404, { error: 'not_found' }]);
    expect(await db.prepare("SELECT name FROM projects WHERE project_id='proj_1'").first()).toEqual({ name: 'a' });
  });

  it('cancels a run and retires its credential together, or neither when its requester has moved', async () => {
    const { db, env, sqlite } = await people();
    const now = Date.now(), scope = { projectId: 'proj_1' };
    await ensureMember(db, HARNESS_MEMBER_ID, now, 'member', 'harness');
    const { tokenId } = await issueMemberToken(db, { memberId: HARNESS_MEMBER_ID, machineId: 'machine_1' }, now);
    sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','Myco','built-in',1,0)");
    await recordDispatch(db, scope, { id: 'target', agentId: 'myco-agent', task: 'extract-curate', provider: null, model: null,
      runContext: null, startedAt: now, dispatchedBy: tokenId });
    const server = createServer({ now: Date.now, sourceOf: () => '127.0.0.1', fetchImpl: noOutboundFetch });
    const cancel = async (store: RelationalStore) => server.handleRequest(await asOwnerPost(db, '/api/projects/proj_1/runs/target/cancel'),
      serverEnvFromBindings({ ...env, ...OWNER_ENV, MYCO_DB: store }));
    const moved = changingAtStatement(db, 'runs.cancel', () => sqlite.run(
      "UPDATE agent_runs SET dispatch_spec=? WHERE project_id=? AND id='target'", [JSON.stringify({ actor: 'mem_lin' }), scope.projectId]));
    expect([(await cancel(moved.store)).status, (await getRun(db, scope, 'target'))?.status, await live(db, tokenId)]).toEqual([404, 'pending', true]);

    const raced = afterFirstRead(db, store => commit(store, ...membershipChange({
      actorId: 'mem_owner', memberId: 'mem_machine_1', ...scope, via: 'add', revision: 0, now,
    })), async store => (await getRun(store, scope, 'target'))?.status === 'failed');
    const response = await cancel(raced);
    expect([response.status, (await getRun(db, scope, 'target'))?.status, await live(db, tokenId)]).toEqual([200, 'failed', false]);
    expect(await db.prepare("SELECT membership_revision AS revision FROM members WHERE id='mem_machine_1'").first()).toEqual({ revision: 1 });
  });

  it('carries a dashboard creation id without selecting an existing Project', async () => {
    const { db } = await people();
    const create = ROUTES.find(route => route.method === 'POST' && route.path === '/api/projects');
    const decision = await authorizeOperation(db, create?.authorization, { kind: 'member', memberId: 'mem_ada' },
      { body: { projectId: 'proj_1', name: 'Requested' } }, NOW);
    expect(decision.kind === 'authorized' && decision.scope).toEqual({ kind: 'place', intent: 'dashboardCreate', requestedNewId: 'proj_1' });
  });

  it('refuses without a Deployment identity rather than deciding on none', async () => {
    const { db } = await people();
    await db.prepare("DELETE FROM schema_meta WHERE key='deployment_id'").run();
    await expect(readAuthorization(db, {})).rejects.toThrow('Deployment identity is missing');
  });

  it('keeps an absent member and resource indistinguishable from refused', async () => {
    const { db } = await people();
    expect(await memberSubject(db, 'mem_nobody', 'http')).toMatchObject({ live: false, role: undefined });
    expect(credentialResourceOf(await readAuthorization(db, { credential: 'tok_nobody' }), 'tok_nobody')).toMatchObject({ exists: false, ownerMemberId: undefined });
  });

  it('authorizes an MCP member only while credential and member are both live, on every tool call', async () => {
    const { db, serverEnv } = await people();
    const token = await issueMemberToken(db, { memberId: 'mem_lin', machineId: 'machine_1' }, NOW);
    const ctx = (now: number, tokenId = token.tokenId) => asCaller(serverEnv, { kind: 'member', memberId: 'mem_lin', machineId: 'machine_1', tokenId }, { projectId: 'proj_1', now });
    const list = TOOL_REGISTRY.myco_spores.ops.list.authorization;
    await expect(authorizeTool(ctx(NOW), list, { op: 'list' }, 'myco_spores', 'list')).resolves.toMatchObject({ kind: 'authorized' });
    await expect(authorizeTool(ctx(NOW, 'tok_other'), list, { op: 'list' }, 'myco_spores', 'list')).rejects.toMatchObject({ code: 'unknown_tool' });
    await db.prepare('UPDATE member_credentials SET revoked_at = ? WHERE id = ?').bind(NOW, token.tokenId).run();
    await expect(authorizeTool(ctx(NOW), list, { op: 'list' }, 'myco_spores', 'list')).rejects.toMatchObject({ code: 'unknown_tool' });
  });

  it('decides an HTTP request and returns the live subject it was decided on', async () => {
    const { db, serverEnv } = await people();
    const policy = httpPolicy({ kind: 'server' }, 'member', 'owner', 'member');
    const owner = await authorizeHttp(serverEnv, policy, { kind: 'member', memberId: 'mem_owner' }, { params: { memberId: 'mem_lin' } }, NOW);
    expect(owner).toMatchObject({ kind: 'authorized', subject: { role: 'owner', live: true }, resource: { ownerMemberId: 'mem_lin' } });
    const member = await authorizeHttp(serverEnv, policy, { kind: 'member', memberId: 'mem_lin' }, { params: { memberId: 'mem_ada' } }, NOW);
    expect(member).toMatchObject({ kind: 'refused', code: 'not_admin' });
    await db.prepare('UPDATE members SET revoked_at=? WHERE id=?').bind(NOW, 'mem_owner').run();
    const removed = await authorizeHttp(serverEnv, policy, { kind: 'member', memberId: 'mem_owner' }, { params: { memberId: 'mem_lin' } }, NOW);
    expect(removed).toMatchObject({ kind: 'refused', code: 'ended' });
  });
});

describe('a snapshot that goes stale before its write', () => {
  const stop = async (db: RelationalStore, memberId: string, id: string) => {
    const decision = await authorizeOperation(db, handleRevokeCredential.declaration, { kind: 'member', memberId }, { params: { id } }, NOW);
    if (decision.kind !== 'authorized') throw new Error(`refused at admission: ${decision.code}`);
    const answer = await handleRevokeCredential.invoke(decision, { env: {}, origin: 'https://s', now: NOW, params: { id }, searchParams: new URLSearchParams(), body: {}, form: 'object' } as never, () => NOW);
    return answer.json();
  };

  it('refuses a revocation by an actor removed mid-request', async () => {
    const { db } = await people();
    const target = await issueMemberToken(db, { memberId: 'mem_lin', machineId: 'machine_1' }, NOW);
    const stale = afterFirstRead(db, store => store.prepare('UPDATE members SET revoked_at = ?, revoked_by = ? WHERE id = ?').bind(NOW, 'mem_owner', 'mem_ada').run());
    await expect(stop(stale, 'mem_ada', target.tokenId)).rejects.toBeInstanceOf(MemberWriteRefused);
    expect(await live(db, target.tokenId)).toBe(true);
  });

  it('refuses a revocation of the owner\'s credential when ownership moved mid-request', async () => {
    const { db } = await people();
    const owners = await issueMemberToken(db, { memberId: 'mem_ada', machineId: 'machine_1' }, NOW);
    // Ada is not yet the owner when the read answers; the owner's protection arrives before the write.
    const moved = afterFirstRead(db, store => store.prepare("UPDATE deployment_ownership SET member_id='mem_ada',revision=revision+1 WHERE id=1").run());
    await expect(stop(moved, 'mem_owner', owners.tokenId)).rejects.toBeInstanceOf(MemberWriteRefused);
    expect(await live(db, owners.tokenId)).toBe(true);
  });

  it('still applies the revocation when nothing changed', async () => {
    const { db } = await people();
    const target = await issueMemberToken(db, { memberId: 'mem_lin', machineId: 'machine_1' }, NOW);
    expect(await stop(db, 'mem_ada', target.tokenId)).toEqual({ revoked: true, revokedBy: 'mem_ada' });
    expect(await live(db, target.tokenId)).toBe(false);
  });
});

it('admits the same live member and Project through dashboard, wire and tool operations on both stores', async () => {
  await withDocumentStores(async (db, target) => {
    const now = Date.now();
    await ensureMember(db, 'mem_reader', now, 'member');
    await ensureMember(db, 'mem_admin', now, 'admin');
    await db.prepare("UPDATE members SET github_id=? WHERE id='mem_reader'").bind(MEMBER_SUB).run();
    const { token } = await issueMemberToken(db, { memberId: 'mem_reader', machineId: 'machine' }, now);
    const server = createServer({ now: () => now, sourceOf: () => '127.0.0.1', fetchImpl: noOutboundFetch });
    const configured = serverEnvFromBindings({ ...OWNER_ENV, MYCO_DB: db, SOURCE_LIMIT: recordingLimiter(), TOKEN_LIMIT: recordingLimiter(), BUCKET: memoryBlobStore() });
    const env = { ...configured, platform: { ...configured.platform, name: target === 'native' ? 'bun' as const : 'cloudflare' as const } };
    const request = (req: Request) => server.handleRequest(req, env);
    const dashboard = async (path: string) => request(await asOwner(db, path, MEMBER_SUB));
    const post = (path: string, body: unknown, project = 'other') => request(memberPost(token, body, path, { [PROJECT_HEADER]: project }));
    const call = async (name: string, args: object, bearer = token) => {
      const envelope = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
      const response = await request(memberPost(bearer, envelope, '/mcp', { [PROJECT_HEADER]: 'other' }));
      return (await response.json() as any).result.structuredContent.result;
    };
    const saved = await post('/spores/save', { id: 'visible', observationType: 'gotcha', content: 'cobalt', agentLine: 'Check cobalt.' });
    expect(await saved.json()).toMatchObject({ persisted: true });
    await commit(db, ...membershipChange({ actorId: 'mem_admin', memberId: 'mem_reader', projectId: 'project', via: 'add', revision: 0, now }));
    const selected = await authorizeOperation(db, httpPolicy({ kind: 'set', selector: 'namedOrMine' }, 'processed', 'read', 'deployment'),
      { kind: 'member', memberId: 'mem_reader' }, { query: new URLSearchParams('project=other&project=project&project=other') }, now);
    if (selected.kind !== 'authorized' || selected.scope.kind !== 'set') throw new Error('Expected a named set');
    expect(selected.scope.named?.map(row => [row.projectId, row.startRevision])).toEqual([['other', null], ['project', 1]]);
    expect(admittedProjects(selected.scope)).toEqual({ kind: 'named', projectIds: ['other', 'project'] });
    const copy = { ...selected.scope } as typeof selected.scope;
    expect(() => admittedProjects(copy)).toThrow('Expected an admitted Project set');
    const scoped = admittedStore(selected, Date.now);
    const rename = (id: string) => scoped.prepare("UPDATE projects SET name='changed' WHERE project_id=?").bind(id);
    const pair = { actorId: 'mem_admin', memberId: 'mem_reader', projectId: 'project', now };
    await commit(db, ...membershipChange({ ...pair, via: 'remove', revision: 1, startRevision: 1 }));
    await commit(db, ...membershipChange({ ...pair, via: 'add', revision: 2 }));
    await expect(scoped.batch([rename('other'), rename('project')])).rejects.toThrow('Project not found');
    expect((await db.prepare('SELECT name FROM projects ORDER BY name').all()).results).toEqual([{ name: 'other' }, { name: 'project' }]);
    const list = { spores: [{ id: 'visible' }] };
    expect(await (await post('/spores/list', {})).json()).toMatchObject(list);
    expect(await call('myco_spores', { op: 'list' })).toMatchObject(list);
    const hits = { hits: [{ id: 'visible' }] };
    expect(await (await dashboard('/api/projects/other/search?q=cobalt&mode=fts')).json()).toMatchObject(hits);
    expect(await call('myco_search', { project: 'other', query: 'cobalt', mode: 'fts' })).toMatchObject(hits);
    expect((await dashboard('/api/sessions?project=project&project=other')).status).toBe(200);
    for (const path of ['/api/projects/absent/search?q=cobalt', '/api/sessions?project=project&project=absent']) {
      const response = await dashboard(path);
      expect([response.status, await response.json()]).toEqual([404, { error: 'not_found' }]);
    }
    const denied = await post('/spores/save', { id: 'old', channel: 'import', content: 'previous', observationType: 'gotcha' }, 'absent');
    expect(await denied.json()).toMatchObject({ persisted: false, code: 'not_admin' });
    const absent = await post('/spores/list', {}, 'absent');
    expect([absent.status, await absent.json()]).toEqual([200, { persisted: false, code: 'no_project', reason: 'Project not found' }]);
    const missing = { ok: false, code: 'invalid_input', error: 'Project not found' };
    expect(await call('myco_spores', { op: 'list', project: 'absent' })).toEqual(missing);
    expect(await call('myco_spores', { op: 'save', type: 'gotcha', content: 'unaddressed' }))
      .toMatchObject({ ok: false, code: 'invalid_input', error: expect.stringContaining("Missing required argument 'project'") });
    const grant = await issueExternalGrant(db, { projectId: 'other' }, 'review', 'mem_admin', now);
    expect(await call('myco_spores', { op: 'list' }, grant.key)).toMatchObject(list);
    expect(await call('myco_spores', { op: 'list', project: 'project' }, grant.key)).toEqual(missing);
    await db.prepare("UPDATE members SET github_id=? WHERE id='mem_admin'").bind(LINKED_SUB).run();
    const reset = await asOwner(db, '/api/settings/instructions.template', LINKED_SUB);
    reset.headers.set('origin', 'https://s');
    expect((await request(new Request(reset, { method: 'DELETE', body: JSON.stringify({ project_id: 'other' }) }))).status).toBe(400);
  });
}, 120_000);
