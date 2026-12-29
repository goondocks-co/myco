import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
/**
 * `myco login <url>` — the human half of #1158's join.
 *
 * What is asserted here is what a person sees and what lands on disk: a link
 * that names a Project binds it, a link that names none signs in only, and every
 * refusal is named without the link appearing in the message.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acceptsJoining } from '../helpers/accepting.js';
import { issueEnrollmentAuthority } from '@myco-server-worker/auth/enrollment.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { SHARING_TEXT } from '@goondocks/myco-shared/sharing';
import { run } from '@myco/cli/login.js';
import { run as logout } from '@myco/cli/logout.js';
import { runJoin, run as runMemberCli } from '@myco/cli/member.js';
import { runAutoJoin } from '@myco/cli/member-auto-join.js';
import { autoJoinDir, listLeftRepositories } from '@myco/member/auto-join.js';
import { mintId, promptEvent } from '@myco/member/envelope.js';
import { MemberSpool } from '@myco/member/spool.js';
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
    ask: acceptsJoining,
    stdout: (l: string) => out.push(l),
    stderr: (l: string) => err.push(l),
    worker,
  });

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
    const cli = { ...deps(rig), cwd: root, agents: () => [], ask: async (question: string) => { const answer = await acceptsJoining(question); if (answer === null) asked.push(question); return answer; } };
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
    expect(await run([await link('u'), '--default'], { ...cli, terminal: true })).toBe(true);
    expect(out.join('\n')).toContain('still sends its sessions to https://s. To send them to https://u instead, run `myco member join https://u` in it.');
    // Signed in to several, the person is told each one: who sends there, and which one new repositories join.
    expect(out.slice(-3)).toEqual(['This computer is signed in to 2 servers. Each repository sends to one of them:',
      `  https://s: 1 repository (${fs.realpathSync(root)})`, '  https://u: no repository yet; new repositories join this one']);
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
    expect(out.join('\n')).not.toContain('No repository connected yet');
    expect(await logout(['https://s', '--local-only'], { mycoHome: home, stdout: () => {}, stderr: () => {} })).toBe(true);
    const after = await signIn(held.memberId);
    expect(after).toContain(waits);
    expect(after).toContain(`${other}: disconnected until you run \`myco member join\` there, which also sends what was kept.`);
  });

  /** An open invitation for a new person, and how many are still unused. */
  const invited = async (rig: ReturnType<typeof unjoinedRig>) => ({
    link: `https://s/join#${(await issueEnrollmentAuthority(rig.env.db, Date.now(), { issuer: { kind: 'member', memberId: 'mem_machine_1' }, role: 'member', projects: ['proj_1'] })).key}`,
    unused: () => rig.rows('enrollment_authorities WHERE used_at IS NULL'),
  });

  it('shows what joining shares, with nothing in it a terminal acts on, and joins only on a yes', async () => {
    const rig = unjoinedRig(), { link, unused } = await invited(rig);
    const setTerms = async (value: string) => settingsWriter(rig.env.db).setLeaf('sharing.terms', value, 'test', Date.now());
    await setTerms('Client work stays off this server.');
    for (const answer of ['n', '', null]) {
      expect(await run([link], { ...deps(rig), ask: async () => answer })).toBe(false);
      expect({ unused: unused(), home: readDeploymentMembership('https://s', home) }).toEqual({ unused: 1, home: null });
      expect(err.join('\n')).toContain('still unused');
    }
    const shown = out.join('\n');
    for (const line of [...SHARING_TEXT.flatMap(part => part.points), 'Client work stays off this server.']) expect(shown).toContain(line);
    // A name or terms that carry an escape reach the terminal without it.
    out.length = 0;
    const hostile = ((input: RequestInfo | URL, init?: RequestInit) => rig.fetch(input as never, init).then(async response => {
      const body = await response.json() as Record<string, unknown>;
      return Response.json(Array.isArray(body.projects) ? { ...body, projects: ['a\u001b[2Jb\r\u202ec'], terms: 'x\u001b]0;y\u0007\nz 👩\u200d💻' } : body);
    })) as typeof fetch;
    expect(await run([link], { ...deps(rig), fetch: hostile, ask: async () => 'n' })).toBe(false);
    expect([...out, ...err].join('\n')).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
    expect(out.join('\n')).toContain('z 👩\u200d💻');
    // Nor does a value to accept with that is not of its form: such an answer is not read at all.
    const styled = ((input: RequestInfo | URL, init?: RequestInit) => rig.fetch(input as never, init).then(async response => Response.json({ ...await response.json() as object, accept: '\u001b[31mred' }))) as typeof fetch;
    expect(await run([link], { ...deps(rig), fetch: styled, ask: undefined, terminal: false })).toBe(false);
    expect([...out, ...err].join('\n')).not.toContain('\u001b');
    expect(await run([link], deps(rig))).toBe(true);
    expect(unused()).toBe(0);
  });

  it('joins where nobody can be asked only with the value it printed, while that text still stands', async () => {
    const rig = unjoinedRig(), { link, unused } = await invited(rig);
    const cli = { ...deps(rig), ask: undefined, terminal: false };
    const value = () => /--accept ([0-9a-f]+)$/.exec(err.at(-1)!)![1]!;
    expect(await run([link], cli)).toBe(false);
    const first = value();
    await settingsWriter(rig.env.db).setLeaf('sharing.terms', 'Ask first.', 'test', Date.now());
    out.length = 0;
    expect(await run([link, '--accept', first], cli)).toBe(false);
    expect(out.join('\n')).toContain('Ask first.');
    expect({ unused: unused(), changed: value() !== first }).toEqual({ unused: 1, changed: true });
    expect(await run([link, '--accept', value()], cli)).toBe(true);
  });

  it('says an older server needs updating, and spends nothing', async () => {
    const rig = unjoinedRig(), { link, unused } = await invited(rig);
    // A server without the request answers it as any address it does not serve.
    const older = ((input: RequestInfo | URL, init?: RequestInit) => {
      const { pathname } = new URL(new Request(input, init).url);
      return rig.fetch((pathname === '/members/invitation' ? 'https://s/members/no-such-route' : input) as never, init);
    }) as typeof fetch;
    expect(await run([link], { ...deps(rig), fetch: older })).toBe(false);
    expect(err.join('\n')).toContain('administrator to update the server');
    expect(unused()).toBe(1);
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
});
