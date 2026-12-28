import { createProject } from '@myco-server-worker/db/storage/projects.js';
import { describe, expect, it } from 'bun:test';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { cloudflareSourceOf } from '@myco-server-worker/platform/cloudflare/source.js';
import { GitHubAccessRefused, githubAppProjects } from '@myco-server-worker/core/github-app.js';
import { connectByRemote, GITHUB_REQUESTS_PER_PASS } from '@myco-server-worker/core/github-app-connect.js';
import { projectRepositories, RepositoryConflictError } from '@myco-server-worker/core/repositories.js';
import { memberPost, sqliteEnv } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { asOwner, asOwnerPost, MEMBER_PRINCIPAL, MEMBER_SUB, OWNER_ENV, ownerCookie, PRINCIPAL, seedMemberRoleAccount } from './helpers/owner.js';
import { githubAppChecklist, githubAppHeadline, remoteMatchWords, type GitHubAppSetup } from '@goondocks/myco-shared/github-app-setup';
import { APP_SECRETS, githubFixture, OPERATOR, SOURCE, SOURCE_URL, STRANGER } from './helpers/github-app.js';

const ORIGIN = 'https://myco.example.com';

function rig(options: { key?: boolean } = {}) {
  const fixture = sqliteEnv();
  seedMemberRoleAccount(fixture.sqlite);
  const github = githubFixture();
  /** Runs as GitHub is first asked. */
  let asked: (() => void) | undefined;
  const outbound: typeof github.fetchImpl = (...request) => { asked?.(); asked = undefined; return github.fetchImpl(...request); };
  let now = Date.now();
  const server = createServer({ now: () => ++now, sourceOf: cloudflareSourceOf, fetchImpl: outbound });
  /** Work a response defers, settled by `settled()`. */
  const deferred: Array<Promise<unknown>> = [];
  const env = () => ({ ...serverEnvFromBindings({ ...fixture.env, ...OWNER_ENV, MYCO_ORIGIN: ORIGIN, ...(options.key === false ? {} : APP_SECRETS) } as never,
    { waitUntil: (work) => { deferred.push(work); } }), outbound });
  const call = async (method: string, path: string, body?: unknown) => {
    const request = method === 'GET' ? await asOwner(fixture.db, path) : new Request(await asOwnerPost(fixture.db, path, body ?? {}), { method });
    const response = await server.handleRequest(request, env());
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) as any };
  };
  const asMember = async (method: string, path: string) => (await server.handleRequest(new Request(`https://s${path}`, { method,
    headers: { cookie: await ownerCookie(fixture.db, Date.now(), MEMBER_SUB), 'cf-connecting-ip': '1.2.3.4', origin: 'https://s', 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : '{}' }), env())).status;
  /** The setup facts, and the checklist and headline the dashboard derives from them. */
  const setup = async () => {
    const answer = await call('GET', '/api/github-app');
    const steps = githubAppChecklist(answer.body as GitHubAppSetup, ORIGIN);
    return { ...answer, headline: githubAppHeadline(steps, answer.body as GitHubAppSetup), step: Object.fromEntries(steps.map(step => [step.id, step])) };
  };
  /** The page GitHub returns a person to after installing, opened with no session, as anyone can. */
  const returned = async (query: string) => (await server.handleRequest(new Request(`${ORIGIN}/auth/github-app/installed${query}`, { headers: { 'cf-connecting-ip': '1.2.3.4' } }), env())).text();
  /** A Project created by a machine's join from `remote`, by `member`'s machine, and the deferred work that join started. */
  const join = async (label: string, remote: string, member: { id: string } = PRINCIPAL, meanwhile?: () => void) => {
    asked = meanwhile;
    const machineId = `machine_of_${member.id}`;
    fixture.sqlite.run(`INSERT OR IGNORE INTO machine_claims (machine_id, member_id, claimed_at, label) VALUES (?, ?, 0, 'laptop')`, [machineId, member.id]);
    const token = (await issueMemberToken(fixture.db, { memberId: member.id, machineId }, Date.now())).token;
    const answer = await (await server.handleRequest(memberPost(token, { rootKey: 'b'.repeat(16), label, remote }, '/members/projects/resolve'), env())).json() as { projectId: string };
    await Promise.all(deferred.splice(0));
    return answer.projectId;
  };
  /** Seeds a Project whose machine joined from `remote`, that remote bound by `boundBy` (an administrator unless named). */
  const project = async (projectId: string, name: string, remote: string, boundBy: string | null = PRINCIPAL.id) => {
    await createProject(fixture.db, projectId, name, 1);
    bind(projectId, remote, boundBy);
  };
  const bind = (projectId: string, remote: string, boundBy: string | null = PRINCIPAL.id) =>
    fixture.sqlite.run('INSERT INTO project_remotes (remote, project_id, first_seen_at, bound_by) VALUES (?, ?, 0, ?)', [remote, projectId, boundBy]);
  /** Every pass Settings → Repositories runs as it opens, following each continuation; and the GitHub requests each made. */
  const passes = async () => {
    const connected: unknown[] = [];
    const requests: number[] = [];
    let after: string | null = '';
    while (after !== null) {
      const before = github.state.requests.length;
      const answer = (await call('POST', '/api/github-app/connect', { after })).body as { connected: unknown[]; next: string | null };
      requests.push(github.state.requests.length - before);
      connected.push(...answer.connected);
      after = answer.next;
    }
    return { connected, requests };
  };
  const connection = async (projectId: string) => (await call('GET', `/api/projects/${projectId}/repository`)).body.repository;
  /** A request during which `change` lands as GitHub is first asked. */
  const during = (change: () => void, ...request: Parameters<typeof call>) => { asked = change; return call(...request); };
  return { ...fixture, github, env, call, during, asMember, setup, returned, join, project, bind, passes, connection };
}

const REPOSITORY = '/api/projects/proj_1/repository';
const choose = (installationId: number, revision: string | null = null) => ({ installationId, repositoryId: SOURCE.id, branch: 'main', revision });

describe('a Project repository connected through the Deployment’s GitHub App', () => {

  it('never offers, saves or mints for another account until an admin approves it, and decides ownership by GitHub’s ids, not names', async () => {
    const r = rig();
    const strangerSource = { installationId: STRANGER.installationId, repositoryId: 7770001, branch: 'main', revision: null };
    expect((await r.call('GET', `/api/github-app/installations/${STRANGER.installationId}/repositories`)).body).toMatchObject({ failure: 'account_not_approved' });
    const refused = await r.call('PUT', REPOSITORY, strangerSource);
    expect(refused).toMatchObject({ status: 409, body: { failure: 'account_not_approved', reason: expect.stringContaining('has not approved') } });
    expect(r.github.state.issued).toEqual([]);
    const approved = await r.call('POST', '/api/github-app/accounts', { installationId: STRANGER.installationId });
    expect(approved.body).toMatchObject({ account: { accountId: STRANGER.account.id, login: 'operat0r-org', approvedBy: 'mem_machine_1' }, connected: [] });
    const saved = (await r.call('PUT', REPOSITORY, strangerSource)).body.repository;
    expect((await r.call('DELETE', `/api/github-app/accounts/${STRANGER.account.id}`)).body).toEqual({ withdrawn: true });
    await expect(githubAppProjects(r.env()).withToken(saved, 'checkout', async () => 'used')).rejects.toEqual(new GitHubAccessRefused('account_not_approved'));
    expect(r.github.state.issued).toHaveLength(1);
    // The owner's login under another account id is another account.
    r.github.state.laterInstallations.push({ installationId: 77, account: { id: 7700, login: OPERATOR.account.login, type: 'Organization' } });
    expect((await r.call('GET', '/api/github-app/installations?page=2')).body.installations).toEqual([
      { installationId: 77, account: { id: 7700, login: 'operator-org', type: 'Organization' }, approved: false, owner: false, suspended: false }]);
  });

  it('connects a Project an administrator joined to the repository its remote names, never to a same-named repository of another owner, and says why not', async () => {
    const r = rig();
    await r.project('proj_source', 'source', 'github.com/example/source');
    await r.project('proj_other', 'source-fork', 'github.com/other/source');
    await r.project('proj_elsewhere', 'elsewhere', 'gitlab.com/example/source');
    const remote = async (projectId: string) => (await r.call('GET', `/api/projects/${projectId}/repository/remote`)).body;
    expect(await remote('proj_elsewhere')).toEqual({ match: { state: 'no_github_remote', remotes: ['gitlab.com/example/source'] } });
    expect(await remote('proj_source')).toEqual({ match: { state: 'readable', remote: 'github.com/example/source', installationId: OPERATOR.installationId,
      repositoryId: SOURCE.id, fullName: 'example/source', defaultBranch: 'main', automatic: true } });
    // An administrator demoted or removed as GitHub is asked approves nothing, and connects nothing another one bound.
    r.sqlite.run("INSERT INTO members(id,label,role,created_at) VALUES('mem_other','other','admin',1)");
    r.sqlite.run("UPDATE project_remotes SET bound_by='mem_other'");
    const held = () => [r.sqlite.query('SELECT * FROM github_app_accounts').all(), r.sqlite.query('SELECT * FROM project_repositories').all()];
    for (const change of ["role='member'", 'revoked_at=1']) for (const [path, body] of [['accounts', { installationId: STRANGER.installationId }], ['connect', {}]] as const) {
      expect(await r.during(() => r.sqlite.run(`UPDATE members SET ${change} WHERE id=?`, [PRINCIPAL.id]), 'POST', `/api/github-app/${path}`, body)).toMatchObject({ status: 403, body: { error: 'not_admin' } });
      expect(held()).toEqual([[], []]);
      r.sqlite.run("UPDATE members SET role='admin', revoked_at=NULL WHERE id=?", [PRINCIPAL.id]);
    }
    // A pass starts after the Project it is given. An approval stands when its own pass cannot be asked of GitHub.
    expect((await r.call('POST', '/api/github-app/connect', { after: 'proj_source' })).body).toEqual({ connected: [], next: null });
    expect(await r.call('POST', '/api/github-app/accounts', { installationId: 999 })).toMatchObject({ status: 409, body: { failure: 'installation_unavailable' } });
    r.github.state.appLimitedUntil = Date.now() / 1000 + 60;
    expect((await r.call('POST', '/api/github-app/accounts', { installationId: STRANGER.installationId })).body).toMatchObject({ account: { accountId: STRANGER.account.id }, connected: [], next: null, notConnected: expect.stringContaining('rate limit') });
    r.github.state.appLimitedUntil = null;
    // Approving an account runs a pass, which connects each Project an administrator joined whose remote GitHub reads.
    const approved = await r.call('POST', '/api/github-app/accounts', { installationId: STRANGER.installationId });
    expect(approved.body).toMatchObject({ connected: [{ projectId: 'proj_source', project: 'source', fullName: 'example/source' }], next: null });
    expect(await r.connection('proj_source')).toMatchObject({ url: SOURCE_URL, branch: 'main', updatedBy: 'myco:remote' });
    expect(await remote('proj_source')).toEqual({ match: null });
    // operat0r-org/source is readable now, and is not other/source.
    expect(await remote('proj_other')).toEqual({ match: { state: 'unreadable', remotes: ['github.com/other/source'] } });
    expect((await r.passes()).connected).toEqual([]);
    for (const projectId of ['proj_other', 'proj_elsewhere']) expect(await r.connection(projectId)).toBeNull();
    // An administrator's machine joining from a readable repository's remote creates its Project connected.
    const joined = await r.join('fork', 'ssh://git@ssh.github.com:443/Operat0r-Org/Source.git');
    expect(await r.connection(joined)).toMatchObject({ url: 'https://github.com/operat0r-org/source', updatedBy: 'myco:remote' });
    // One whose remote another administrator binds, or whose own administrator is demoted, as GitHub is asked stays unconnected.
    for (const [index, change] of ["UPDATE project_remotes SET bound_by='mem_other' WHERE remote LIKE '%/late-0'", `UPDATE members SET role='member' WHERE id='${PRINCIPAL.id}'`].entries()) {
      r.github.repositories.get(OPERATOR.installationId)!.push({ id: 4600000 + index, full_name: `example/late-${index}`, default_branch: 'main', private: true });
      const late = await r.join(`late ${index}`, `https://github.com/example/late-${index}`, PRINCIPAL, () => r.sqlite.run(change));
      expect(r.sqlite.query('SELECT COUNT(*) AS n FROM project_repositories WHERE project_id=?').get(late)).toEqual({ n: 0 });
      r.sqlite.run("UPDATE members SET role='admin' WHERE id=?", [PRINCIPAL.id]);
    }
    for (const [method, path] of [['POST', '/api/github-app/connect'], ['GET', '/api/projects/proj_other/repository/remote'], ['POST', '/api/projects/proj_other/repository/remote'], ['GET', '/api/github-app/remote-projects']]) {
      expect(await r.asMember(method!, path!)).toBe(403);
    }
  });

  it('never connects by itself a Project a member who is not an administrator joined, lists it for an administrator to connect, and stops connecting for a demoted administrator', async () => {
    const r = rig();
    const PRIVATE = { id: 4400001, full_name: 'Example/Private', default_branch: 'trunk', private: true };
    r.github.repositories.get(OPERATOR.installationId)!.push(PRIVATE);
    await r.project('proj_member', 'member-source', 'github.com/example/source', MEMBER_PRINCIPAL.id);
    // An administrator's remote GitHub cannot read beside it changes neither: the member's remote still connects nothing and is still listed.
    r.bind('proj_member', 'github.com/example/gone');
    await r.project('proj_unknown', 'unknown-binder', 'github.com/example/private', null);
    // Each trigger: a pass as the page opens or GitHub returns, an approval, and a member's own join.
    expect((await r.passes()).connected).toEqual([]);
    expect((await r.call('POST', '/api/github-app/accounts', { installationId: STRANGER.installationId })).body.connected).toEqual([]);
    const joined = await r.join('member fork', 'https://github.com/operat0r-org/source.git', MEMBER_PRINCIPAL);
    for (const projectId of ['proj_member', 'proj_unknown', joined]) expect(await r.connection(projectId)).toBeNull();
    expect((await r.call('GET', '/api/projects/proj_member/repository/remote')).body.match).toMatchObject({ state: 'readable', fullName: 'example/source', automatic: false });
    const listed = [
      { projectId: 'proj_unknown', name: 'unknown-binder', remote: 'github.com/example/private', boundBy: null },
      { projectId: 'proj_member', name: 'member-source', remote: 'github.com/example/source', boundBy: MEMBER_PRINCIPAL.id },
      { projectId: joined, name: 'member fork', remote: 'github.com/operat0r-org/source', boundBy: MEMBER_PRINCIPAL.id },
    ];
    expect((await r.call('GET', '/api/github-app/remote-projects')).body).toEqual({ next: null, remotes: listed });
    expect((await r.call('GET', `/api/github-app/remote-projects?after=${encodeURIComponent(listed[0]!.remote)}`)).body).toEqual({ next: null, remotes: listed.slice(1) });
    // A hundred remotes fill one answer, and the next starts after the last of them.
    for (let i = 100; i < 199; i += 1) r.bind('proj_member', `github.com/example/p${i}`, MEMBER_PRINCIPAL.id);
    const full = (await r.call('GET', '/api/github-app/remote-projects')).body;
    expect([full.remotes.length, full.next]).toEqual([100, full.remotes.at(-1).remote]);
    expect((await r.call('GET', `/api/github-app/remote-projects?after=${encodeURIComponent(full.next)}`)).body).toMatchObject({ next: null, remotes: listed.slice(1) });
    r.sqlite.run("DELETE FROM project_remotes WHERE remote LIKE 'github.com/example/p1__'");
    // An administrator's Connect saves it as that administrator's choice.
    const connected = await r.call('POST', '/api/projects/proj_unknown/repository/remote', {});
    expect(connected.body).toMatchObject({ match: { state: 'readable', fullName: PRIVATE.full_name }, repository: { url: 'https://github.com/Example/Private', branch: 'trunk', updatedBy: PRINCIPAL.id } });
    expect(remoteMatchWords(connected.body.match)).toStartWith('Its remote names Example/Private, which the App can read.');
    expect((await r.call('GET', '/api/github-app/remote-projects')).body.remotes.map((row: { projectId: string }) => row.projectId)).not.toContain('proj_unknown');
    // A member promoted to administrator causes a connection; demoted before the pass, the same remote causes none.
    const SECOND = { id: 4400002, full_name: 'example/second', default_branch: 'main', private: true };
    r.github.repositories.get(OPERATOR.installationId)!.push(SECOND);
    const role = (value: string) => r.sqlite.run('UPDATE members SET role = ? WHERE id = ?', [value, MEMBER_PRINCIPAL.id]);
    role('admin');
    await r.project('proj_promoted', 'promoted', 'github.com/example/second', MEMBER_PRINCIPAL.id);
    role('member');
    expect((await r.passes()).connected).toEqual([]);
    role('admin');
    expect((await r.passes()).connected).toMatchObject([{ projectId: joined, project: 'member fork', fullName: 'operat0r-org/source' },
      { projectId: 'proj_member', project: 'member-source', fullName: 'example/source' }, { projectId: 'proj_promoted', project: 'promoted', fullName: 'example/second' }]);
  });

  it('finds each remote by its exact name as GitHub answers now: a rename connects under its new name, two readable repositories connect neither, and a pass stops where its GitHub requests run out', async () => {
    const r = rig();
    r.github.state.renamed.set('example/old-source', SOURCE.id);
    await r.project('proj_renamed', 'renamed', 'github.com/example/old-source');
    const remote = (await r.call('GET', '/api/projects/proj_renamed/repository/remote')).body.match;
    expect(remote).toMatchObject({ state: 'readable', remote: 'github.com/example/old-source', fullName: 'example/source', automatic: true });
    expect(remoteMatchWords(remote)).toBe('Its remote names example/old-source, which GitHub now calls example/source, which the App can read.');
    expect((await r.passes()).connected).toEqual([{ projectId: 'proj_renamed', project: 'renamed', fullName: 'example/source', remote: 'github.com/example/old-source' }]);
    expect(await r.connection('proj_renamed')).toMatchObject({ url: SOURCE_URL });
    // Two remotes naming two readable repositories: neither is chosen.
    await r.call('POST', '/api/github-app/accounts', { installationId: STRANGER.installationId });
    const OWN = { id: 4400003, full_name: 'example/two', default_branch: 'main', private: true };
    r.github.repositories.get(OPERATOR.installationId)!.push(OWN);
    await r.project('proj_two', 'two', 'github.com/example/two');
    r.bind('proj_two', 'github.com/operat0r-org/source');
    expect((await r.call('GET', '/api/projects/proj_two/repository/remote')).body.match).toEqual({ state: 'ambiguous', fullNames: ['example/two', 'operat0r-org/source'] });
    expect((await r.passes()).connected).toEqual([]);
    expect(await r.connection('proj_two')).toBeNull();
    // Many Projects: each pass stays within its GitHub requests and names where the next begins, and none is left behind.
    const many = Array.from({ length: 8 }, (_, index) => ({ id: 4500000 + index, full_name: `example/many-${index}`, default_branch: 'main', private: true }));
    r.github.repositories.get(OPERATOR.installationId)!.push(...many);
    for (const [index, repository] of many.entries()) await r.project(`proj_many_${index}`, `many ${index}`, `github.com/${repository.full_name}`);
    const run = await r.passes();
    expect(run.connected).toHaveLength(many.length);
    expect(run.requests.length).toBeGreaterThan(2);
    for (const used of run.requests) expect(used).toBeLessThanOrEqual(GITHUB_REQUESTS_PER_PASS);
    // A repository name a URL parser would rewrite into another path is never asked of GitHub.
    await r.project('proj_dots', 'dots', 'github.com/example/..');
    const asked = r.github.state.requests.length;
    expect((await r.call('GET', '/api/projects/proj_dots/repository/remote')).body.match).toEqual({ state: 'no_github_remote', remotes: ['github.com/example/..'] });
    expect(r.github.state.requests.length).toBe(asked);
    // A remote bound while GitHub was being asked: the write decided on the remotes read before it is refused, and the next pass decides again.
    const RACED = { id: 4400004, full_name: 'example/raced', default_branch: 'main', private: true };
    r.github.repositories.get(OPERATOR.installationId)!.push(RACED);
    await r.project('proj_raced', 'raced', 'github.com/example/raced');
    r.bind('proj_raced', 'github.com/example/later');
    const write = { installationId: OPERATOR.installationId, repositoryId: RACED.id, branch: 'main', revision: null, fullName: 'example/raced' };
    await expect(projectRepositories(r.env()).saveByRemote('proj_raced', 'github.com/example/raced', ['github.com/example/raced'], write, Date.now())).rejects.toBeInstanceOf(RepositoryConflictError);
    expect(await r.connection('proj_raced')).toBeNull();
    expect((await r.passes()).connected).toMatchObject([{ projectId: 'proj_raced', fullName: 'example/raced' }]);
  });

  it('leaves a Project a person disconnected unconnected through every automatic pass, until a person connects it', async () => {
    const r = rig();
    await r.project('proj_source', 'source', 'github.com/example/source');
    expect((await r.call('POST', '/api/github-app/connect', {})).body.connected).toMatchObject([{ projectId: 'proj_source', project: 'source', fullName: 'example/source' }]);
    const disconnect = async () => expect((await r.call('DELETE', '/api/projects/proj_source/repository', { revision: (await r.connection('proj_source')).revision })).status).toBe(200);
    await disconnect();
    expect((await r.call('GET', '/api/projects/proj_source/repository')).body).toMatchObject({ repository: null, disconnected: { at: expect.any(Number), by: PRINCIPAL.id } });
    // Approving another account, the dashboard's pass on a return from GitHub, and the pass for one Project all leave it.
    expect((await r.call('POST', '/api/github-app/accounts', { installationId: STRANGER.installationId })).body.connected).toEqual([]);
    expect((await r.call('POST', '/api/github-app/connect', {})).body).toEqual({ connected: [], next: null });
    expect(await connectByRemote(r.env(), Date.now(), { projectId: 'proj_source' })).toEqual({ connected: [], next: null });
    expect(await r.connection('proj_source')).toBeNull();
    // The readable repository is still offered to a person, whose connection clears the disconnect.
    expect((await r.call('GET', '/api/projects/proj_source/repository/remote')).body.match).toMatchObject({ state: 'readable', fullName: 'example/source' });
    expect((await r.call('PUT', '/api/projects/proj_source/repository', choose(OPERATOR.installationId))).status).toBe(200);
    expect((await r.call('GET', '/api/projects/proj_source/repository')).body).toMatchObject({ repository: { updatedBy: PRINCIPAL.id }, disconnected: null });
  });
});
