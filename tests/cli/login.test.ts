import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
/**
 * `myco login <url>` — the human half of #1158's join.
 *
 * What is asserted here is what a person sees and what lands on disk: a link
 * that names a Project binds it, a link that names none signs in only, and every
 * refusal is named without the link appearing in the message.
 */
import { machineAutoJoinLeaves, machinePlanDirs } from '@myco/member/machine-settings.js';
import { machineSettingsPath } from '@myco/member/registry.js';
import { MACHINE_IDENTITY_NOTE, rejoinHint } from '@goondocks/myco-shared/member-protocol';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { issueEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { run } from '@myco/cli/login.js';
import { run as logout } from '@myco/cli/logout.js';
import { runJoin, run as runMemberCli } from '@myco/cli/member.js';
import { runAutoJoin } from '@myco/cli/member-auto-join.js';
import { readDefaultDeployment } from '@myco/member/default-deployment.js';
import { autoJoinDir, listLeftRepositories, rootKeyFor } from '@myco/member/auto-join.js';
import { mintId, promptEvent } from '@myco/member/envelope.js';
import { appendPending, pendingSpool, recordJoinEvidence } from '@myco/member/pending.js';
import { MemberSpool } from '@myco/member/spool.js';
import { runtimeLabelOf } from '@myco/member/join-code.js';
import { deploymentPath, readDeploymentMembership, readRegistryEntry } from '@myco/member/registry.js';
import { unjoinedRig } from '../member/helpers/server.js';
import { registerTestMember } from '../member/helpers/hooks.js';
import { recordingPlatform } from '../member/helpers/service-platform.js';

describe('myco login', () => {
  let home: string;
  let root: string;
  let out: string[];
  let err: string[];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-login-home-'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-login-root-'));
    // A project root is a git working tree; the binding path admits nothing else.
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    out = [];
    err = [];
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** A worker service written into the test home and started by a platform that only records. */
  const workerDeps = (platform = recordingPlatform()) => ({
    home, platform: 'darwin' as const, binaryPath: path.join(home, '.myco', 'bin', 'myco'),
    detect: () => [{ id: 'codex', installed: true, authenticated: true }], harnessDirs: () => [],
    ownDeploymentUrls: async () => [], lockDir: path.join(home, 'locks'),
    runner: platform.runner,
  });
  const deps = (rig: ReturnType<typeof unjoinedRig>, worker = workerDeps()) => ({
    fetch: rig.fetch as typeof fetch,
    mycoHome: home,
    machineId: 'machine_person',
    stdout: (l: string) => out.push(l),
    stderr: (l: string) => err.push(l),
    worker,
  });
  const workerUnits = (): string[] => {
    try { return fs.readdirSync(path.join(home, 'Library', 'LaunchAgents')); } catch { return []; }
  };

  it('signs this machine in with an invitation, and refuses a sandbox link, which stays unspent', async () => {
    const rig = unjoinedRig();
    const sandbox = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, projectId: 'proj_1', memberId: 'mem_machine_1' });
    expect(await run([`https://s/join#${sandbox.key}`, '--root', root], deps(rig))).toBe(false);
    expect({ home: readDeploymentMembership('https://s', home), credentials: rig.rows('member_credentials'), unspent: rig.rows('enrollment_authorities WHERE used_at IS NULL') }).toEqual({ home: null, credentials: 0, unspent: 1 });
    const issued = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'admin' });

    expect(await run([`https://s/join#${issued.key}`], deps(rig))).toBe(true);

    expect(readDeploymentMembership('https://s', home)?.token).toBeTruthy();
    expect(out).toContain('Signed in to https://s (admin).');
    expect(out).toContain('Signed in to the wrong Myco? `myco logout https://s` removes this machine from it.');
  });

  it('caches the settings the Deployment holds for this machine as it signs in (#1393)', async () => {
    const rig = unjoinedRig();
    const issued = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member' });
    expect(await run([`https://s/join#${issued.key}`, '--root', root], deps(rig))).toBe(true);
    // An admin sets this machine's plan folders; the next sign-in on it caches them before any session asks.
    rig.env.sqlite.run(`INSERT INTO machine_settings (machine_id, leaf, value, updated_at, updated_by) VALUES ('machine_person', 'capture.plan_dirs', '["docs/plans"]', 1, 'mem_admin')`);
    fs.rmSync(machineSettingsPath('https://s', home), { force: true });
    const again = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member', memberId: readDeploymentMembership('https://s', home)!.memberId! });
    expect(await run([`https://s/join#${again.key}`, '--root', root], deps(rig))).toBe(true);
    expect(machinePlanDirs('https://s', home)).toEqual(['docs/plans']);
  });

  it('asks once which folders this machine captures by itself, saves the answer there, and stays signed in where it cannot be saved', async () => {
    const held = (rig: ReturnType<typeof unjoinedRig>) => rig.env.sqlite.query(`SELECT value FROM machine_settings WHERE machine_id = 'machine_person' AND leaf = 'capture.auto_join_roots'`).values().flat();
    const signIn = async (rig: ReturnType<typeof unjoinedRig>, answers: string[] | null, args: string[] = [], fetchImpl = rig.fetch as typeof fetch) => {
      out = [];
      const memberId = readDeploymentMembership('https://s', home)?.memberId;
      const issued = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member', ...(memberId ? { memberId } : {}) });
      expect(await run([`https://s/join#${issued.key}`, ...args], { ...deps(rig), fetch: fetchImpl, ask: async () => answers?.shift() ?? null })).toBe(true);
      expect(answers ?? []).toEqual([]);
      return out.join('\n');
    };
    const rig = unjoinedRig();
    expect(await signIn(rig, null)).toContain('captures no repository by itself');
    expect(held(rig)).toEqual([]);
    const refused = (async (input: RequestInfo | URL, init?: RequestInit) => new URL(new Request(input, init).url).pathname === '/members/capture-folders'
      ? new Response('', { status: 503 }) : rig.fetch(input as never, init)) as typeof fetch;
    expect(await signIn(rig, ['~/code'], [], refused)).toMatch(/folders were not saved .*Change folders/);
    expect(await signIn(rig, ['Repos', ' ~/code, /srv/repos '])).toMatch(/starts with ~\/[^]*under ~\/code, \/srv\/repos is captured by itself/);
    expect(held(rig)).toEqual(['["~/code","/srv/repos"]']);
    expect(machineAutoJoinLeaves('https://s', home).autoJoinRoots).toEqual(['~/code', '/srv/repos']);
    const unasked = async (args: string[]) => signIn(rig, null, args);
    expect(await unasked([])).toContain('under ~/code, /srv/repos');
    expect(await unasked(['--capture-folder', '~/a,b', '--capture-folder', '/srv/c'])).toContain('under ~/a,b, /srv/c');
    expect(await run(['https://s', '--capture-folder', '~'], deps(rig))).toBe(false);
    expect(err.join('\n')).toContain('--capture-folder');

    fs.rmSync(home, { recursive: true, force: true });
    const none = unjoinedRig();
    expect(await signIn(none, [''])).toContain('each waits in Needs you until you connect it');
    expect(held(none)).toEqual(['[]']);
  });

  /** Three Deployments, each its own store: a machine joins each once, as a member of that one. */
  const severalDeployments = () => {
    const at = { s: unjoinedRig(), t: unjoinedRig(), u: unjoinedRig() };
    const fetchAll = ((input: RequestInfo | URL, init?: RequestInit) => at[new URL(new Request(input, init).url).host as 's' | 't' | 'u'].fetch(input as never, init)) as typeof fetch;
    const link = async (host: 's' | 't' | 'u') => `https://${host}/join#${(await issueEnrollmentAuthority(at[host].env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member' })).key}`;
    return { rig: { ...at.s, fetch: fetchAll } as ReturnType<typeof unjoinedRig>, link };
  };

  it('keeps a repository on the Deployment it was moved to, until another is named', async () => {
    const { rig, link } = severalDeployments();
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/a-person/diary.git'], { cwd: root });
    const asked: string[] = [];
    const cli = { ...deps(rig), cwd: root, agents: () => [], ask: async (question: string) => { asked.push(question); return null; } };
    const joins = async (...args: string[]) => { out.length = 0; err.length = 0; await runJoin(args, cli); process.exitCode = 0; return readRegistryEntry(root, home)?.serverUrl; };
    expect(await run([await link('s')], cli)).toBe(true);
    expect(await joins('--new')).toBe('https://s');
    out.length = asked.length = 0;
    expect(await run([await link('t')], cli)).toBe(true);
    expect(asked).toEqual([]);
    expect(out.join('\n')).toContain(`${fs.realpathSync(root)} still sends its sessions to https://s. To send them to https://t instead, run \`myco member join https://t\` in it.`);

    expect(await joins('https://t', '--new')).toBe('https://t');
    expect(await joins()).toBe('https://t');
    expect(await logout(['https://t'], cli)).toBe(true);
    expect(await joins()).toBeUndefined();
    expect(err.join('\n')).toMatch(/sent its sessions to https:\/\/t.*`myco login https:\/\/t` first.*`myco member join https:\/\/s`/);
    expect(await joins('https://s')).toBe('https://s');

    // A new default says how to move it, and a login that is lost moves it to no other server.
    out.length = 0;
    expect(await run([await link('u'), '--default'], cli)).toBe(true);
    expect(out.join('\n')).toContain('still sends its sessions to https://s. To send them to https://u instead, run `myco member join https://u` in it.');
    fs.rmSync(deploymentPath('https://s', home));
    const sentToS = /sent its sessions to https:\/\/s.*`myco login https:\/\/s` first.*`myco member join https:\/\/u`/;
    expect(await joins()).toBeUndefined();
    expect(err.join('\n')).toMatch(sentToS);
    // Leaving with that login lost forgets the server no more than it did before, from a worktree of it either.
    await runMemberCli(['leave'], cli);
    const worktree = path.join(home, 'worktree');
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x'], { cwd: root });
    execFileSync('git', ['worktree', 'add', '-q', worktree], { cwd: root });
    for (const args of [[], ['--root', worktree]]) {
      expect(await joins(...args)).toBeUndefined();
      expect(err.join('\n')).toMatch(sentToS);
    }
    expect((await runAutoJoin(['--root', worktree], cli))[0]?.root).toBe(fs.realpathSync(root));
    // An opt-out that cannot be read may name any server.
    for (const { key } of listLeftRepositories(home)) fs.writeFileSync(path.join(autoJoinDir(home), 'left', `${key}.json`), '{', { mode: 0o600 });
    expect(await joins()).toBeUndefined();
    expect(err.join('\n')).toMatch(/does not guess which server it belongs to\. Name it: .*`myco member join https:\/\/u`/);
  });

  it('records the first Deployment it signs in to as the one new repositories join, and moves it only with --default (#1547)', async () => {
    const { rig, link } = severalDeployments();
    expect(await run([await link('s')], deps(rig))).toBe(true);
    expect(readDefaultDeployment(home)?.serverUrl).toBe('https://s');
    expect(await run([await link('t')], deps(rig))).toBe(true);
    expect(readDefaultDeployment(home)?.serverUrl).toBe('https://s');
    expect(out.join('\n')).toContain('New repositories keep joining https://s, by the folders set there; `myco login --default https://t` makes https://t the one they join, by its own folders.');
    expect(out.slice(out.findIndex(line => line.startsWith('Signed in to https://t'))).join('\n')).not.toContain('This machine captures');
    expect(await run([await link('u'), '--default'], deps(rig))).toBe(true);
    expect(readDefaultDeployment(home)?.serverUrl).toBe('https://u');
  });

  it('signs in on a link that names no Project, writing the membership and NO binding', async () => {
    const rig = unjoinedRig();
    const issued = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member' });

    expect(await run([`https://s/join#${issued.key}`, '--root', root], deps(rig))).toBe(true);

    expect(readDeploymentMembership('https://s', home)?.token).toBeTruthy();
    // No Project was named, so nothing invented one for this root.
    expect(readRegistryEntry(root, home)).toBe(null);
    expect(out.join('\n')).toContain('myco member join');
  });

  it('turns a host name into a name the Deployment admits, and sends none for an address or a name with no letter or digit', () => {
    expect(runtimeLabelOf('192.168.1.10')).toBeUndefined();
    expect(runtimeLabelOf('fe80::1')).toBeUndefined();
    expect(runtimeLabelOf('[fe80::1]')).toBeUndefined();
    expect(runtimeLabelOf('ÉCOLE-PC')).toBe('ECOLE-PC');
    expect(runtimeLabelOf('-')).toBeUndefined();
    expect(runtimeLabelOf('._-')).toBeUndefined();
    expect(runtimeLabelOf('sirkirby-mbp.local')).toBe('sirkirby-mbp');
    expect(runtimeLabelOf("Chris's MacBook Pro")).toBe('Chriss-MacBook-Pro');
    expect(runtimeLabelOf('x'.repeat(80))).toBe('x'.repeat(64));
  });

  it('names the machine after its host, as the Deployment admits a name, and names none when nothing of the host is left', async () => {
    const labelOf = (rig: ReturnType<typeof unjoinedRig>): unknown =>
      (rig.env.sqlite.query(`SELECT runtime_label FROM member_credentials WHERE machine_id = 'machine_person' ORDER BY issued_at DESC, id DESC`).get() as { runtime_label: unknown }).runtime_label;
    const named = unjoinedRig();
    const first = await issueEnrollmentAuthority(named.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member' });
    expect(await run([`https://s/join#${first.key}`, '--root', root], { ...deps(named), hostname: () => 'Chris’s MacBook Pro.local' })).toBe(true);
    expect(labelOf(named)).toBe('Chriss-MacBook-Pro');

    const unnamed = unjoinedRig();
    const second = await issueEnrollmentAuthority(unnamed.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member' });
    expect(await run([`https://s/join#${second.key}`, '--root', root], { ...deps(unnamed), hostname: () => '…' })).toBe(true);
    expect(labelOf(unnamed)).toBe(null);
  });

  it('installs no executor for an administrator or member who signs in', async () => {
    const admin = unjoinedRig();
    const platform = recordingPlatform();
    const adminKey = (await issueEnrollmentAuthority(admin.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'admin' })).key;
    expect(await run([`https://s/join#${adminKey}`, '--root', root], deps(admin, workerDeps(platform)))).toBe(true);
    expect(workerUnits()).toHaveLength(0);
    expect(platform.running.size).toBe(0);
    expect(platform.commands).toEqual([]);
    expect(out.join('\n')).not.toContain('a worker now runs whenever you are logged in');

    fs.rmSync(path.join(home, 'Library'), { recursive: true, force: true });
    out.length = 0;
    const member = unjoinedRig();
    const memberKey = (await issueEnrollmentAuthority(member.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member' })).key;
    const untouched = { ...workerDeps(), runner: () => { throw new Error('no platform command runs for a member'); } };
    expect(await run([`https://t/join#${memberKey}`, '--root', root], deps(member, untouched))).toBe(true);
    expect(workerUnits()).toEqual([]);
    expect(out.join('\n')).not.toMatch(/worker/);
  });

  it('leaves what still waits after it signs in to the helpers: a join to ask about, and capture the Deployment could not take', async () => {
    const rig = unjoinedRig();
    registerTestMember({ mycoHome: home, root, serverUrl: 'https://s', projectId: 'proj_1', token: 'expired', tokenId: 'mt_old', expiresAt: 1 });
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome: home });
    const event = (stage: MemberSpool, sessionId: string) => promptEvent({ agent: 'claude-code', sessionId, stage: stage.stagerFor(sessionId), version: 't' }, { promptId: mintId(), text: 'waits' });
    spool.captureAs({}).append('sess-sent', event(spool, 'sess-sent'));
    const folder = path.join(root, 'unjoined');
    const repo = { root: folder, rootKey: rootKeyFor(folder, home), serverUrl: 'https://s' };
    const at = Date.now() - 1000;
    appendPending(repo, 'sess-held', [event(pendingSpool(repo, { login: {}, mycoHome: home, now: at })!, 'sess-held')], undefined, { login: {}, mycoHome: home, now: at });
    recordJoinEvidence([repo.rootKey], 'https://s', 'unasked', null, { mycoHome: home, now: at });
    const started: string[][] = [];
    const issued = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'admin' });
    expect(await run([`https://s/join#${issued.key}`], {
      ...deps(rig), spawn: (_command, args) => { started.push(args.slice(args.indexOf('helper') + 1, -2)); return { started: true, pid: process.pid }; },
      fetch: (async (input, init) => new URL(new Request(input, init).url).pathname === '/events'
        ? Response.json({ code: 'unavailable' }, { status: 503, headers: { 'x-myco-protocol': '1' } }) : rig.fetch(input, init)) as typeof fetch,
    })).toBe(true);
    expect(started).toEqual([['--join'], ['--project', 'proj_1', '--server', 'https://s']]);
  });

  it('says what sends the capture kept for a Project the person is not in: being added, or a join by hand once signed out', async () => {
    const rig = unjoinedRig();
    const signIn = async (memberId?: string) => {
      const { key } = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member', memberId });
      err.length = 0;
      expect(await run([`https://s/join#${key}`], { ...deps(rig), agents: () => [] })).toBe(true);
      return err.join('\n');
    };
    const other = path.join(root, 'other');
    execFileSync('git', ['init', '-q', other]);
    await signIn();
    const held = readDeploymentMembership('https://s', home)!;
    for (const [folder, projectId] of [[root, 'proj_1'], [other, 'proj_2']] as const) registerTestMember({ mycoHome: home, root: folder, serverUrl: 'https://s', projectId, token: held.token, tokenId: held.tokenId });
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome: home });
    spool.captureAs({}).append('sess-kept', promptEvent({ agent: 'claude-code', sessionId: 'sess-kept', stage: spool.stagerFor('sess-kept'), version: 't' }, { promptId: mintId(), text: 'kept' }));

    const waits = `Once an administrator adds you, what is kept is sent the next time an agent works in ${root}.`;
    out.length = 0;
    expect(await signIn(held.memberId)).toContain(waits);
    expect(out.join('\n')).not.toContain('No project yet');
    expect(await logout(['https://s', '--local-only'], { mycoHome: home, stdout: () => {}, stderr: () => {} })).toBe(true);
    const after = await signIn(held.memberId);
    expect(after).toContain(waits);
    expect(after).toContain(`${other}: disconnected until you run \`myco member join\` there, which also sends what was kept.`);
  });

  it('reports a spent link as spent, and writes nothing', async () => {
    const rig = unjoinedRig();
    const issued = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member' });
    expect(await run([`https://s/join#${issued.key}`], deps(rig))).toBe(true);

    out.length = 0;
    expect(await run([`https://s/join#${issued.key}`], deps(rig))).toBe(false);
    expect(err.join('\n')).toContain('enrollment_used');
    expect(out.join('\n')).not.toContain('Signed in to the wrong Myco?');
  });

  it('tells a machine its member already holds to ask for an invitation for that member, never a new one (#1382)', async () => {
    const rig = unjoinedRig();
    const first = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member' });
    expect(await run([`https://s/join#${first.key}`], deps(rig))).toBe(true);

    // A second invitation for a new member: this machine's identity is the first member's.
    const fresh = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member' });
    err.length = 0;
    expect(await run([`https://s/join#${fresh.key}`], deps(rig))).toBe(false);
    expect(err.join('\n')).toContain(`this machine already belongs to a member of https://s (identity_claimed) — ${rejoinHint('https://s')}. ${MACHINE_IDENTITY_NOTE}.`);

    // The invitation the remedy names, for the member already here, signs it in.
    const memberId = (rig.env.sqlite.query('SELECT member_id FROM member_credentials').get() as { member_id: string }).member_id;
    const forMember = await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'operator' }, role: 'member', memberId });
    expect(await run([`https://s/join#${forMember.key}`], deps(rig))).toBe(true);
  });

  it('names every refusal it can make on the link alone, without reaching the Deployment', async () => {
    const rig = unjoinedRig();
    let calls = 0;
    const counting = ((input: string | URL | Request, init?: RequestInit) => { calls += 1; return rig.fetch(input, init); }) as typeof fetch;
    const cases: Array<[string[], string]> = [
      [['not a host'], 'must be https'],
      [[`http://myco.example.com/join#${'k'.repeat(43)}`], 'must be https'],
      [[`https://s/enroll#${'k'.repeat(43)}`], 'path must be /join'],
      [['https://s/join'], 'carries no invitation'],
      [['https://s/join#short'], 'does not carry an invitation key'],
    ];
    for (const [args, message] of cases) {
      err.length = 0;
      expect({ args, ok: await run(args, { ...deps(rig), fetch: counting }) }).toEqual({ args, ok: false });
      expect({ args, said: err.join('\n').includes(message) }).toEqual({ args, said: true });
    }
    expect(calls).toBe(0);
  });

  it('refuses an unknown option and a second link, and never quotes what it was given', async () => {
    const rig = unjoinedRig();
    const link = `https://s/join#${MYCO_TOKENS.invitation.format('k'.repeat(43))}`;

    expect(await run([link, '--token', 'secret'], deps(rig))).toBe(false);
    expect(err.join('\n')).toContain('unknown option --token');
    expect(err.join('\n')).not.toContain('secret');

    err.length = 0;
    expect(await run([link, link], deps(rig))).toBe(false);
    expect(err.join('\n')).toContain('one Deployment address or invite link');
    expect(err.join('\n')).not.toContain(link);
  });

  it('prints its usage when given nothing at all', async () => {
    const rig = unjoinedRig();
    expect(await run([], deps(rig))).toBe(false);
    expect(err.join('\n')).toContain('Usage: myco login');
  });

  it('reports every refusal without touching the process exit status, which is the dispatcher\'s', async () => {
    const rig = unjoinedRig();
    // Compared against what it was, never against a literal: the exit status is a
    // global this file shares with every other file in its test process.
    const before = process.exitCode;
    for (const args of [[], ['not a host'], ['https://s/join#short']]) {
      expect({ args, ok: await run(args, deps(rig)) }).toEqual({ args, ok: false });
      expect({ args, exitCode: process.exitCode }).toEqual({ args, exitCode: before });
    }
  });
});
