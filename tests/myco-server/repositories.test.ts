import { createProject } from '@myco-server-worker/db/storage/projects.js';
import { describe, expect, it } from 'bun:test';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { cloudflareSourceOf } from '@myco-server-worker/platform/cloudflare/source.js';
import { GitHubAccessRefused, githubAppProjects } from '@myco-server-worker/core/github-app.js';
import { connectByRemote, GITHUB_REQUESTS_PER_PASS } from '@myco-server-worker/core/github-app-connect.js';
import { projectRepositories, RepositoryConflictError } from '@myco-server-worker/core/repositories.js';
import { backupArtifact, createBackup } from '@myco-server-worker/core/backup.js';
import { restoreArtifact } from './helpers/restore-artifact.js';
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
  it('uses the App owner’s installation with no approval, connects a repository an admin chose, and no token reaches a response or a stored row', async () => {
    const r = rig();
    const listed = await r.call('GET', '/api/github-app/installations');
    expect(listed.body).toMatchObject({ page: 1, more: false, installations: [
      { installationId: OPERATOR.installationId, account: OPERATOR.account, approved: true, owner: true, suspended: false },
      { installationId: STRANGER.installationId, account: STRANGER.account, approved: false, owner: false, suspended: false },
    ] });
    expect(r.sqlite.query('SELECT * FROM github_app_accounts').all()).toEqual([]);
    const choices = `/api/github-app/installations/${OPERATOR.installationId}/repositories`;
    expect((await r.call('GET', choices)).body).toEqual({ repositories: [{ id: SOURCE.id, fullName: 'example/source', defaultBranch: 'main', private: true }], more: false });
    const saved = await r.call('PUT', REPOSITORY, choose(OPERATOR.installationId));
    expect(saved.body.repository).toMatchObject({ url: SOURCE_URL, branch: 'main', repositoryId: SOURCE.id, installationId: OPERATOR.installationId, updatedBy: 'mem_machine_1' });
    expect((await r.call('GET', REPOSITORY)).body).toEqual({ repository: saved.body.repository, disconnected: null, appConfigured: true });
    const listed1 = { projectId: 'proj_1', url: SOURCE_URL, branch: 'main' };
    expect((await r.call('GET', '/api/repositories?limit=1')).body).toEqual({ repositories: [listed1], cursor: null });
    expect((await r.call('GET', '/api/repositories?cursor=proj_0')).body.repositories).toContainEqual(listed1);
    expect((await r.call('GET', '/api/repositories?cursor=proj_1')).body.repositories).not.toContainEqual(listed1);
    expect((await r.call('GET', '/api/repositories?limit=201')).status).toBe(400);
    expect((await r.call('POST', '/api/projects/proj_1/archive')).status).toBe(200);
    expect((await r.call('GET', '/api/repositories')).body.repositories).not.toContainEqual(listed1);
    expect((await r.call('POST', '/api/projects/proj_1/unarchive')).status).toBe(200);
    // Discovery reads metadata only; the save's check reads one repository; both end as soon as they are used.
    expect(r.github.state.issued.map(entry => entry.body)).toEqual([
      { permissions: { metadata: 'read' } },
      { permissions: { contents: 'read', metadata: 'read' }, repository_ids: [SOURCE.id] },
    ]);
    expect(r.github.state.revoked).toEqual(r.github.state.issued.map(entry => entry.token));
    const stored = JSON.stringify([r.sqlite.query('SELECT * FROM project_repositories').all(), r.sqlite.query('SELECT * FROM deployment_secrets').all()]);
    for (const { token } of r.github.state.issued) for (const text of [listed.text, saved.text, stored]) expect(text).not.toContain(token);
    for (const [method, path] of [['GET', '/api/github-app/installations'], ['GET', choices], ['POST', '/api/github-app/accounts'], ['PUT', REPOSITORY], ['GET', REPOSITORY], ['GET', '/api/repositories']]) {
      expect(await r.asMember(method!, path!)).toBe(403);
    }
  });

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

  it('pages installations by number on GitHub’s own origin, and names what to fix in GitHub before any token exists', async () => {
    const r = rig();
    const later = { installationId: 77, account: { id: 7700, login: 'second-page-org', type: 'Organization' as const } };
    r.github.state.laterInstallations.push(later);
    expect((await r.call('GET', '/api/github-app/installations')).body).toMatchObject({ page: 1, more: true });
    expect((await r.call('GET', '/api/github-app/installations?page=2')).body).toMatchObject({ page: 2, more: false, installations: [{ installationId: 77, account: later.account }] });
    expect(r.github.state.requests.filter(line => line.startsWith('GET /app/installations?'))).toEqual(['GET /app/installations?per_page=100&page=1', 'GET /app/installations?per_page=100&page=2']);
    for (const page of ['0', '101']) expect((await r.call('GET', `/api/github-app/installations?page=${page}`)).status).toBe(400);
    await r.call('POST', '/api/github-app/accounts', { installationId: OPERATOR.installationId });
    r.github.state.granted = { metadata: 'read' };
    expect(await r.call('PUT', REPOSITORY, choose(OPERATOR.installationId))).toMatchObject({ status: 409, body: { failure: 'permissions_missing', reason: expect.stringContaining('Approve the App’s requested permissions') } });
    expect(r.github.state.issued).toEqual([]);
    r.github.state.granted = { contents: 'read', pull_requests: 'read', metadata: 'read' };
    r.github.state.mintStatus = 422;
    const refused = await r.call('PUT', REPOSITORY, choose(OPERATOR.installationId));
    expect(refused).toMatchObject({ status: 409, body: { failure: 'access_refused' } });
    expect(refused.text).not.toContain('upstream validation detail');
  });

  it('derives each setup step live, names what remains, and says set up only once a Project reads its repository', async () => {
    const keyless = rig({ key: false });
    const before = await keyless.setup();
    expect(before.body).toMatchObject({ target: 'cloudflare', origin: ORIGIN, key: { state: 'key_absent' }, installations: null, repository: null, app: null });
    expect(before.step.app).toMatchObject({ state: 'todo', commands: [`myco server github-app --target cloudflare --url ${ORIGIN} --private-key-file <downloaded.pem>`] });
    expect(before.step.installed).toMatchObject({ state: 'waiting', detail: ['Possible once this server holds the App’s key.'], links: [] });
    expect(before.step.connected).toMatchObject({ state: 'waiting', detail: ['Possible once the App is installed.'] });
    expect(before.headline).toBe('Repository access is not set up yet: 3 of 3 steps remain. Next: This server holds sign-in for the App but not its private key.');

    const r = rig();
    const installed = await r.setup();
    expect(installed.step.app.state).toBe('done');
    expect(installed.step.installed).toMatchObject({ state: 'done', title: 'Installed on operator-org (an organization).' });
    expect(installed.headline).toBe('Repository access is not set up yet: 1 of 3 steps remain. Next: No project is connected to its repository yet.');
    await r.call('PUT', REPOSITORY, choose(OPERATOR.installationId));
    const done = await r.setup();
    expect(done.headline).toBe('Repository access is set up: a reads example/source.');
    r.github.state.suspended.add(OPERATOR.installationId);
    expect((await r.setup()).step.connected).toMatchObject({ state: 'failed', title: expect.stringContaining('a’s repository can’t be read: The App installation was removed or suspended') });
    expect(r.github.state.revoked).toEqual(r.github.state.issued.map(entry => entry.token));
    for (const { token } of r.github.state.issued) expect(done.text).not.toContain(token);
    expect(done.text).not.toContain(APP_SECRETS.GITHUB_APP_PRIVATE_KEY);
    expect(await r.asMember('GET', '/api/github-app')).toBe(403);
  });

  it('calls a failed sample of connections inconclusive, and keeps a throttled App check from reading as a rejected key', async () => {
    const r = rig();
    await r.call('POST', '/api/github-app/accounts', { installationId: OPERATOR.installationId });
    await r.call('POST', '/api/github-app/accounts', { installationId: STRANGER.installationId });
    await r.call('PUT', REPOSITORY, choose(OPERATOR.installationId));
    for (const id of ['proj_c', 'proj_d']) await createProject(r.db, id, id.slice(-1), 1);
    for (const id of ['proj_2', 'proj_c', 'proj_d']) await r.call('PUT', `/api/projects/${id}/repository`, { installationId: STRANGER.installationId, repositoryId: 7770001, branch: 'main', revision: null });
    r.github.state.suspended.add(STRANGER.installationId);
    const sampled = await r.setup();
    expect(sampled.headline).toMatch(/^Repository access could not be confirmed for the projects checked: (?=.*\bb\b)(?=.*\bc\b)(?=.*\bd\b)[bcd, ]+\. To check another, open that project’s Settings → Repository and save its repository again; saving checks it with GitHub\.$/);
    expect(sampled.step.connected.detail).toContain('1 other connected project was not checked. To check another, open that project’s Settings → Repository and save its repository again; saving checks it with GitHub.');
    r.github.state.appLimitedUntil = Date.UTC(2026, 10, 19, 14, 5) / 1000;
    const throttled = await r.setup();
    expect(throttled.body.key).toEqual({ state: 'rate_limited', reason: 'GitHub’s rate limit was reached; try again after 14:05 UTC.' });
    expect(throttled.step.app).toMatchObject({ state: 'waiting', title: 'GitHub’s rate limit was reached; try again after 14:05 UTC.', commands: [] });
    expect(throttled.step.installed.title).toBe('GitHub did not list the App’s installations: GitHub’s rate limit was reached; try again after 14:05 UTC.');
    expect((await r.call('GET', '/api/github-app/installations')).body).toMatchObject({ failure: 'rate_limited' });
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

  it('leaves a Project a person disconnected unconnected through every automatic pass, and a backup restore keeps it so, until a person connects it', async () => {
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
    await disconnect();
    const saved = await createBackup(r.db, r.bucket, { producer: 'repositories-test', now: Date.now() });
    const target = sqliteEnv();
    seedMemberRoleAccount(target.sqlite);
    await restoreArtifact(target.db, { authorization: { kind: 'recovery' }, text: (await backupArtifact(r.db, r.bucket, saved.id))!.text, allowForeignLineage: true });
    expect(target.sqlite.query('SELECT project_id, disconnected_by FROM project_repository_disconnects').all()).toEqual([{ project_id: 'proj_source', disconnected_by: PRINCIPAL.id }]);
    expect(target.sqlite.query("SELECT remote, bound_by FROM project_remotes WHERE project_id = 'proj_source'").all()).toEqual([{ remote: 'github.com/example/source', bound_by: PRINCIPAL.id }]);
  });

  it('states on the return from GitHub what GitHub confirms of the installation, and marks nothing installed, approved or connected', async () => {
    const r = rig();
    await r.project('proj_source', 'source', 'github.com/example/source');
    const stored = () => JSON.stringify([r.sqlite.query('SELECT * FROM github_app_accounts').all(), r.sqlite.query('SELECT * FROM project_repositories').all()]);
    const before = stored();
    const owner = await r.returned(`?installation_id=${OPERATOR.installationId}&setup_action=install`);
    expect(owner).toContain('GitHub confirms this installation of this server’s App on the account you installed it on.');
    expect(owner).toContain(`href="/settings/repositories?installation=${OPERATOR.installationId}#github-app"`);
    r.github.state.suspended.add(STRANGER.installationId);
    const other = await r.returned(`?installation_id=${STRANGER.installationId}&setup_action=install`);
    expect(other).toContain('is installed, but suspended');
    for (const text of [owner, other]) {
      for (const claim of [OPERATOR.account.login, STRANGER.account.login, 'approv', 'own the App', 'every repository', 'selected']) expect(text).not.toContain(claim);
    }
    expect(await r.returned('?installation_id=999&setup_action=install')).toContain('GitHub shows no installation 999 of this server’s App. Nothing changed.');
    expect(await r.returned('?installation_id=41%3Cscript%3E')).toContain('This address names none.');
    expect(stored()).toBe(before);
    expect(r.github.state.issued).toEqual([]);
    expect(await rig({ key: false }).returned(`?installation_id=${OPERATOR.installationId}`)).toContain('Nothing changed.');
  });

  it('refuses the token-era body by name, a stale writer and a keyless Deployment, and disconnects only the current revision', async () => {
    const r = rig();
    await r.call('POST', '/api/github-app/accounts', { installationId: OPERATOR.installationId });
    for (const field of ['url', 'credential']) {
      const refused = await r.call('PUT', REPOSITORY, { ...choose(OPERATOR.installationId), [field]: field === 'url' ? SOURCE_URL : { username: 'x', token: 'y' } });
      expect(refused).toMatchObject({ status: 400, body: { reason: expect.stringContaining(`\`${field}\` is no longer accepted`) } });
    }
    const saved = (await r.call('PUT', REPOSITORY, choose(OPERATOR.installationId))).body.repository;
    expect((await r.call('PUT', REPOSITORY, choose(OPERATOR.installationId, 'stale'))).status).toBe(409);
    expect((await r.call('DELETE', REPOSITORY, { revision: 'stale' })).status).toBe(409);
    expect((await r.call('DELETE', REPOSITORY, { revision: saved.revision })).body).toEqual({ removed: true });
    expect((await r.call('GET', REPOSITORY)).body.repository).toBeNull();
    const keyless = rig({ key: false });
    expect((await keyless.call('GET', REPOSITORY)).body).toEqual({ repository: null, disconnected: null, appConfigured: false });
    expect((await keyless.call('PUT', REPOSITORY, choose(OPERATOR.installationId))).body).toMatchObject({ failure: 'app_not_configured', reason: expect.stringContaining('myco server github-app') });
    expect(keyless.github.state.requests).toEqual([]);
  });
});
