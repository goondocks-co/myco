/**
 * The home a capture invocation reads is the one the project is pinned to.
 *
 * A GUI-launched agent inherits no `MYCO_HOME` from any shell. Every one of its
 * hooks, and its MCP server, therefore resolved `~/.myco`, found no registry
 * entry for a project joined under another home, printed one line and exited 0 —
 * capture silently off, `hook_success` in the harness. These drive the entry
 * points with `MYCO_HOME` unset from a project carrying a trusted
 * `.myco/runtime.home` pin, and hold the precedence, the trust check, and the
 * count a missed membership leaves behind.
 */
import { trustProjectPin } from '@myco/paths/pin-trust.js';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveMycoHome } from '@myco/paths/home.js';
import { resolveMemberProjectRoot } from '@myco/member/credential.js';
import { readMissingMembership } from '@myco/member/no-membership.js';
import { runJoin } from '@myco/cli/member.js';
import { RUNTIME_HOME_FILENAME } from '@myco/paths/home.js';
import { spoolDirFor } from '@myco/member/spool.js';
import { mintMemberToken } from '@myco-server-worker/auth/tokens.js';
import { memberRig, tempMycoHome } from './helpers/server.js';
import { recordingFetch, registerTestMember, runHookWithHookRows as runHook } from './helpers/hooks.js';

const tmpDirs: string[] = [];
const originalCwd = process.cwd();
let savedMycoHome: string | undefined;
let savedHomeDir: string | undefined;
/** The `~` every unpinned resolution in this file falls back to, so nothing reaches the real one. */
let homeDir: string;

function tmpdir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** A project directory with a `runtime.home` pin, written at the mode a pin must have to be honoured. */
function pinnedProject(home: string, mode = 0o644): string {
  const project = tmpdir('myco-pinned-project-');
  fs.mkdirSync(path.join(project, '.myco'), { recursive: true });
  const pin = path.join(project, '.myco', 'runtime.home');
  fs.writeFileSync(pin, `${home}\n`, { mode: 0o600 });
  trustProjectPin(pin);
  fs.chmodSync(pin, mode);
  return project;
}

beforeEach(() => {
  savedMycoHome = process.env.MYCO_HOME;
  savedHomeDir = process.env.HOME;
  delete process.env.MYCO_HOME;
  homeDir = tmpdir('myco-fallback-homedir-');
  process.env.HOME = homeDir;
  delete process.env.MYCO_PIN_REFUSAL_REPORTED;
});

afterEach(() => {
  process.chdir(originalCwd);
  if (savedMycoHome === undefined) delete process.env.MYCO_HOME;
  else process.env.MYCO_HOME = savedMycoHome;
  if (savedHomeDir === undefined) delete process.env.HOME;
  else process.env.HOME = savedHomeDir;
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('a hook launched with no MYCO_HOME', () => {
  it('captures into the home the project pin names, from the directory the payload names', async () => {
    const home = tempMycoHome();
    tmpDirs.push(home);
    const project = pinnedProject(home);
    // The process runs somewhere else entirely: the payload's `cwd` is what
    // names the project, and the project's pin is what names the home.
    process.chdir(tmpdir('myco-elsewhere-'));
    const root = resolveMemberProjectRoot(project);
    const rig = await memberRig();
    registerTestMember({ mycoHome: home, token: rig.token, tokenId: rig.tokenId, expiresAt: rig.expiresAt, projectId: 'proj_1', root });
    const { fetch, requests } = recordingFetch(rig.fetch);

    const result = await runHook(
      'post-tool-use',
      { session_id: 'sess-pinned', cwd: project, tool_name: 'Read', tool_input: { file_path: '/a' } },
      { helpers: 'run', fetch, credential: 'registry', symbiont: 'windsurf' },
    );

    expect(result.stderr).not.toContain('no registry entry');
    expect(requests.map((r) => r.path)).toContain('/events');
    expect(rig.rows('events')).toBe(1);
    // The spool is under the pinned home, not under `~/.myco`.
    expect(fs.existsSync(spoolDirFor({ projectId: 'proj_1', serverUrl: 'https://member-test.invalid' }, home))).toBe(true);
  });

  it('ignores an untrusted pin, captures nothing, and counts the loss under the home it did resolve', async () => {
    const pinned = tempMycoHome();
    tmpDirs.push(pinned);
    // The membership is real and sits in the pinned home; the pin is group-writable.
    const project = pinnedProject(pinned, 0o664);
    process.chdir(project);
    const root = resolveMemberProjectRoot(project);
    const rig = await memberRig();
    registerTestMember({ mycoHome: pinned, token: mintMemberToken(), projectId: 'proj_1', root });
    const { fetch, requests } = recordingFetch(rig.fetch);

    const result = await runHook(
      'post-tool-use',
      { session_id: 'sess-untrusted', cwd: project, tool_name: 'Read', tool_input: { file_path: '/a' } },
      { fetch, credential: 'registry', symbiont: 'windsurf' },
    );

    expect(result.stderr).toContain('pin file mode 0664 is writable by group/other');
    expect(result.stderr).toContain('no registry entry');
    expect(requests).toEqual([]);
    expect(rig.rows('events')).toBe(0);
    // Counted in the fallback home the refusal left it in, not in the pinned one.
    expect(readMissingMembership(root, path.join(homeDir, '.myco'))).toMatchObject({ count: 1 });
    expect(readMissingMembership(root, pinned)).toBeNull();
  });
});

describe('a pin value that is not an absolute path', () => {
  it('is refused, so a pin committed into a repository cannot redirect a clone', () => {
    const project = tmpdir('myco-relative-pin-');
    fs.mkdirSync(path.join(project, '.myco'), { recursive: true });
    const pin = path.join(project, '.myco', 'runtime.home');
    fs.writeFileSync(pin, 'vendor/home\n');
    fs.chmodSync(pin, 0o644);
    trustProjectPin(pin);
    const refusals: string[] = [];
    expect(resolveMycoHome({ cwd: project, homeDir, env: {}, reportPinRefusal: (_p, reason) => { refusals.push(reason); } }))
      .toBe(path.join(homeDir, '.myco'));
    expect(refusals).toEqual(['home "vendor/home" is not an absolute path']);
  });
});

describe('`myco member join` under a non-default home', () => {
  /** A project directory a registration site will accept: `isSafeProjectRoot` wants a real repo. */
  const joinableProject = (prefix: string): string => {
    const project = tmpdir(prefix);
    fs.mkdirSync(path.join(project, '.myco'), { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
    return project;
  };

  const joinDeps = (project: string, home: string, out: string[]) => ({
    cwd: project,
    mycoHome: home,
    stdout: (l: string) => out.push(l),
    stderr: (l: string) => out.push(l),
    env: { MYCO_TEST_TOKEN: mintMemberToken() } as NodeJS.ProcessEnv,
    // Echoes each request, so a join is answered with the Project it named.
    fetch: (async (input: string, init?: RequestInit) => Response.json(JSON.parse(await new Request(input, init).text() || '{}'))) as never,
    packageRoot: project,
  });

  it('pins the project to that home, so its hooks find the membership with no environment', async () => {
    const home = tempMycoHome();
    tmpDirs.push(home);
    const project = joinableProject('myco-join-project-');
    const out: string[] = [];

    await runJoin(['https://srv.example', '--project', 'proj_1', '--token-env', 'MYCO_TEST_TOKEN'], joinDeps(project, home, out));

    const pin = path.join(project, '.myco', 'runtime.home');
    expect(fs.readFileSync(pin, 'utf-8').trim()).toBe(home);
    expect((fs.statSync(pin).mode & 0o777).toString(8)).toBe('644');
    expect(out.join('\n')).toContain(`pinned this project to ${home}`);
    // And the pin is what a hook with no environment now resolves.
    expect(resolveMycoHome({ cwd: project, homeDir, env: {} })).toBe(home);
  });

  it('refuses to overwrite a pin naming another home, and says how to settle it', async () => {
    const ours = tempMycoHome();
    const theirs = tmpdir('myco-other-home-');
    tmpDirs.push(ours);
    const project = joinableProject('myco-join-conflict-');
    const pin = path.join(project, '.myco', RUNTIME_HOME_FILENAME);
    fs.writeFileSync(pin, `${theirs}\n`, { mode: 0o644 });
    fs.chmodSync(pin, 0o644);
    trustProjectPin(pin);
    const out: string[] = [];

    await runJoin(['https://srv.example', '--project', 'proj_1', '--token-env', 'MYCO_TEST_TOKEN'], joinDeps(project, ours, out));

    // The dogfood hazard: `make dev-link` pinned this project, and a join under
    // another home must not silently move every CLI call and hook in it.
    expect(fs.readFileSync(pin, 'utf-8').trim()).toBe(theirs);
    const said = out.join('\n');
    expect(said).toContain(theirs);
    expect(said).toContain(`MYCO_HOME=${theirs} myco member join`);
    expect(said).toContain('leave --purge');
    expect(process.exitCode).toBe(2);
    process.exitCode = 0;
  });
});
