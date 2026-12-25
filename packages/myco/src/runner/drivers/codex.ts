import { sourceAccess } from './source-access.js';
import { accountingEvents } from '../accounting.js';
/**
 * Codex, driven natively.
 *
 * `--json` writes one event per line and `turn.completed` is the terminal one,
 * carrying the turn's own token counts. Two shapes need care. An `error` item
 * arrives in the same stream as ordinary items and does **not** end the turn or
 * change the exit status, so treating one as a failure would fail runs that
 * completed.
 *
 * Isolation is a redirected configuration home rather than a flag: naming MCP
 * servers on the command line adds them to the servers the host already
 * configured, and a run's tools must be the run's alone. The redirect is
 * additive over the machine's own home rather than a replacement of it, because
 * that home holds the login as well as the configuration: a home holding only
 * the run's server is a run with no login, and the harness fails its turn on a
 * 401 from the model's API on a machine that is signed in.
 */
import type { WorkerUsage } from '@goondocks/myco-shared/worker-usage';
import { codexLaunchIdentity, codexSessionIdentity } from './codex-session.js';
import { execFile, execFileSync } from '@goondocks/myco-shared/child-process';
import nodeFs from 'node:fs';
const { existsSync, linkSync, lstatSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } = nodeFs;
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, sep } from 'node:path';
import { parse, stringify, type TomlTableWithoutBigInt } from 'smol-toml';
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import { codexInstallationRefusal, type CodexInstallationRule } from '@goondocks/myco-shared/setup-guidance';
import { locate } from '../detect.js';
import { credentialFile, harnessById, type Harness } from '../harnesses.js';
import type { Driver, Launch, LaunchSpec, RunEvent, RunSpec } from '../events.js';
import { MCP_SERVER_NAME } from '../mcp-config.js';
import { workerLogLine } from '../log.js';
import { namesAnotherLogin, omittedBy } from './named-login.js';
import { freshRunHome, runHomeName } from './run-home.js';
import { confinedGitEnv } from './source-git.js';
import { resolveHomeDir, resolveMycoHome } from '../../paths/home.js';
import { programNamedBy, startable } from '@myco/utils/startable.js';
import { codexDeviceSignIn, LOGIN_IN_A_FILE, offersDeviceSignIn } from './codex-sign-in.js';
import { jsonLines, numberOf, recordOf, startHarness, stringOf } from './stream.js';

/** The table every MCP server this harness reads is declared under. */
const MCP_TABLE = 'mcp_servers';
/** The variable a Deployment hands this harness's key in. */
const CREDENTIAL_VARIABLE = HARNESS_CREDENTIALS.codex.variables[0]!;
/** The field this harness reads a key from in its login file, which is the only form it takes one in. */
const LOGIN_KEY_FIELD = 'OPENAI_API_KEY';

/** The key the Deployment handed, or null where it handed none. */
function storedKey(spec: LaunchSpec): string | null {
  const key = spec.credentialEnv[CREDENTIAL_VARIABLE];
  return key === undefined || key === '' ? null : key;
}

/**
 * What the run signs in as, in the home the run reads.
 *
 * A Deployment that holds a key for this harness is the run's login, and it has
 * to be written as a login: this harness reads a key from its login file and
 * not from the environment, so a key left in the environment alone signs
 * nothing in. The machine's own login is carried only where the Deployment
 * holds none — that slot is shared, so a Deployment holding a key for something
 * else entirely would otherwise take a signed-in machine's runs away from it.
 *
 * The machine's login is linked rather than copied: this harness writes its
 * login file in place, so a token it refreshes lands in the file the machine
 * signs in with rather than in a copy this then deletes, and no second copy of
 * a credential is written for anything to read. The runner's own sign-in, for a job that names one, is linked the same way.
 */
function carryLogin(home: string, spec: LaunchSpec, harness: Harness): void {
  const key = storedKey(spec);
  if (key !== null) {
    writeFileSync(join(home, 'auth.json'), `${JSON.stringify({ [LOGIN_KEY_FIELD]: key }, null, 2)}\n`, { mode: 0o600 });
    return;
  }
  // A job that names a stored login runs on that or on none.
  if (spec.login?.source === 'stored') return;
  const login = spec.login?.source === 'runner' ? spec.login.file : credentialFile(harness);
  if (login !== null && existsSync(login)) linkLogin(login, join(home, 'auth.json'));
}

/** Windows gives symbolic links to administrators only. A hard link is the same file too, and needs no such right. */
function linkLogin(login: string, at: string): void {
  try { symlinkSync(login, at); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    linkSync(realpathSync(login), at);
  }
}

/**
 * What `activeDeveloperDir` reads of the machine: the system it runs on, the
 * directory `xcode-select` names, what a path is and who owns it, and the
 * user's home. A test hands one of its own, so the checks below run on every
 * system rather than on macOS alone.
 */
export interface DeveloperDirProbe {
  platform: NodeJS.Platform;
  /** The directory the system names as the active developer directory, or null where it names none. */
  select(): string | null;
  /** A path's owner, permission bits and kind, or null where there is nothing at it. */
  stat(path: string): { uid: number; mode: number; directory: boolean; file: boolean } | null;
  /** The physical path of a path, which throws where there is nothing at it. */
  realpath(path: string): string;
  home: string;
  /** The user the worker runs as, who may own a developer directory it installed itself. */
  uid: number;
  /** The directories holding a secret no run may read: this harness's login directory and the Myco home. */
  closed: readonly string[];
}

/** The machine itself, as `activeDeveloperDir` reads it. */
export const SYSTEM_DEVELOPER_DIR_PROBE: DeveloperDirProbe = {
  platform: process.platform,
  select() {
    try {
      const selected = execFileSync('/usr/bin/xcode-select', ['-p'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      return selected === '' ? null : selected;
    } catch {
      return null;
    }
  },
  stat(path) {
    try {
      const found = statSync(path);
      return { uid: found.uid, mode: found.mode, directory: found.isDirectory(), file: found.isFile() };
    } catch {
      return null;
    }
  },
  realpath: (path) => realpathSync(path),
  get home() { return homedir(); },
  uid: process.getuid?.() ?? -1,
  get closed() {
    const login = credentialFile(harnessById('codex')!);
    return [...(login === null ? [] : [dirname(login)]), resolveMycoHome()];
  },
};

/** The permission bits that let a group or everyone write a path. */
const WRITABLE_BY_OTHERS = 0o022;

/** Whether `path` is `root` or lies beneath it. */
function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/**
 * The developer directory macOS runs `git` from, when it is safe to let a
 * source run read, or which check it failed: `/usr/bin/git` is a shim that
 * finds the real program under the active developer directory, and fails
 * before it reads anything when the sandbox hides that directory.
 *
 * Which directory that is, is the user's to choose (`xcode-select -s`,
 * `DEVELOPER_DIR`), and whatever it names the run's commands may read. So the
 * directory is granted only where it is a developer directory and nothing
 * more: a directory owned by root or by the user the worker runs as (an Xcode
 * installed from a `.xip`, a disk image or `xcodes` is the user's), that
 * nobody else can write, holding `usr/bin/git`, that is neither the root of
 * the filesystem nor the user's home, the run's own directory or a directory
 * above either — a grant of any of those reads what the rest of the profile
 * closes — and that neither is nor holds a directory in `closed`: a user's own
 * directory can sit in the home, and a `usr/bin/git` placed in the harness's
 * login directory would otherwise grant the run its login. `refused` is null on any other system and where none is selected,
 * which fail no check.
 */
export function developerDirVerdict(runDir: string, probe: DeveloperDirProbe = SYSTEM_DEVELOPER_DIR_PROBE): { dir: string } | { dir: null; refused: string | null } {
  if (probe.platform !== 'darwin') return { dir: null, refused: null };
  const selected = probe.select();
  if (selected === null) return { dir: null, refused: null };
  let dir: string;
  let home: string;
  let run: string;
  try {
    dir = probe.realpath(selected);
    home = probe.realpath(probe.home);
    run = probe.realpath(runDir);
  } catch {
    return { dir: null, refused: `${selected}, or the home or run directory, has no physical path` };
  }
  const found = probe.stat(dir);
  if (found === null || !found.directory) return { dir: null, refused: `${dir} is not a directory` };
  if (found.uid !== 0 && found.uid !== probe.uid) return { dir: null, refused: `${dir} is owned by neither root nor the user this worker runs as` };
  if ((found.mode & WRITABLE_BY_OTHERS) !== 0) return { dir: null, refused: `${dir} is writable by its group or others` };
  if (dir === sep || within(home, dir) || within(run, dir)) return { dir: null, refused: `${dir} is the filesystem root or holds the home or the run's directory` };
  const physical = (path: string): string => { try { return probe.realpath(path); } catch { return path; } };
  if (probe.closed.some((closed) => within(physical(closed), dir))) return { dir: null, refused: `${dir} is or holds the harness login's directory or the Myco home` };
  const git = probe.stat(join(dir, 'usr', 'bin', 'git'));
  return git !== null && git.file ? { dir } : { dir: null, refused: `${dir} holds no usr/bin/git` };
}

/** The developer directory a source run may read, or null (`developerDirVerdict`). */
export function activeDeveloperDir(runDir: string, probe: DeveloperDirProbe = SYSTEM_DEVELOPER_DIR_PROBE): string | null {
  return developerDirVerdict(runDir, probe).dir;
}

/** The permission profile a run's commands run under, and the only one its configuration defines. */
export const RUN_PERMISSIONS = 'myco_run';

/** An intended path retains its physical existing ancestors; dangling links are refused. */
function intendedPhysicalPath(path: string): string {
  try { return realpathSync(path); } catch (error) {
    if (recordOf(error)?.code !== 'ENOENT' || dirname(path) === path) throw error;
    try { lstatSync(path); } catch (missing) {
      if (recordOf(missing)?.code !== 'ENOENT') throw missing;
      return join(intendedPhysicalPath(dirname(path)), basename(path));
    }
    throw error;
  }
}

export interface CodexInstallationContext {
  runDir: string;
  codexHome: string;
  home?: string;
  mycoHome?: string;
  codexLogin?: string | null;
  tempDirs?: readonly string[];
}

export type CodexInstallationVerdict = { ok: true } | { ok: false; directory: string; rule: CodexInstallationRule };

/** The physical runtime directories, including npm's package beside a bin shim. */
function installationPaths(installed: string): { executable: string; directories: string[] } {
  const executable = realpathSync(process.platform === 'win32' ? programNamedBy(installed) : installed);
  const directory = dirname(executable);
  const packageRoot = dirname(directory);
  const manifest = join(packageRoot, 'package.json');
  const packageInstall = existsSync(manifest) && recordOf(JSON.parse(readFileSync(manifest, 'utf8')))?.name === '@openai/codex';
  const directories = [directory, ...(packageInstall ? [realpathSync(packageRoot)] : [])];
  return { executable, directories };
}

/** The one sandbox of Codex's three on Windows that holds a command to the reads it was given. The others refuse such a profile. */
const WINDOWS_SANDBOX = 'mxc';
const SANDBOX_PROBE_TIMEOUT_MS = 10_000;
const SANDBOX_RETRY_MS = 5 * 60_000;
const sandboxed = new Map<string, { holds: boolean; at: number }>();

/**
 * Whether Codex can hold a run's commands to its files here: always but on Windows, where it depends on the Windows
 * build and on Codex. It is asked by running nothing in that sandbox, with no model, once per program file; a refusal is
 * asked again later, since an update of either can lift it.
 */
export async function codexSandboxHolds(installed: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (process.platform !== 'win32') return true;
  const key = `${installed}|${statSync(installed).mtimeMs}`;
  const known = sandboxed.get(key);
  if (known !== undefined && (known.holds || Date.now() - known.at < SANDBOX_RETRY_MS)) return known.holds;
  const program = startable(installed, ['-c', `windows.sandbox=${WINDOWS_SANDBOX}`, '-c', `default_permissions=${RUN_PERMISSIONS}`,
    '-c', `permissions.${RUN_PERMISSIONS}.filesystem.:minimal=read`, 'sandbox', '--', 'cmd', '/c', 'exit', '0'], env);
  // Asked with no settings of the person's, as a run drops those that would change the answer.
  const home = nodeFs.mkdtempSync(join(tmpdir(), 'myco-codex-'));
  const holds = await new Promise<boolean>((resolve) => {
    execFile(program.command, program.args, { env: { ...env, CODEX_HOME: home }, timeout: SANDBOX_PROBE_TIMEOUT_MS }, (error) => { resolve(error === null); });
  });
  try { nodeFs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }); } catch { /* an empty temporary folder */ }
  sandboxed.set(key, { holds, at: Date.now() });
  return holds;
}

/** Whether granting an installation's runtime files exposes a protected directory. */
export function codexInstallationVerdict(installed: string | null, ctx: CodexInstallationContext): CodexInstallationVerdict {
  if (installed === null) return { ok: true };
  const { directories } = installationPaths(installed);
  return installationDirectoryVerdict(directories, ctx);
}

function installationDirectoryVerdict(directories: readonly string[], ctx: CodexInstallationContext): CodexInstallationVerdict {
  const systemTemps = process.platform === 'win32' ? [] : ['/tmp', '/var/tmp'].filter(existsSync);
  const login = ctx.codexLogin === undefined ? credentialFile(harnessById('codex')!) : ctx.codexLogin;
  const ancestors: Array<[CodexInstallationRule, string]> = [
    ['contains-home', ctx.home ?? resolveHomeDir()],
    ['contains-run', ctx.runDir],
    ['contains-run', ctx.codexHome],
    ...(ctx.tempDirs ?? [tmpdir(), ...systemTemps]).map((dir): [CodexInstallationRule, string] => ['contains-temp', dir]),
  ];
  const protectedHomes: Array<[CodexInstallationRule, string]> = [
    ...(login === null ? [] : [['overlaps-codex-login', dirname(login)] as [CodexInstallationRule, string]]),
    ['overlaps-myco-home', ctx.mycoHome ?? resolveMycoHome()],
    ['overlaps-codex-home', ctx.codexHome],
  ];
  const physicalAncestors = ancestors.map(([rule, dir]) => [rule, intendedPhysicalPath(dir)] as const);
  const physicalHomes = protectedHomes.map(([rule, dir]) => [rule, intendedPhysicalPath(dir)] as const);
  for (const directory of directories) {
    if (dirname(directory) === directory) return { ok: false, directory, rule: 'root' };
    const ancestor = physicalAncestors.find(([, dir]) => within(dir, directory));
    if (ancestor !== undefined) return { ok: false, directory, rule: ancestor[0] };
    const protectedHome = physicalHomes.find(([rule, dir]) => within(dir, directory)
      || (within(directory, dir) && !(rule === 'overlaps-codex-login' && standaloneRelease(directory, dir, login, physicalHomes.map(([, home]) => home)))));
    if (protectedHome !== undefined) return { ok: false, directory, rule: protectedHome[0] };
  }
  return { ok: true };
}

/** Where Codex's own installer puts each release, under its login folder. */
const STANDALONE_RELEASES = ['packages', 'standalone', 'releases'] as const;
/** The most entries a standalone release folder may hold for its links to be checked. */
const STANDALONE_RELEASE_MAX_ENTRIES = 4096;

/**
 * Whether `directory` lies strictly inside one release folder of Codex's standalone install under the login folder
 * `loginDir`, holds neither the login file nor a protected home, holds no link that leads outside itself and no other
 * name for the login file. The login file is resolved here, where the exemption is considered, and only here: one that
 * can't be resolved (a dangling link) refuses the exemption and nothing else.
 */
function standaloneRelease(directory: string, loginDir: string, loginFile: string | null, homes: readonly string[]): boolean {
  if (directory === loginDir) return false;
  const parts = directory.slice(loginDir.length).split(sep).filter(Boolean);
  if (parts.length < STANDALONE_RELEASES.length + 1 || STANDALONE_RELEASES.some((part, index) => parts[index] !== part)) return false;
  const login = loginFile === null ? null : loginIdentity(loginFile);
  if (login === undefined) return false;
  if ((login !== null && within(login.path, directory)) || homes.some((home) => within(home, directory))) return false;
  return linksStayInside(directory, login?.file ?? null);
}

/**
 * The login file's physical path, and its device and inode where it exists; `undefined` where it can't be resolved,
 * as a dangling link can't.
 */
function loginIdentity(loginFile: string): { path: string; file: { dev: number; ino: number } | null } | undefined {
  try {
    const path = intendedPhysicalPath(loginFile);
    try {
      const { dev, ino } = lstatSync(path);
      return { path, file: { dev, ino } };
    } catch (error) {
      return recordOf(error)?.code === 'ENOENT' ? { path, file: null } : undefined;
    }
  } catch { return undefined; }
}

/**
 * Whether every symbolic link under `root` resolves inside `root`, and no entry is another name (a hard link) for the
 * file `login` identifies, within a bounded walk.
 */
function linksStayInside(root: string, login: { dev: number; ino: number } | null): boolean {
  const pending = [root];
  let seen = 0;
  while (pending.length > 0) {
    const dir = pending.pop()!;
    for (const name of nodeFs.readdirSync(dir)) {
      if (++seen > STANDALONE_RELEASE_MAX_ENTRIES) return false;
      const path = join(dir, name);
      const entry = lstatSync(path);
      if (entry.isSymbolicLink()) {
        let target: string;
        try { target = realpathSync(path); } catch { return false; }
        if (!within(target, root)) return false;
      } else if (entry.isDirectory()) pending.push(path);
      else if (login !== null && entry.dev === login.dev && entry.ino === login.ino) return false;
    }
  }
  return true;
}

/** The executable and runtime files admitted by the shared installation verdict. */
function installationReads(installed: string | null, run: string, home: string): Record<string, string> {
  if (installed === null) return {};
  const { executable, directories } = installationPaths(installed);
  const verdict = installationDirectoryVerdict(directories, { runDir: run, codexHome: home });
  if (!verdict.ok) throw new Error(codexInstallationRefusal(verdict.directory, verdict.rule));
  return { [installed]: 'read', [executable]: 'read', ...Object.fromEntries(directories.map((dir) => [dir, 'read'])) };
}

/**
 * What a run's commands may touch, as the harness's sandbox holds them to it.
 *
 * This harness never asks before a call and the run's grant does not reach it,
 * so the sandbox is the run's whole bound: a command reads the system's own
 * minimal set and the declared source inputs, and writes nothing (a source run) or
 * only the run's directory; the temporary directories every command could
 * otherwise read and write are closed. Within the run's directory, the run's
 * configuration home and its MCP configuration are closed as well: they hold
 * the run's credentials, which are the harness's to read and not its
 * commands'. The harness's own program is readable at the path PATH
 * finds it at and its physical installed path, since the harness runs a helper
 * of its own inside the same sandbox, by the path it was started with, to read
 * the run's instructions; it is started by its physical path (`codexLaunch`). A source run on macOS reads the active developer
 * directory as well, since the system's `git` runs from it
 * (`activeDeveloperDir`); no other run runs `git`, so no other run is given it.
 * A command reaches no network. Paths are physical, since the sandbox judges
 * the path a file really has.
 */

export function runFilesystem(spec: LaunchSpec, home: string, installed: string | null, developerDir: string | null): Record<string, string> {
  if (spec.sourceReadOnly === true && spec.sourceFilesOnly === true) throw new Error('Codex has no dedicated file tools for shell-free knowledge validation.');
  const source = spec.sourceReadOnly === true;
  const inputs = source ? sourceAccess(spec.scratchDir) : null;
  return {
    ':minimal': 'read',
    ':slash_tmp': 'deny',
    ':tmpdir': 'deny',
    ...installationReads(installed, spec.scratchDir, home),
    ...(source && developerDir !== null ? { [developerDir]: 'read' } : {}),
    [realpathSync(spec.scratchDir)]: source ? 'deny' : 'write',
    ...(inputs === null ? {} : { [inputs.root]: 'read', ...Object.fromEntries(inputs.files.map((file) => [file, 'read'])) }),
    [realpathSync(home)]: 'deny',
    ...(spec.mcpConfigPath === undefined ? {} : { [realpathSync(spec.mcpConfigPath)]: 'deny' }),
  };
}

/**
 * The harness features a run never has, whatever the machine turned on: each
 * acts outside the sandbox `runFilesystem` describes or outside the run's
 * tools. Connectors and plugins bring tools and servers of their own, and so
 * do the features that install or suggest them. The browser and computer
 * features drive programs outside the sandbox. Image viewing reads a file in
 * the harness's own process rather than through a sandboxed command, and image
 * generation calls a service the run was not given. Hooks run the machine's
 * own commands at points in the turn.
 */
export const RUN_FEATURES_OFF = [
  'apps',
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'computer_use',
  'hooks',
  'image_generation',
  'in_app_browser',
  'in_app_local_automation',
  'plugins',
  'remote_plugin',
  'skill_mcp_dependency_install',
  'tool_suggest',
  'view_image',
] as const;

/**
 * Which of the harness's environment its commands see: its own default, which
 * leaves out every variable named like a key, secret or token. The harness's
 * environment holds the run's credential where the Deployment handed one, and
 * a machine policy that keeps those variables would hand it to every command.
 */
export const RUN_SHELL_ENVIRONMENT = { inherit: 'all', ignore_default_excludes: false } as const;

/**
 * What a source run's commands are told besides, so its `git` runs in the
 * sandbox: the sandbox hides the user's home, and Git stops at a global
 * configuration it cannot open rather than reading on without it, and warns at
 * an ignore or attributes file it cannot open, so a run's Git runs under the
 * confinement the other harnesses' `git` sets (`confinedGitEnv`) and reads the
 * checkout's own configuration and nothing of the machine's. On
 * macOS the shim is pointed at the developer directory the run was granted,
 * so the directory it runs from is the one `activeDeveloperDir` checked, and
 * that directory's own `git` comes first on PATH, which holds only in a shell
 * that is not a login shell (`allow_login_shell`). No other run runs `git`, so
 * no other run is told any of it.
 */
export function sourceGitEnvironment(developerDir: string | null, path: string = process.env.PATH ?? ''): Record<string, string> {
  return {
    ...confinedGitEnv(),
    ...(developerDir === null ? {} : {
      DEVELOPER_DIR: developerDir,
      // Its own `git` first: the `/usr/bin` shim runs xcrun, which warns on every call that it cannot write its cache
      // in the temporary directory the sandbox closes.
      PATH: path === '' ? join(developerDir, 'usr', 'bin') : `${join(developerDir, 'usr', 'bin')}${delimiter}${path}`,
    }),
  };
}

/**
 * The configuration the run reads: the machine's own, with the run's MCP server
 * in place of every other and the settings a queued run cannot inherit.
 *
 * What the operator set is what a run on their machine behaves under, and it is
 * carried as it stands — `[model_providers]` and the headers one can hold
 * included, into a directory only the worker's user can read. Their servers are
 * the exception: a run's tools are the run's alone, and a server the operator
 * configured carries the operator's own headers besides.
 *
 * The rest are the run's rather than the machine's. There is nobody at a
 * terminal to answer an approval, so a run that asked for one would hang until
 * its budget ended it. A run queued from elsewhere is bounded by the sandbox
 * `runFilesystem` describes, rather than by what an operator allows themselves
 * sitting in front of the machine: `danger-full-access` on a laptop is a setting
 * for the person holding it, and so is any permission profile they defined. The
 * harness's own web search, which no sandbox holds, is off, as are the features
 * in `RUN_FEATURES_OFF`, and its commands see the environment
 * `RUN_SHELL_ENVIRONMENT` describes rather than the machine's policy.
 *
 * It is read and written through a parser: this file is the operator's, and a
 * scan for the lines that look like server declarations mistakes a multi-line
 * string that contains one for the real thing.
 */
function runConfig(spec: LaunchSpec, harness: Harness, installed: string | null, home: string, probe: DeveloperDirProbe, log: (line: string) => void): string {
  const login = credentialFile(harness);
  // A harness keeps its login inside its configuration home, so the directory
  // holding the declared login file is the home this run is additive over.
  const machinePath = login === null ? null : join(dirname(login), 'config.toml');
  // A login that is not the machine's starts from no settings: the person's can name a provider and a key of their own.
  const machine = (!namesAnotherLogin(spec) && machinePath !== null && existsSync(machinePath)
    ? parse(readFileSync(machinePath, 'utf8'))
    : {}) as Record<string, unknown>;
  const profile = typeof machine.profile === 'string' ? recordOf(recordOf(machine.profiles)?.[machine.profile]) : null;
  for (const key of ['model', 'model_provider']) {
    if (profile?.[key] !== undefined) machine[key] = profile[key];
  }
  // The run config has no active machine profile after its provider choice is carried to the root.
  delete machine.profile;
  delete machine.profiles;
  if (spec.profile !== undefined) {
    machine.model = spec.profile.model;
    if (spec.profile.effort === null) delete machine.model_reasoning_effort;
    else machine.model_reasoning_effort = spec.profile.effort;
  }
  if (namesAnotherLogin(spec)) Object.assign(machine, LOGIN_IN_A_FILE);
  machine.approval_policy = 'never';
  // The run's permission profile is the run's whole sandbox, so the machine's
  // own sandbox settings are dropped rather than left beside it.
  delete machine.sandbox_mode;
  delete machine.sandbox_workspace_write;
  // A folder the person trusts lends its own settings file to whatever runs below it, and that file could open the run's sandbox.
  delete machine.projects;
  machine.default_permissions = RUN_PERMISSIONS;
  if (process.platform === 'win32') machine.windows = { ...recordOf(machine.windows), sandbox: WINDOWS_SANDBOX };
  const source = spec.sourceReadOnly === true;
  const verdict = source ? developerDirVerdict(spec.scratchDir, probe) : { dir: null, refused: null };
  if (verdict.dir === null && verdict.refused !== null) log(`a source run's git cannot run here, so the run reads no git history: ${verdict.refused}`);
  const developerDir = verdict.dir;
  machine.permissions = { [RUN_PERMISSIONS]: { filesystem: runFilesystem(spec, home, installed, developerDir) } };
  machine.web_search = 'disabled';
  machine.features = { ...recordOf(machine.features), ...Object.fromEntries(RUN_FEATURES_OFF.map((feature) => [feature, false])) };
  machine.shell_environment_policy = { ...RUN_SHELL_ENVIRONMENT, ...(source ? { set: sourceGitEnvironment(developerDir) } : {}) };
  // A login shell reads the system's profile, and on macOS that puts `/usr/bin` back ahead of the PATH set above.
  if (source) machine.allow_login_shell = false;

  // The run's connection is authored once, in `mcp-config.ts`. This reads that
  // file and restates it in the language this harness configures servers in,
  // rather than naming the server, the URL or the headers a second time.
  // Every server the machine declared, under a header or at the root, is one
  // value under one key: the run's server replaces the lot rather than joining
  // it, and a launch with no server of its own has none.
  const config = spec.mcpConfigPath === undefined ? null : JSON.parse(readFileSync(spec.mcpConfigPath, 'utf8')) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
  const server = config?.mcpServers[MCP_SERVER_NAME];
  machine[MCP_TABLE] = server === undefined ? {} : { [MCP_SERVER_NAME]: { url: server.url, http_headers: server.headers } };
  return stringify(machine as TomlTableWithoutBigInt);
}

/** The configuration home a run reads, built where the run's own files are (`run-home.ts`). */
function runHome(spec: LaunchSpec, harness: Harness, installed: string | null, probe: DeveloperDirProbe, log: (line: string) => void): string {
  const home = freshRunHome(spec.scratchDir, runHomeName('codex'));
  carryLogin(home, spec, harness);
  writeFileSync(join(home, 'config.toml'), runConfig(spec, harness, installed, home, probe, log), { mode: 0o600 });
  return home;
}

/** A tool call's outcome in the driver's words: Codex says `completed`, `failed` and `declined`, and anything else is a call still going. */
function toolStatus(status: string | null): 'started' | 'ok' | 'error' {
  return status === 'completed' ? 'ok' : status === 'failed' || status === 'declined' ? 'error' : 'started';
}

/** The stream lines this driver reads; any other is counted as unrecognized. */
const READ_LINES: readonly string[] = ['thread.started', 'turn.started', 'item.started', 'item.updated', 'item.completed', 'turn.completed', 'turn.failed', 'error'];
/** The items that are calls, each named in a run's events by its type; a Myco call is named by its tool instead. */
const CALL_ITEMS: readonly string[] = ['command_execution', 'file_change', 'web_search', 'mcp_tool_call'];
/** The items that are not calls; any item of a type outside both lists is counted as unrecognized. */
const OTHER_ITEMS: readonly string[] = ['agent_message', 'reasoning', 'todo_list', 'error'];

/** A call item as a run event: its id, its name, its input, its outcome and, for a command, its exit status. */
function callEvent(item: Record<string, unknown>, itemType: string, status: 'started' | 'ok' | 'error'): RunEvent {
  const id = stringOf(item.id);
  const mcp = itemType === 'mcp_tool_call';
  const exitCode = numberOf(item.exit_code);
  return {
    kind: 'tool_call', name: mcp ? stringOf(item.tool) ?? 'mcp' : itemType, status,
    ...(id === null ? {} : { callId: id }),
    ...(mcp ? { category: stringOf(item.server) === MCP_SERVER_NAME ? 'mcp' : 'mcp_other' } : {}),
    input: mcp ? argumentsOf(item.arguments) : item,
    ...(stringOf(item.status) === 'declined' ? { refused: true as const } : {}),
    ...(exitCode === null || !Number.isSafeInteger(exitCode) || status === 'started' ? {} : { exitCode }),
  };
}

/** A Myco call's arguments, which Codex reports as an object or its serialized form. */
function argumentsOf(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string') return recordOf(value) ?? {};
  try { return recordOf(JSON.parse(value)) ?? {}; } catch { return {}; }
}

/**
 * The driver, reading the machine through `probe` for the developer directory a source run's `git` needs, and
 * saying in the worker's log which check a refused one failed.
 */
export function codexDriverWith(probe: DeveloperDirProbe, log: (line: string) => void = (line) => { console.log(workerLogLine(line)); }): Driver {
  return {
    id: 'codex',
    launch: (spec) => codexLaunch(spec, probe, log).launch,
    run: (spec, signal) => runCodex(spec, signal, probe, log),
    signIn: {
      // Windows keeps no folder to one user by its mode, so no sign-in is kept there.
      offered: (version, platform = process.platform) => platform !== 'win32' && offersDeviceSignIn(version),
      run: (options) => codexDeviceSignIn(signInLaunch(options.folder), options),
    },
  };
}

/**
 * A configuration home of the launch's own under its directory, signed in as `carryLogin` says, and the Deployment's
 * credential; and the program to start: the physical executable the installation verdict checked, never the name PATH
 * resolves. Codex starts its own sandbox helper again by the path it was started with, and inside the sandbox a link
 * on that path (Homebrew's bin link, or the standalone installer's bin link and its `current` link) can't be followed,
 * so a run started by name fails before its first turn. It is still called by its own name (`argv0`): a version
 * manager's link leads to one program that serves many tools and picks which to run by the name it was called.
 */
function codexLaunch(spec: LaunchSpec, probe: DeveloperDirProbe, log: (line: string) => void): { launch: Launch; home: string } {
  const harness = harnessById('codex')!;
  const installed = locate(harness.binary);
  const home = runHome(spec, harness, installed, probe, log);
  return { home, launch: { program: programOf(harness, installed), env: { ...spec.credentialEnv, ...homeEnv(harness, home) },
    omitInherited: omittedBy(harness, namesAnotherLogin(spec)) } };
}

function programOf(harness: Harness, installed: string | null): Launch['program'] {
  return { command: installed === null ? harness.binary : installationPaths(installed).executable, ...(process.platform === 'win32' ? {} : { argv0: harness.binary }) };
}

const homeEnv = (harness: Harness, home: string): Record<string, string> => (harness.isolation.kind === 'home' ? { [harness.isolation.env]: home } : {});

/** Codex signing in to `folder` as its home, with no login of the person's in reach. */
function signInLaunch(folder: string): Launch {
  const harness = harnessById('codex')!;
  return { program: programOf(harness, locate(harness.binary)), env: homeEnv(harness, folder), omitInherited: omittedBy(harness, true) };
}

export const codexDriver: Driver = codexDriverWith(SYSTEM_DEVELOPER_DIR_PROBE);

async function* runCodex(spec: RunSpec, signal: AbortSignal, probe: DeveloperDirProbe, log: (line: string) => void): AsyncIterable<RunEvent> {
  const harness = harnessById('codex')!;
  if (spec.login?.source === 'stored' && storedKey(spec) === null) {
    yield { kind: 'ended', stop: 'error', detail: null, code: 'login_missing' };
    return;
  }
  const { home, launch } = codexLaunch(spec, probe, log);
  const configured = parse(readFileSync(join(home, 'config.toml'), 'utf8')) as Record<string, unknown>;
  const launchEvents = accountingEvents(() => {
    const identity = codexLaunchIdentity(harness, configured);
    return identity === null ? [] : [{ kind: 'identity', identity }];
  });
  yield* launchEvents;
  const launched = launchEvents.find((event) => event.kind === 'identity')?.identity ?? null;
  const selection = launched === null || launched.status === 'unknown' ? [] : [
    '-c', `model=${JSON.stringify(launched.primary.model)}`,
    ...(launched.primary.provider === undefined ? [] : ['-c', `model_provider=${JSON.stringify(launched.primary.provider)}`]),
  ];
  const started = startHarness(launch.program.command, ['exec', '--json', '--skip-git-repo-check', ...selection, '-'], { prompt: spec.prompt, cwd: spec.scratchDir, env: launch.env, omitInherited: launch.omitInherited, signal, argv0: launch.program.argv0 });

  try {
    let terminal: Extract<RunEvent, { kind: 'ended' }> | null = null;
    let threadId: string | null = null;
    let accounting: WorkerUsage | null = null;
    for await (const line of jsonLines(started.lines)) {
      const type = stringOf(line.type);
      if (type === 'thread.started') {
        threadId = stringOf(line.thread_id);
        yield { kind: 'started', harness: harness.id, sessionId: threadId };
      } else if (type === 'item.started' || type === 'item.updated' || type === 'item.completed') {
        const item = recordOf(line.item);
        const itemType = item === null ? null : stringOf(item.type);
        // An error item is one item among many, never the end of the turn and
        // never a call: only a tool's own item is a call.
        if (item === null || itemType === null || (!CALL_ITEMS.includes(itemType) && !OTHER_ITEMS.includes(itemType))) {
          yield { kind: 'unrecognized', shape: `${type}/${itemType ?? 'untyped'}` };
        } else if (type === 'item.completed' && itemType === 'agent_message') {
          yield { kind: 'message', role: 'assistant', text: stringOf(item.text) ?? '' };
        } else if (CALL_ITEMS.includes(itemType) && type !== 'item.updated') {
          yield callEvent(item, itemType, type === 'item.started' ? 'started' : toolStatus(stringOf(item.status)));
        }
      } else if (type === null || !READ_LINES.includes(type)) {
        yield { kind: 'unrecognized', shape: type ?? 'untyped' };
      } else if (type === 'turn.completed') {
        const usage = recordOf(line.usage);
        accounting = {
          inputTokens: usage === null ? null : numberOf(usage.input_tokens),
          outputTokens: usage === null ? null : numberOf(usage.output_tokens),
          cachedTokens: usage === null ? null : numberOf(usage.cached_input_tokens),
          costUsd: null,
        };
        terminal = { kind: 'ended', stop: 'end_turn', detail: null };
      } else if (type === 'turn.failed') {
        terminal = { kind: 'ended', stop: 'error', detail: stringOf(recordOf(line.error)?.message), fields: { status: 'failed' } };
      }
    }
    const code = await started.exit;
    yield* accountingEvents(() => {
      const identity = codexSessionIdentity(harness, home, spec.scratchDir, threadId, accounting, launched);
      return identity === null ? [] : [{ kind: 'identity', identity }];
    });
    if (accounting !== null) yield { kind: 'usage', ...accounting };
    const exitSignal = started.signal();
    yield terminal ?? { kind: 'ended', stop: 'error', detail: `the harness completed no turn and exited ${code}: ${started.errorText()}`, exitCode: code, ...(exitSignal === null ? {} : { signal: exitSignal }) };
  } finally { await started.dispose(); }
}
