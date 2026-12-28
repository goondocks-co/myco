/**
 * Global member provisioning preserves foreign hooks and harness settings.
 * Settings prints the same hook block; join validates membership, and leave
 * preserves repository-level harness files.
 */
import { joinRefusalsDir } from '@myco/member/join-code.js';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runJoin, runLeave } from '@myco/cli/member.js';
import { readRegistryEntry } from '@myco/member/registry.js';
import { MemberSpool } from '@myco/member/spool.js';
import { readProvisionRecord } from '@myco/symbionts/member-provision-record.js';
import { hookCommands } from '@myco/symbionts/member-hooks.js';
import { LifecycleLock } from '@myco/utils/lifecycle-lock.js';
import { bindSandboxChildHome } from '../../scripts/test-environment.ts';
import { memberRig, type MemberRig } from './helpers/server.js';
import { recordingPlatform } from './helpers/service-platform.js';

const PKG_ROOT = path.resolve(__dirname, '..', '..', 'packages', 'myco');
const MEMBER_TARGET = path.join('.claude', 'settings.json');
const PROJECT = 'proj_1';

let mycoHome: string;
let home: string;
let projectRoot: string;
let fixtureRoot: string;
let restoreHome: () => void;

/**
 * A repository whose only ignore rules are its own. `git check-ignore` reads
 * the developer's global excludes file (`~/.config/git/ignore`) whatever HOME
 * says, so a repo-local `core.excludesFile` is what makes "is this ignored?"
 * mean the same thing on every machine.
 */
function initRepo(root: string): void {
  execFileSync('git', ['init', '-q'], { cwd: root });
  const empty = path.join(root, '.git', 'empty-excludes');
  fs.writeFileSync(empty, '');
  execFileSync('git', ['config', 'core.excludesFile', empty], { cwd: root });
}

beforeEach(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-member-provisioning-'));
  home = path.join(fixtureRoot, 'home');
  mycoHome = path.join(home, '.myco');
  projectRoot = path.join(fixtureRoot, 'project');
  fs.mkdirSync(mycoHome, { recursive: true });
  fs.mkdirSync(projectRoot);
  fs.writeFileSync(path.join(mycoHome, 'machine_id'), 'm1');
  restoreHome = bindSandboxChildHome(fixtureRoot, { HOME: home, MYCO_HOME: mycoHome });
});
afterEach(() => {
  restoreHome();
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('myco member join / leave', () => {
  let rig: MemberRig;
  // A member joins a repository: `--root` must name a real project root.
  beforeEach(async () => { rig = await memberRig(); initRepo(projectRoot); });

  const workerFor = (platform = recordingPlatform()) => ({
    mycoHome, home, platform: 'darwin' as const, binaryPath: path.join(home, '.myco', 'bin', 'myco'), runner: platform.runner,
    detect: () => [{ id: 'codex', installed: true, authenticated: true }],
    ownDeploymentUrls: async () => [], harnessDirs: () => [], lockDir: path.join(home, 'locks'),
  });

  const join = (args: string[], deps: Record<string, unknown> = {}) =>
    runJoin(args, { mycoHome, cwd: projectRoot, fetch: rig.fetch, packageRoot: PKG_ROOT, stdout: () => {}, stderr: () => {},
      worker: workerFor(), ...deps });

  it('joins the Project it names on the server first, then records the entry and provisions the agent', async () => {
    const platform = recordingPlatform();
    const seen: string[] = [];
    const watching = async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      seen.push(`${req.method} ${new URL(req.url).pathname}`);
      return rig.fetch(req);
    };
    const out: string[] = [];

    const entry = await join(['https://server.example', '--project', PROJECT, '--token-env', 'JOIN_TOKEN', '--root', projectRoot, '--provision', 'claude-code'], {
      fetch: watching, env: { JOIN_TOKEN: rig.token }, stdout: (l: string) => out.push(l), worker: workerFor(platform),
    });

    // The health check, the join itself, the Project's blocks previewed for the cache (recorded for no session), and the
    // read of this machine's settings the join caches (#1393).
    expect(seen).toEqual(['GET /health', 'POST /members/projects/resolve', 'POST /context/session', 'POST /context/session', 'POST /members/settings']);
    expect(platform.commands).toEqual([]);
    expect(entry!.token).toBe(rig.token);
    expect(readRegistryEntry(projectRoot, mycoHome)!.projectId).toBe(PROJECT);
    expect(out.join('\n')).toContain(`joined ${PROJECT} at https://server.example`);
    expect(out.join('\n')).toContain('provisioned Claude Code');
    expect(readProvisionRecord(mycoHome)?.agents).toEqual(['claude-code']);
    expect(hookCommands(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).hooks).length).toBeGreaterThan(0);
    // Nothing the join printed carries the token.
    expect(out.join('\n')).not.toContain(rig.token);
  });

  it('joins nothing on a server that answers with another Project than the one named', async () => {
    const err: string[] = [];
    // A server from before joining by id does not read it and places the remote itself.
    const earlier = async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      if (new URL(req.url).pathname !== '/members/projects/resolve') return rig.fetch(req);
      const { projectId: _named, ...body } = await req.json() as Record<string, unknown>;
      return rig.fetch(new Request(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(body) }));
    };
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/earlier.git'], { cwd: projectRoot });
    expect(await join(['https://server.example', '--project', PROJECT, '--token-stdin', '--root', projectRoot], {
      fetch: earlier, stdin: () => rig.token, stderr: (l: string) => err.push(l) })).toBeNull();
    expect(err.join('\n')).toContain('Update the server, then join again.');
    expect(readRegistryEntry(projectRoot, mycoHome)).toBeNull();
    process.exitCode = 0;
  });

  it('takes the token from stdin and never from a flag', async () => {
    const err: string[] = [];
    const entry = await join(['https://server.example', '--project', PROJECT, '--token-stdin', '--root', projectRoot], {
      stdin: () => `${rig.token}\n`,
    });
    expect(entry!.token).toBe(rig.token);

    // A flag that would carry the token is not a flag this op has.
    expect(await join(['https://server.example', '--project', PROJECT, '--token', rig.token], { stderr: (l: string) => err.push(l) })).toBeNull();
    expect(err.join('\n')).toContain('unknown option --token');
    // The refusal never echoes what was typed after the flag.
    expect(err.join('\n')).not.toContain(rig.token);
    expect(await join(['https://server.example', '--project', PROJECT, `--token=${rig.token}`], { stderr: (l: string) => err.push(l) })).toBeNull();
    expect(err.join('\n')).not.toContain(rig.token);
    expect(process.exitCode).toBe(2);
    process.exitCode = 0;
  });

  it('refuses plain http off this machine\'s loopback, a bad token, both token sources, and neither', async () => {
    const err: string[] = [];
    const deps = { stderr: (l: string) => err.push(l) };
    expect(await join(['http://server.example', '--project', PROJECT, '--token-stdin'], { ...deps, stdin: () => rig.token })).toBeNull();
    expect(await join(['https://server.example', '--project', PROJECT, '--token-stdin'], { ...deps, stdin: () => 'not-a-token' })).toBeNull();
    expect(await join(['https://server.example', '--project', PROJECT, '--token-stdin', '--token-env', 'X'], { ...deps, stdin: () => rig.token })).toBeNull();
    expect(await join(['https://server.example', '--project', PROJECT], deps)).toBeNull();
    expect(err.join('\n')).toContain("http://server.example is not a server URL a member accepts (https, or http on this machine's loopback)");
    expect(err.join('\n')).toContain('that is not a member token');
    expect(err.join('\n')).toContain('exactly one of --token-stdin or --token-env');
    expect(readRegistryEntry(projectRoot, mycoHome)).toBeNull();
    process.exitCode = 0;
  });

  it('leave forgets the membership and purge removes its spool while preserving global hooks for other projects', async () => {
    await join(['https://server.example', '--project', PROJECT, '--token-env', 'JOIN_TOKEN', '--root', projectRoot, '--provision', 'claude-code'], { env: { JOIN_TOKEN: rig.token } });
    const spool = new MemberSpool({ projectId: PROJECT, serverUrl: 'https://server.example' }, { mycoHome });
    fs.writeFileSync(path.join(spool.dir, 'sess-keep.jsonl'), '{}\n');
    const out: string[] = [];
    const deps = { mycoHome, cwd: projectRoot, fetch: rig.fetch, packageRoot: PKG_ROOT, stdout: (l: string) => out.push(l), stderr: () => {} };

    expect(await runLeave([], deps)).toBe(true);
    expect(readRegistryEntry(projectRoot, mycoHome)).toBeNull();
    expect(fs.existsSync(path.join(spool.dir, 'sess-keep.jsonl'))).toBe(true);
    expect(out.join('\n')).toContain('spool kept');

    // Re-join, then purge: the spool and the provisioned hooks both go.
    await join(['https://server.example', '--project', PROJECT, '--token-env', 'JOIN_TOKEN', '--root', projectRoot], { env: { JOIN_TOKEN: rig.token } });
    out.length = 0;
    fs.mkdirSync(joinRefusalsDir(mycoHome), { recursive: true });
    fs.writeFileSync(path.join(joinRefusalsDir(mycoHome), 'refused.json'), '{}');
    // A helper still delivering keeps the folder; the command the refusal names discards it once that helper has ended.
    // So does a folder whose connection cannot be read: it may be connected to the same Project.
    const unread = path.join(mycoHome, 'member', 'projects', `${'a'.repeat(16)}.json`);
    fs.writeFileSync(unread, '{', { mode: 0o600 });
    expect(await runLeave(['--purge'], { ...deps, stderr: deps.stdout })).toBe(false);
    expect(fs.existsSync(path.join(spool.dir, 'sess-keep.jsonl'))).toBe(true);
    fs.rmSync(unread);
    await join(['https://server.example', '--project', PROJECT, '--token-env', 'JOIN_TOKEN', '--root', projectRoot], { env: { JOIN_TOKEN: rig.token } });
    const helper = LifecycleLock.acquire(path.join(spool.dir, 'helper.lock'));
    expect(await runLeave(['--purge'], { ...deps, stderr: deps.stdout, helperEndMs: 20 })).toBe(false);
    expect(fs.existsSync(path.join(spool.dir, 'sess-keep.jsonl'))).toBe(true);
    process.exitCode = 0;
    if (helper.acquired) helper.lock.release();
    const again = /spool kept.*`myco member leave (.*)`/.exec(out.join('\n'))![1]!;
    expect(await runLeave(again.split(' '), deps)).toBe(true);
    expect(fs.existsSync(spool.dir)).toBe(false);
    expect(fs.existsSync(joinRefusalsDir(mycoHome))).toBe(false);
    expect(fs.existsSync(path.join(projectRoot, MEMBER_TARGET))).toBe(false);
    expect(fs.existsSync(path.join(home, '.claude', 'settings.json'))).toBe(true);
  });
});
