import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { rootSlug } from '@myco/symbionts/transcript-attribution.js';
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { bindSandboxChildHome } from '../../scripts/test-environment.ts';
import { run } from '@myco/cli/setup.js';
import { run as login } from '@myco/cli/login.js';
import { runRunnerService } from '@myco/cli/runner-service.js';
import { homeReport } from '@myco/cli/member-doctor.js';
import { type SetupDeps } from '@myco/setup/steps.js';
import { observeSetup } from '@myco/setup/observe.js';
import { planFingerprint, readSetupFile, saveSetupFile, setupFilePath } from '@myco/setup/answers.js';
import { readDeploymentMembership, readRegistryEntry, writeDeploymentMembership, writeRegistryEntry, machineSettingsPath } from '@myco/member/registry.js';
import { legacyMigrationState } from '@myco/member/legacy-migration.js';
import { MemberSpool } from '@myco/member/spool.js';
import { mintId, promptEvent } from '@myco/member/envelope.js';
import { bufferLockPath, updateSessionState } from '@myco/member/session-state.js';
import { recordDefaultDeployment, readDefaultDeployment } from '@myco/member/default-deployment.js';
import { readRunnerRecord, recordRunnerContact } from '@myco/runner/runner-registry.js';
import { recordingPlatform } from '../helpers/fake-service-manager.js';
import { enrolledBeforeInstall } from './fixtures/interrupted-state.js';
import { legacyFixtureHome } from './fixtures/legacy-home.js';
import { fakeGitHub, SETUP_APP } from './fixtures/github.js';
import { createBunHandler, type BunHandler } from '@myco-server-worker/entry/bun.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { sqliteEnv } from '../myco-server/helpers/fixtures.js';
import { seededSqlite, sqliteD1 } from '../myco-server/helpers/d1.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { issueEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { enterProjects } from '../myco-server/helpers/projects.js';
import { SESSION_SECRET } from '../myco-server/helpers/owner.js';
import { OAUTH_STATE_COOKIE } from '@myco-server-worker/auth/owner/github.js';
import { SESSION_COOKIE } from '@myco-server-worker/auth/owner/cookie.js';
import { runJoin } from '@myco/cli/member.js';
import { markLeft, rootKeyFor } from '@myco/member/auto-join.js';
import { readCutoverState } from '@myco/member/legacy-migration.js';
import { URL, fakeFetch, freshJourney, snapshot, holdRunnerLock as bindRunnerLock } from './fixtures/journey-harness.js';

let root: string;
let home: string;
let project: string;
let lines: string[];
let errors: string[];
const closers: (() => void | Promise<void>)[] = [];
beforeEach(() => {
  ({ root, home, project, lines, errors } = freshJourney());
});
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  fs.rmSync(root, { recursive: true, force: true });
  process.exitCode = 0;
});
const base = (): SetupDeps => ({ mycoHome: home, cwd: project, ask: async () => null, agents: () => [], stdout: line => lines.push(line), stderr: line => errors.push(line),
  runnerDeps: { detect: () => [{ id: 'claude', installed: true, authenticated: true }] } });
function holdRunnerLock(lockDir: string): void {
  bindRunnerLock(closers, lockDir);
}

const configuredFetch = fakeFetch(async (input) => {
  const request = new Request(input);
  const route = new globalThis.URL(request.url).pathname;
  if (route === '/health') return Response.json({ ok: true });
  if (route === '/auth/login') return new Response(null, { status: 302, headers: { location: `https://github.com/login/oauth/authorize?client_id=fixture&redirect_uri=${encodeURIComponent(`${URL}/auth/callback`)}` } });
  if (route === '/runners/contact') return Response.json({ persisted: true, runner: { id: 'rn_setup_enrolled', name: 'Fixture runner', deploymentId: 'fixture-deployment', state: 'enabled' }, credential: { id: 'credential', expiresAt: 9999999999999, refreshAfter: 0 } });
  if (route === '/members/status') return Response.json({ target: 'fixture' });
  if (route === '/members/projects/list') return Response.json({ projects: [{ projectId: 'proj_capture', name: 'Capture', sessionCount: 0 }] });
  if (route === '/members/projects/resolve') return Response.json({ persisted: true, projectId: 'proj_capture', name: 'Capture', created: false });
  throw new Error(`unexpected route ${route}`);
});

async function deployment(target: 'native' | 'd1-adapter', projectIds: readonly string[] = []) {
  const github = fakeGitHub();
  /** The teammate is a member of every Project here. */
  const populate = async (sqlite: Database) => {
    for (const id of projectIds) sqlite.run('INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, 0)', [id, id]);
    sqlite.run("UPDATE members SET github_id = '770001', role = 'member' WHERE id = 'mem_machine_2'");
    await enterProjects(sqliteD1(sqlite), 'mem_machine_2', 'proj_1', 'proj_2', ...projectIds);
  };
  let handler: BunHandler | undefined;
  let handle: (request: Request) => Promise<Response>;
  let db: RelationalStore | undefined;
  const secrets = { GITHUB_CLIENT_ID: SETUP_APP.clientId, GITHUB_CLIENT_SECRET: SETUP_APP.clientSecret, SESSION_SECRET };
  if (target === 'native') {
    const sqlite = seededSqlite();
    await populate(sqlite);
    const databasePath = path.join(root, 'server.sqlite');
    fs.writeFileSync(databasePath, sqlite.serialize()); sqlite.close();
    handler = await createBunHandler({ databasePath, blobDir: path.join(root, 'blobs'), header: 'x-forwarded-for', wakeLoop: false, ...secrets, fetchImpl: github.fetchImpl });
    closers.push(() => handler!.close());
    handle = handler.fetch;
  } else {
    const fixture = sqliteEnv();
    db = fixture.db;
    await populate(fixture.sqlite);
    closers.push(() => fixture.sqlite.close());
    const server = createServer({ now: Date.now, sourceOf: () => '192.0.2.30', fetchImpl: github.fetchImpl });
    handle = (request) => server.handleRequest(request, { ...fixture.serverEnv, secrets });
  }
  const signin = await handle(new Request(`${URL}/auth/login`, { headers: { 'x-forwarded-for': '192.0.2.30' } }));
  const state = new globalThis.URL(signin.headers.get('location')!).searchParams.get('state')!;
  const callback = await handle(new Request(`${URL}/auth/callback?code=teammate&state=${encodeURIComponent(state)}`, { headers: { 'x-forwarded-for': '192.0.2.30', cookie: `${OAUTH_STATE_COOKIE}=${state}` } }));
  expect(callback.status).toBe(302);
  const cookies = callback.headers.get('set-cookie')!;
  const cookie = `${SESSION_COOKIE}=${cookies.slice(cookies.indexOf(`${SESSION_COOKIE}=`) + SESSION_COOKIE.length + 1).split(';')[0]}`;
  const calls: string[] = [];
  const fetchImpl = fakeFetch(async (input, init) => {
    const request = new Request(input, init);
    request.headers.set('x-forwarded-for', '192.0.2.30');
    const route = new globalThis.URL(request.url).pathname;
    calls.push(route);
    const response = await handle(request);
    if (route === '/auth/device/start' && response.ok) {
      const grant = await response.clone().json() as { user_code: string };
      const approved = await handle(new Request(`${URL}/api/device/approve`, { method: 'POST', headers: { origin: URL, cookie, 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.30' }, body: JSON.stringify({ user_code: grant.user_code }) }));
      expect(approved.status).toBe(200);
    }
    return response;
  });
  return { fetchImpl, calls, github, db };
}

describe('teammate journey (c)', () => {
  for (const bound of [1]) for (const yes of [false, true]) it(`moves sessions and plans with the printed cutover remedy and leaves spores in the vault after login and member join from repository ${bound} with ${yes ? '--yes and no ask callback' : 'cutover consent only'}`, async () => {
    const legacy = legacyFixtureHome(path.join(root, 'inferred-legacy'), { agentSettings: false });
    home = legacy.mycoHome;
    project = legacy.projects[bound]!.root;
    for (const entry of legacy.projects) execFileSync('git', ['init', '-q', entry.root]);
    const source = new Database(legacy.vault);
    try { source.run("INSERT INTO plans (id, logical_key, project_id, session_id, title, content, status, created_at) VALUES ('retained-plan', 'retained-plan', ?, ?, 'Retained plan', '- [ ] Keep the plan', 'active', 1700000000)", [legacy.projects[bound]!.id, legacy.projects[bound]!.sessionId]); }
    finally { source.close(); }
    closers.push(bindSandboxChildHome(root, legacy.env));
    const server = await deployment('native', legacy.projects.map(entry => entry.id));
    const deps: SetupDeps = { mycoHome: home, cwd: project, agents: () => ['claude-code'],
      stdout: line => lines.push(line), stderr: line => errors.push(line),
      fetch: server.fetchImpl, sleep: async () => {},
      cutoverDeps: { env: legacy.env, platform: 'darwin', unitDirs: [{ dir: legacy.agentsDir, scope: 'user' }],
        stopDaemon: async () => 'none', launchctl: { run: async () => ({ stdout: 'Could not find service in domain', exitCode: 113 }) } },
    };
    expect(await login([URL], { ...deps, ask: async () => '', provision: 'defer' })).toBe(true);
    for (const entry of legacy.projects) {
      expect(await runJoin([URL, '--project', entry.id, '--no-worker', '--root', entry.root], { ...deps, cwd: entry.root })).not.toBeNull();
    }
    const other = 'https://other.invalid';
    writeDeploymentMembership({ serverUrl: other, token: 'T'.repeat(43), machineId: 'other-machine', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
    recordDefaultDeployment(other, { mycoHome: home, replace: true });
    const before = await observeSetup(home, { role: 'join', url: URL, root: project }, deps);
    expect(before.find(fact => fact.id === 'machine.agents')).toMatchObject({ state: 'incomplete', detail: 'stale' });
    const transcript = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', `-${rootSlug(project)}`, 'pending-transcript.jsonl');
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, JSON.stringify({ type: 'user', cwd: project, sessionId: 'pending-transcript', message: { content: 'Pending history ' + 'x'.repeat(5000) }, timestamp: new Date(Date.now() - 86_400_000).toISOString() }) + '\n');
    expect(fs.existsSync(setupFilePath(home))).toBe(false);
    expect(await run(['--status'], deps)).toBe(3);
    const remedy = lines.join('\n').match(/myco setup --cutover/)?.[0];
    expect(remedy).toBe('myco setup --cutover');
    const questions: string[] = [];
    if (!yes) deps.ask = async question => {
      questions.push(question);
      if (!question.startsWith('Approve this plan?') || !lines.at(-1)?.startsWith('Move now?')) throw new Error(`Unexpected prompt: ${question}`);
      return 'yes';
    };
    lines = [];
    const vaultBefore = fs.readFileSync(legacy.vault);
    expect(await run([...remedy!.split(' ').slice(2), ...(yes ? ['--yes'] : [])], deps)).toBe(0);
    expect(errors).toEqual([]);
    expect(fs.readFileSync(legacy.vault)).toEqual(vaultBefore);
    expect(lines.join('\n')).toMatch(/sessions: 1 distinct[^\n]*1 from the vault/);
    expect(lines.join('\n')).toContain('sent 1 prompt, 0 responses, 1 plan');
    expect(lines.filter(line => line.includes('not imported by this Deployment'))).toHaveLength(1);
    expect(lines.join('\n')).toMatch(/2 spores and 0 spore history events stayed[\s\S]*Allow spore import[\s\S]*Settings → Advanced[\s\S]*vault is left untouched/);
    expect(lines.join('\n')).not.toMatch(/partial|refused|failed/);
    expect(questions).toHaveLength(yes ? 0 : 1);
    expect(lines.join('\n')).toContain('Myco 1.4 cutover preview');
    expect(legacyMigrationState(home).state).toBe('moved');
    expect(readCutoverState(home).migrations?.[legacy.vault]?.projects[legacy.projects[bound]!.id]?.vault?.state).toBe('complete');
    expect(readRegistryEntry(project, home)?.serverUrl).toBe(URL);
    expect(readDefaultDeployment(home)?.serverUrl).toBe(other);
    expect((await observeSetup(home, { role: 'join', url: URL, root: project }, deps)).find(fact => fact.id === 'machine.agents')).toMatchObject({ state: 'complete', detail: 'current' });
    for (const key of ['role', 'url', 'root', 'runWork', 'noAgents', 'makeDefault'] as const) expect(readSetupFile(home).answers[key]).toBeUndefined();
    expect(server.calls.filter(route => route === '/auth/device/start')).toHaveLength(1);
    lines = [];
    expect(await run(['--status'], deps)).toBe(0);
    expect(lines.join('\n')).not.toMatch(/deferred|myco setup --cutover/);
  });

  it('plain setup resumes login and member join without asking a role or repeating sign-in', async () => {
    const server = await deployment('native');
    const deps: SetupDeps = { ...base(), fetch: server.fetchImpl, sleep: async () => {},
      ask: async question => { throw new Error(`Unexpected prompt: ${question}`); },
    };
    expect(await login([URL], { ...deps, ask: async () => '', machineId: 'plain-inferred-machine', provision: 'defer' })).toBe(true);
    expect(await runJoin([URL, '--project', 'proj_1', '--no-worker', '--no-agents', '--root', project], deps)).not.toBeNull();
    expect(fs.existsSync(setupFilePath(home))).toBe(false);
    expect(await run([], deps)).toBe(0);
    expect(errors).toEqual([]);
    expect(server.calls.filter(route => route === '/auth/device/start')).toHaveLength(1);
  });

  for (const target of ['native', 'd1-adapter'] as const) it(`joins as a fake GitHub teammate through ${target}, without a terminal or runner`, async () => {
    const server = await deployment(target);
    const platform = recordingPlatform();
    const deps: SetupDeps = { ...base(), fetch: server.fetchImpl, sleep: async () => {}, loginDeps: { machineId: 'setup-teammate-machine' }, worker: { runner: platform.runner } };
    const args = ['--join', URL, '--root', project, '--project', 'proj_1', '--no-agents'];
    expect(await run(args, deps)).toBe(0);
    expect(lines.filter(line => line.startsWith('If nobody approves within 10 minutes'))).toHaveLength(1);
    expect(lines.filter(line => line.includes('myco setup --run-work to set up a runner later'))).toHaveLength(1);
    expect(readSetupFile(home).answers.runWork).toBe(false);
    expect(errors).toEqual([]);
    expect(readDeploymentMembership(URL, home)?.memberId).toBe('mem_machine_2');
    expect(readDefaultDeployment(home)?.serverUrl).toBe(URL);
    expect(fs.existsSync(machineSettingsPath(URL, home))).toBe(true);
    expect(readRegistryEntry(project, home)?.projectId).toBe('proj_1');
    expect(platform.commands).toEqual([]);
    expect(server.calls.filter((route) => route === '/auth/device/start')).toHaveLength(1);
    // Nobody could answer at that sign-in, so nothing is captured by itself until a run is told, or asks and is answered, once.
    expect(lines.join('\n')).toContain('by itself only where you are in its Project');
    const asked: string[] = [];
    for (const [flags, words] of [[['--yes'], 'by itself only where you are in its Project'], [[], 'under ~/code is captured by itself'], [['--capture-folder', '/srv/repos'], 'under /srv/repos is captured by itself'], [[], 'under /srv/repos is captured by itself']] as const) {
      lines = [];
      expect(await run([...flags], { ...deps, ask: async question => { asked.push(question); return '~/code'; } })).toBe(0);
      expect(lines.join('\n')).toContain(words);
    }
    expect(asked).toEqual([expect.stringContaining('Which folders')]);
    expect(await run(['--runner', URL, '--capture-folder', '~/code'], deps)).not.toBe(0);
    expect(errors.splice(0).join('\n')).toContain('captures nothing by itself');
    expect(server.calls.filter((route) => route === '/auth/device/start')).toHaveLength(1);
    const before = snapshot(home);
    expect(await run(['--status', '--json'], { ...deps, fetch: fakeFetch(async () => { throw new Error('status made a network call'); }) })).toBe(0);
    expect(snapshot(home)).toEqual(before);
    expect(server.github.calls).toHaveLength(2);
  });

  it('leaves a repository its person kept out alone when setup runs in it, unless it is named', async () => {
    const server = await deployment('d1-adapter');
    execFileSync('git', ['init', '-q', project]);
    const deps: SetupDeps = { ...base(), cwd: project, fetch: server.fetchImpl, sleep: async () => {}, loginDeps: { machineId: 'kept-out-machine' } };
    markLeft(rootKeyFor(project, home), home, 1, { explicitJoinOnly: true, repository: { root: project } });
    const args = ['--join', URL, '--no-agents', '--no-runner', '--yes'];
    // Not even where an earlier run named a project for it.
    const file = readSetupFile(home);
    saveSetupFile(home, { ...file, answers: { ...file.answers, role: 'join', url: URL, root: project, project: 'proj_1' } });
    expect({ code: await run(args, deps), errors }).toEqual({ code: 0, errors: [] });
    expect(readRegistryEntry(project, home)).toBeNull();
    expect(lines.join('\n')).toContain(`\`myco member join ${URL}\` in it`);
    expect({ code: await run([...args, '--root', project, '--project', 'proj_1'], deps), errors }).toEqual({ code: 0, errors: [] });
    expect(readRegistryEntry(project, home)?.projectId).toBe('proj_1');
  });

  it('goes on with an invite link only as sign-in says, whether the link was given or typed', async () => {
    const server = await deployment('d1-adapter');
    const { key } = await issueEnrollmentAuthority(server.db!, Date.now(), { issuer: { kind: 'operator' }, role: 'member' });
    const link = `${URL}/join#${key}`, deps: SetupDeps = { ...base(), fetch: server.fetchImpl, loginDeps: { machineId: 'invited-machine' } };
    // Setup keeps no link, so every command it says to run carries one.
    const commands = () => errors.splice(0).join('\n').match(/myco setup(?= )[^`;.:]*/g) ?? [];
    const typed = ['2', link, 'n'];
    expect(await run(['--no-agents', '--no-runner'], { ...deps, ask: async () => typed.shift() ?? null })).toBe(2);
    expect({ typed, commands: commands() }).toEqual({ typed: [], commands: ['myco setup --join <link>'] });
    const args = ['--join', link, '--no-agents', '--no-runner', '--yes'];
    expect(await run(args, deps)).toBe(2);
    const accept = /--accept ([0-9a-f]+)/.exec(errors.join('\n'))![1]!;
    expect(commands()).toEqual([]);
    await run([...args, '--accept', accept], deps);
    expect(readDeploymentMembership(URL, home)).not.toBeNull();
  });

  it('resumes provisioning and project connection after sign-in was interrupted', async () => {
    const server = await deployment('d1-adapter');
    let interrupted = true;
    const deps: SetupDeps = { ...base(), fetch: server.fetchImpl, sleep: async () => {}, loginDeps: { machineId: 'interrupted-machine' },
      login: async (args, loginDeps) => {
        expect(loginDeps?.provision).toBe('defer');
        const ok = await login(args, loginDeps);
        if (interrupted) { interrupted = false; throw new Error('Ctrl-C mid-step'); }
        return ok;
      } };
    expect(await run(['--join', URL, '--project', 'proj_1', '--no-agents', '--no-runner'], deps)).toBe(2);
    expect(readDeploymentMembership(URL, home)).not.toBeNull();
    expect(readRegistryEntry(project, home)).toBeNull();
    expect(await run([], { ...deps, login: async () => { throw new Error('must not repeat login'); } })).toBe(0);
    expect(readRegistryEntry(project, home)?.projectId).toBe('proj_1');
  });

  it('re-asks before a saved default answer replaces a later user choice', async () => {
    const server = await deployment('d1-adapter');
    recordDefaultDeployment('https://first.invalid', { mycoHome: home });
    const deps: SetupDeps = { ...base(), fetch: server.fetchImpl, sleep: async () => {}, loginDeps: { machineId: 'changed-default-machine' } };
    expect(await run(['--join', URL, '--project', 'proj_1', '--default', '--no-agents', '--no-runner'], deps)).toBe(0);
    recordDefaultDeployment('https://later.invalid', { mycoHome: home, replace: true });
    expect(await run(['--yes'], deps)).toBe(2);
    expect(readDefaultDeployment(home)?.serverUrl).toBe('https://later.invalid');
    expect(errors.join('\n')).toContain('changed plans require fresh consent');
  });

  it('conducts an explicit changed Project choice and refuses new creation on a bound repository', async () => {
    const server = await deployment('d1-adapter');
    const deps: SetupDeps = { ...base(), fetch: server.fetchImpl, sleep: async () => {}, loginDeps: { machineId: 'project-choice-machine' } };
    expect(await run(['--join', URL, '--project', 'proj_1', '--no-agents', '--no-runner'], deps)).toBe(0);
    expect(await run(['--project', 'proj_2'], deps)).toBe(0);
    expect(readRegistryEntry(project, home)?.projectId).toBe('proj_2');
    expect(await run(['--new', 'Another'], deps)).toBe(2);
    expect(readRegistryEntry(project, home)?.projectId).toBe('proj_2');
    expect(server.calls).not.toContain('/members/projects');
  });

  it('cannot report completion when an operation returns without the durable binding', async () => {
    writeDeploymentMembership({ serverUrl: URL, token: 'x'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }, { mycoHome: home });
    expect(await run(['--join', URL, '--project', 'proj_1', '--no-agents', '--no-runner'], { ...base(), fetch: configuredFetch,
      join: async () => ({ version: 2, serverUrl: URL, root: project, projectId: 'proj_1', token: 'x'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1 }),
    })).toBe(2);
    expect(errors.join('\n')).toContain('project remains absent');
  });
});

describe('runner journey (d)', () => {
  function runnerDeps() {
    const platform = recordingPlatform();
    const user = path.join(root, 'user');
    fs.mkdirSync(user);
    let time = Date.now();
    const deps: SetupDeps = { ...base(), fetch: configuredFetch, now: () => time,
      sleep: async (ms) => { time += ms; },
      worker: { home: user, binaryPath: path.join(root, 'bin', 'myco'), platform: 'darwin', runner: platform.runner,
        ownDeploymentUrls: async () => [], lockDir: path.join(root, 'locks'), harnessDirs: () => [], detect: () => [] },
    };
    return { deps, platform, advance: (ms: number) => { time += ms; } };
  }

  it('registers a runner without membership, asks for another name where another runner has the first, and respects a declined service on reruns', async () => {
    const names: unknown[] = [], replies = ['not a name', 'mini-b'];
    const fake = runnerDeps();
    const fetchImpl = fakeFetch(async (input, init) => {
      const request = new Request(input, init), route = new globalThis.URL(request.url).pathname;
      if (route === '/auth/login') throw new Error('runner setup must not probe member sign-in');
      if (route === '/auth/runner/start') { names.push((await request.json() as { name: string }).name); return Response.json({ device_code: MYCO_TOKENS.registration.format('d'.repeat(43)), user_code: 'BCDF-2345', expires_in: 600, interval: 1 }); }
      if (route === '/auth/runner/poll' && names.at(-1) === 'mini') return Response.json({ error: 'access_denied', reason: 'runner_name_taken' }, { status: 400 });
      if (route === '/auth/runner/poll') return Response.json({ registered: true, runnerId: 'rn_setup_enrolled', name: 'mini-b', deploymentId: 'fixture-deployment' });
      return configuredFetch(input, init);
    });
    expect(await run(['--runner', URL, '--runner-name', 'mini', '--runner-service', 'skip', '--yes'], { ...fake.deps, fetch: fetchImpl, ask: async question => question.startsWith('Another name for this runner') ? replies.shift()! : null })).toBe(0);
    expect(errors.join('\n')).toContain('another runner is named mini:');
    expect(readDeploymentMembership(URL, home)).toBeNull();
    expect(readRunnerRecord(URL, home)?.name).toBe('mini-b');
    expect(await run([], { ...fake.deps, fetch: fetchImpl })).toBe(0);
    expect(names).toEqual(['mini', 'mini-b']);
    expect(fake.platform.commands).toEqual([]);
  });

  it.each([[['claude-code'], 'Runner offering claude-code'], [[], `give Myco a login of its own in Settings → Agents: ${URL}/settings`]])('resumes enrollment after a failed install, and waits for a fresh check-in offering %j', async (offered, said) => {
    await enrolledBeforeInstall(home, URL);
    const fake = runnerDeps();
    let fail = true;
    let installs = 0;
    const deps: SetupDeps = { ...fake.deps, register: async () => { throw new Error('must not register again'); },
      service: async (verb, args, serviceDeps) => {
        installs++;
        if (fail) { fail = false; return false; }
        const ok = await runRunnerService(verb, args, serviceDeps);
        holdRunnerLock(fake.deps.worker!.lockDir!);
        const record = readRunnerRecord(URL, home)!;
        await recordRunnerContact(URL, { runnerId: record.runnerId!, deploymentId: record.deploymentId! }, Date.now() + 1000, home, { offered, withheld: [] });
        return ok;
      } };
    expect(await run(['--runner', URL, '--runner-service', 'install', '--yes'], deps)).toBe(2);
    expect(readRunnerRecord(URL, home)?.runnerId).toBe('rn_setup_enrolled');
    expect(await run([], deps)).toBe(0);
    expect(installs).toBe(2);
    expect(lines.join('\n')).toContain(said);
  });

  it('a saved runner role and install choice never grant service consent', async () => {
    await enrolledBeforeInstall(home, URL);
    saveSetupFile(home, { version: 1, answers: { role: 'runner', url: URL, runnerService: 'install' }, consented: {} });
    const fake = runnerDeps();
    expect(await run([], fake.deps)).toBe(2);
    expect(fake.platform.commands).toEqual([]);
    expect(errors.join('\n')).toContain('no terminal');
  });
});

describe('observation and consent contracts', () => {

  for (const missingLock of [false, true]) it(`status observes capture backlog ${missingLock ? 'with a missing lock' : 'and delivery facts'} without repairing it`, async () => {
    const entry = { version: 2, serverUrl: URL, token: 'x'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1, root: project, projectId: 'proj_capture' };
    writeRegistryEntry(entry, { mycoHome: home });
    const spool = new MemberSpool(entry, { mycoHome: home });
    const sessionId = 'setup-capture';
    spool.captureAs({}).append(sessionId, promptEvent({ agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: '2.0.0-test' }, { promptId: mintId(), text: 'fixture prompt' }));
    updateSessionState(spool.dir, sessionId, state => { state.lastDeliveryAt = 1000; });
    fs.writeFileSync(path.join(spool.dir, 'offline.json'), JSON.stringify({ since: 1000, nextProbeAt: 3000, backoffMs: 2000 }), { mode: 0o600 });
    spool.appendRefused({ eventId: mintId(), sessionId, kind: 'prompt', code: 'clock_skew', reason: 'Fixture clock refusal', at: 1000 });
    if (missingLock) fs.unlinkSync(bufferLockPath(spool.dir, sessionId));
    const before = snapshot(root);
    expect(await run(['--status', '--json', '--join', URL, '--root', project, '--no-agents', '--no-runner'], { ...base(), now: () => 2000 })).toBe(0);
    const observations = JSON.parse(lines.at(-1)!).observations as Awaited<ReturnType<typeof observeSetup>>;
    const backlog = observations.find(fact => fact.id === 'machine.backlog');
    expect(backlog?.scope).toBe(project);
    expect(backlog?.state).toBe('incomplete');
    expect(backlog?.detail).toContain('1 event(s) waiting');
    expect(backlog?.detail).toContain(new Date(1000).toISOString());
    expect(observations.find(fact => fact.id === 'machine.latch')?.state).toBe('incomplete');
    expect(observations.find(fact => fact.id === 'machine.refusals')?.state).toBe('incomplete');
    expect(snapshot(root)).toEqual(before);
    await homeReport(home, { mycoHome: home, cwd: project, fetch: configuredFetch, worker: { home: path.join(root, 'user'), runner: recordingPlatform().runner, lockDir: path.join(root, 'locks') } });
    expect(snapshot(root)).toEqual(before);
  });

  it('counts a journal with a torn final line and no lock without creating files', async () => {
    const entry = { version: 2, serverUrl: URL, token: 'x'.repeat(43), machineId: 'fixture', joinedAt: 1, updatedAt: 1, root: project, projectId: 'proj_capture' };
    writeRegistryEntry(entry, { mycoHome: home });
    const spool = new MemberSpool(entry, { mycoHome: home });
    const sessionId = 'torn-journal';
    spool.captureAs({}).append(sessionId, promptEvent({ agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: '2.0.0-test' }, { promptId: mintId(), text: 'fixture prompt' }));
    fs.appendFileSync(path.join(spool.dir, `${sessionId}.jsonl`), '{"torn');
    fs.unlinkSync(bufferLockPath(spool.dir, sessionId));
    const before = snapshot(root);
    const facts = await observeSetup(home, { role: 'join', url: URL, root: project, noAgents: true, runWork: false }, base());
    expect(facts.find(fact => fact.id === 'machine.backlog')).toMatchObject({ state: 'incomplete', detail: expect.stringContaining('2 event(s) waiting') });
    const report = await homeReport(home, { mycoHome: home, cwd: project, fetch: configuredFetch, worker: { home: path.join(root, 'user'), runner: recordingPlatform().runner, lockDir: path.join(root, 'locks') } });
    expect(report.find(check => check.name === 'Capture backlog')).toMatchObject({ status: 'info', detail: expect.stringContaining('2 event(s) waiting') });
    expect(report.find(check => check.name === 'Capture waiting')?.status).toBe('warn');
    expect(snapshot(root)).toEqual(before);
  });

  it('status on a fresh home is strictly read-only and makes no calls', async () => {
    const before = snapshot(root);
    expect(await run(['--status', '--json'], { ...base(), fetch: fakeFetch(async () => { throw new Error('network'); }), worker: { runner: () => { throw new Error('service'); } } })).toBe(3);
    expect(snapshot(root)).toEqual(before);
    expect(fs.existsSync(setupFilePath(home))).toBe(false);
  });

  it('remote runner status neither rotates credentials nor writes local records or Deployment telemetry', async () => {
    await enrolledBeforeInstall(home, URL);
    const before = snapshot(home);
    const calls: string[] = [];
    expect(await run(['--status', '--runner', URL, '--runner-service', 'skip', '--check-remote'], { ...base(), fetch: fakeFetch(async (input, init) => {
      calls.push(new globalThis.URL(new Request(input, init).url).pathname);
      return configuredFetch(input, init);
    }) })).toBe(0);
    expect(calls).toEqual(['/health']);
    expect(lines.join('\n')).toContain('runner contact writes Deployment telemetry');
    expect(snapshot(home)).toEqual(before);
  });

  it('canonical fingerprints ignore key order, and answers reject completion or secrets', () => {
    expect(planFingerprint({ url: URL, nested: { b: 2, a: 1 } })).toBe(planFingerprint({ nested: { a: 1, b: 2 }, url: URL }));
    const file = readSetupFile(home);
    expect(() => saveSetupFile(home, { ...file, token: 'secret' } as never)).toThrow();
    saveSetupFile(home, { ...file, answers: { role: 'join', url: URL } });
    expect(fs.statSync(setupFilePath(home)).mode & 0o777).toBe(0o600);
  });

  it('legacy detection never executes a binary when remote observation fails', async () => {
    const legacy = legacyFixtureHome(path.join(root, 'legacy'));
    const sentinel = path.join(root, 'executed-legacy');
    fs.writeFileSync(legacy.binary, `#!/bin/sh\ntouch '${sentinel}'\n`, { mode: 0o755 });
    fs.chmodSync(legacy.binary, 0o755);
    expect(await run(['--join', URL, '--no-agents', '--no-runner'], { ...base(), mycoHome: legacy.mycoHome, fetch: fakeFetch(async () => { throw new Error('must defer before remote flow'); }) })).toBe(2);
    expect(lines.join('\n')).toContain('Myco 1.4 sources found');
    expect(fs.existsSync(sentinel)).toBe(false);
  });
});
