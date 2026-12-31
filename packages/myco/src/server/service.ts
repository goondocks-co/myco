/**
 * Per-user services: a Myco process the platform starts when its owner logs in.
 *
 * Two services use this, each described by a {@link ServiceUnit}: the native
 * Deployment (`server run`) and a member's worker (`worker --server <url>`).
 * One renderer per platform, one lifecycle, one status probe, so the properties
 * below hold for every unit rather than for whichever one remembered them.
 *
 * Three properties every unit carries, and each is a way a service fails
 * silently when it is missing:
 *
 *   - **Output goes to files.** A service whose stdout is discarded cannot be
 *     supported: the one report of a refused start is the line it wrote.
 *   - **`PATH` is declared.** A login agent inherits almost nothing of a shell's
 *     environment, and a worker looks for harnesses on `PATH`.
 *   - **The network is waited for, and failure restarts.** A process that
 *     starts before the network is up fails its first work and stays down.
 *
 * Every platform command runs through a {@link ServiceRunner}, so a caller can
 * exercise install and uninstall without handing a unit to the real platform.
 */
import { spawn, spawnSync } from '@goondocks/myco-shared/child-process';
import { readWindowsAction, writeWindowsAction, type WindowsAction } from '../runtime/windows-task.js';
import { logFiles, SERVER_ARGS } from '../runtime/service-arguments.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import nodeFs from 'node:fs';
const { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } = nodeFs;
import path from 'node:path';
import { commandArgument, commandLine, systemdEnvironment, systemdWords } from '@goondocks/myco-shared/shell-command';
import { homedir } from 'node:os';
import { withFileLockSync } from '@myco/utils/lifecycle-lock.js';
import { canonicalHomePath } from '../paths/home.js';

/** What a service is: the names the platform records it under, what it runs, and where it writes. */
export interface ServiceUnit {
  /** The launchd label. */
  label: string;
  /** The systemd unit and Task Scheduler task name. */
  unitName: string;
  description: string;
  /** The arguments the binary is started with. */
  args: readonly string[];
  /** The log file stem: `<logName>.log` and `<logName>.error.log`. */
  logName: string;
  /** Seconds the platform waits before starting a unit that exited again. */
  restartDelaySeconds: number;
  /** A one-shot unit has no platform-managed restart. */
  restart?: 'never';
  /** Only a failed exit restarts this unit, including on launchd. */
  restartOnFailureOnly?: true;
}

/** The native Deployment. */
export const SERVER_UNIT: ServiceUnit = {
  label: 'co.goondocks.myco-server',
  unitName: 'myco-server',
  description: 'Myco Deployment',
  args: SERVER_ARGS,
  logName: 'server',
  restartDelaySeconds: 5,
};

/** The directories a unit is written into, and where it writes its output. */
export interface ServicePaths {
  /** The unit file this platform reads. */
  unitFile: string;
  logDir: string;
  outLog: string;
  errLog: string;
}

export interface ServiceSpec {
  unit: ServiceUnit;
  /** Absolute path to the binary the unit runs. */
  binaryPath: string;
  /** The user's home directory; unit files are rooted here. */
  home: string;
  /** `PATH` the service runs with. */
  pathEnv: string;
  /** Where both output streams are written. */
  logDir: string;
  /** Environment the service runs with beyond `PATH` and `HOME`. */
  env: Readonly<Record<string, string>>;
}

export class ServicePathUnsupported extends Error {}
export class ServicePlatformUnsupported extends Error {}

/**
 * A binary path a unit can name without quoting.
 *
 * Whitespace is refused rather than quoted: the same path is read by hosts that
 * split on whitespace and by hosts that take it whole, and no single spelling
 * satisfies both.
 */
export function assertUnquotablePath(binaryPath: string, label = 'binary'): void {
  if (!path.isAbsolute(binaryPath)) {
    throw new ServicePathUnsupported(`the service runs an absolute path, and ${JSON.stringify(binaryPath)} is not one`);
  }
  if (/\s/.test(binaryPath)) {
    throw new ServicePathUnsupported(
      `the service cannot use a ${label} whose path contains whitespace (${binaryPath}). Choose a location without spaces in the path.`,
    );
  }
}

/** The names the installed binary goes by; a unit naming anything else runs a program that does not take these arguments. */
const BINARY_NAMES = new Set(['myco', 'myco.exe']);

/**
 * The service runs the installed binary and nothing else.
 *
 * A source checkout runs the CLI through a runtime, and the running executable
 * is then that runtime rather than Myco. A unit written from it would name a
 * program that answers the unit's arguments with a usage error at every login.
 */
export function assertInstalledBinary(binaryPath: string, platform = process.platform): void {
  if (platform !== 'win32' || !path.win32.isAbsolute(binaryPath)) assertUnquotablePath(binaryPath);
  if (!BINARY_NAMES.has((platform === 'win32' ? path.win32 : path).basename(binaryPath))) {
    throw new ServicePathUnsupported(
      `the service runs the installed myco binary, and this process is ${binaryPath}. Install Myco and run the install from it.`,
    );
  }
}

const MAX_TASK_PROCESS_DEPTH = 16;

const DEFAULT_PATH_ENV = '/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin';

/** The `PATH` a unit declares: the user's own bin, the binary's directory, any `extra` directories, then the platform's. */
export function servicePathEnv(binaryPath: string, home: string, platform: NodeJS.Platform, extra: readonly string[] = []): string {
  const separator = platform === 'win32' ? ';' : ':';
  const inherited = platform === 'win32' ? '%PATH%' : DEFAULT_PATH_ENV;
  const dirs = [path.join(home, '.local', 'bin'), platform === 'win32' ? path.win32.dirname(binaryPath) : path.dirname(binaryPath), ...extra];
  const invalid = platform === 'win32' ? dirs.find(dir => /[;%]/.test(dir)) : undefined;
  if (invalid !== undefined) throw new ServicePathUnsupported('Windows service PATH directory ' + JSON.stringify(invalid) +
    ' contains ; or %. Move the program to a directory without either character or correct PATH, then retry the service install.');
  return [...new Set(dirs), inherited].join(separator);
}

/** The native Deployment's service, run by `binaryPath` for the user at `home`. */
export function defaultSpec(binaryPath: string, home = homedir(), platform = process.platform, mycoHome?: string): ServiceSpec {
  return {
    unit: SERVER_UNIT,
    binaryPath,
    home,
    pathEnv: servicePathEnv(binaryPath, home, platform),
    logDir: path.join(mycoHome ?? path.join(home, '.myco'), 'logs'),
    env: mycoHome === undefined ? {} : { MYCO_HOME: mycoHome },
  };
}

export function servicePaths(spec: ServiceSpec, platform = process.platform): ServicePaths {
  const base = {
    logDir: spec.logDir,
    ...logFiles(spec.logDir, spec.unit.logName),
  };
  if (platform === 'darwin') {
    return { ...base, unitFile: path.join(spec.home, 'Library', 'LaunchAgents', `${spec.unit.label}.plist`) };
  }
  if (platform === 'linux') {
    return { ...base, unitFile: path.join(spec.home, '.config', 'systemd', 'user', `${spec.unit.unitName}.service`) };
  }
  if (platform === 'win32') {
    return { ...base, unitFile: path.join(spec.home, '.myco', `${spec.unit.unitName}.task.xml`) };
  }
  throw new ServicePlatformUnsupported(`no per-user service is defined for ${platform}`);
}

/** The home recorded by a native unit; ambiguous records authorize no mutation. */
function installedServiceHome(spec: ServiceSpec, options: ServiceOptions): string | null {
  const platform = options.platform ?? process.platform;
  const source = serviceOutput({ stdoutBytes: readFileSync(servicePaths(spec, platform).unitFile) });
  if (platform === 'linux') {
    const environment = systemdEnvironment(source);
    if (environment === null) return null;
    return environment.MYCO_HOME ?? (!source.includes('MYCO_HOME') ? path.join(spec.home, '.myco') : null);
  }
  if (platform === 'win32') return windowsTaskHome(spec, source);
  const pattern = /<key>MYCO_HOME<\/key>\s*<string>([^<]*)<\/string>/g;
  const homes = [...source.matchAll(pattern)].map(match => xmlUnescape(match[1]!));
  return homes.length === 1 ? homes[0]! : homes.length === 0 && !source.includes('MYCO_HOME') ? path.join(spec.home, '.myco') : null;
}

export function serviceHomeOwnership(spec: ServiceSpec, options: ServiceOptions = {}): 'same' | 'foreign' | 'unknown' | 'absent' {
  if (!existsSync(servicePaths(spec, options.platform).unitFile)) return 'absent';
  const home = installedServiceHome(spec, options);
  return home === null || !path.isAbsolute(home) ? 'unknown'
    : canonicalHomePath(home) === canonicalHomePath(spec.env.MYCO_HOME ?? path.join(spec.home, '.myco')) ? 'same' : 'foreign';
}

function ownershipProbe(spec: ServiceSpec, platform: NodeJS.Platform): string[] {
  if (platform === 'darwin') return ['launchctl', 'print', `gui/${process.getuid?.() ?? 501}/${spec.unit.label}`];
  if (platform === 'linux') return ['systemctl', '--user', 'show', `${spec.unit.unitName}.service`, '--property=LoadState,Environment'];
  return windowsCommands(spec.unit).query;
}

function registeredServiceHome(spec: ServiceSpec, platform: NodeJS.Platform, source: string): string | null | undefined {
  if (platform === 'darwin') {
    if (!/=\s*\{/.test(source)) return null;
    const homes = [...source.matchAll(/^\s*"?MYCO_HOME"?\s*=>\s*(.*?)\s*$/gm)].map(match => match[1]!);
    if (homes.length === 1) {
      const value = homes[0]!;
      if (!value.startsWith('"')) return value;
      try { return JSON.parse(value) as string; } catch { return null; }
    }
    return homes.length === 0 && !source.includes('MYCO_HOME') ? path.join(spec.home, '.myco') : null;
  }
  if (platform === 'linux') {
    const properties = new Map(source.trim().split(/\r?\n/).map(line => {
      const split = line.indexOf('=');
      return [line.slice(0, split), line.slice(split + 1)] as const;
    }));
    if (properties.get('LoadState') === 'not-found') return undefined;
    const environment = properties.get('Environment');
    if (properties.get('LoadState') !== 'loaded' || environment === undefined) return null;
    const words = systemdWords(environment.replaceAll('%', '%%'), 'systemd-environment');
    if (words === null) return null;
    const homes = words.filter(word => word.startsWith('MYCO_HOME=')).map(word => word.slice('MYCO_HOME='.length));
    return homes.length === 1 ? homes[0]! : homes.length === 0 && !environment.includes('MYCO_HOME') ? path.join(spec.home, '.myco') : null;
  }
  return windowsTaskHome(spec, source);
}

function serviceAction(spec: ServiceSpec, xml: string): WindowsAction | null {
  return readWindowsAction(xml, spec.unit.label === SERVER_UNIT.label ? path.join(spec.home, '.myco') : undefined);
}

function windowsTaskHome(spec: ServiceSpec, source: string): string | null {
  const task = serviceAction(spec, source);
  return task && JSON.stringify(task.args) === JSON.stringify(spec.unit.args) ? task.home : null;
}

export const POWERSHELL_READ_TIMEOUT_MS = 15_000;
const SERVICE_OWNERSHIP_READ_TIMEOUT_MS = 2_000;

function homeCommand(home: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? `set "MYCO_HOME=${home}" &&` : `MYCO_HOME=${commandArgument(home)}`;
}

/** Refuse a native unit or registration that belongs to another Deployment's home. */
export function assertServiceTargetHome(spec: ServiceSpec, options: ServiceOptions = {}): void {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    windowsSnapshot(spec, options);
    return;
  }
  if (spec.unit.label !== SERVER_UNIT.label) return;
  const file = servicePaths(spec, platform).unitFile;
  const probe = ownershipProbe(spec, platform);
  const inspect = commandLine(probe, 'posix');
  const runner: ServiceRunner = (command, args) => {
    const result = (options.runner ?? platformRunner)(command, args, { timeoutMs: SERVICE_OWNERSHIP_READ_TIMEOUT_MS });
    if (result.error !== undefined) throw result.error;
    return result;
  };
  let home: string | null;
  try {
    if (existsSync(file)) home = installedServiceHome(spec, options);
    else {
      const [command, ...args] = probe;
      const result = runner(command!, args);
      const registered = result.error === undefined && result.status === 0
        ? registeredServiceHome(spec, platform, serviceOutput(result)) : undefined;
      if (registered !== undefined) home = registered;
      else {
        const status = statusOfService(spec, { ...options, runner, inspectMissing: true });
        if (!status.loaded && !status.running && status.detail === UNIT_NOT_HELD) return;
        const stop = platform === 'linux' && status.running
          ? `; stop it with ${commandLine(['systemctl', '--user', 'stop', `${spec.unit.unitName}.service`], 'posix')} before retrying` : '';
        throw new Error(result.error?.message ?? (result.status === 0 ? `the platform reports no readable registration for a service it still holds${stop}` : `registration query exited ${result.status}`));
      }
    }
  } catch (cause) {
    throw new Error(`native service mutation refused: ownership could not be read (${cause instanceof Error ? cause.message : String(cause)}). Nothing changed; run ${inspect} to inspect the registration and resolve the read failure, then rerun myco server install --target local from that home.`, { cause });
  }
  const expected = spec.env.MYCO_HOME ?? path.join(spec.home, '.myco');
  if (home !== null && path.isAbsolute(home) && canonicalHomePath(home) === canonicalHomePath(expected)) return;
  if (home === null || !path.isAbsolute(home)) {
    throw new Error(`native service mutation refused: owning home is unknown. Nothing changed; run ${inspect} to inspect the registration and identify its MYCO_HOME before running myco server uninstall --target local from that home.`);
  }
  throw new Error(`native service mutation refused: the installed native service does not belong to ${expected}; owning home: ${home}. Nothing changed; run ${homeCommand(home, platform)} myco server uninstall --target local from its owning home before installing another Deployment.`);
}

/** Every native service mutation admits the installed home's ownership first. */
function serviceMutation<O extends ServiceOptions, T>(operation: (spec: ServiceSpec, options: O, previous: WindowsSnapshot) => T) {
  return (spec: ServiceSpec, options: O = {} as O): T => {
    if (spec.unit.label !== SERVER_UNIT.label && (options.platform ?? process.platform) !== 'win32') return operation(spec, options, {});
    const mutate = () => {
      if ((options.platform ?? process.platform) === 'win32') return operation(spec, options, windowsSnapshot(spec, options, true));
      assertServiceTargetHome(spec, options);
      return operation(spec, options, {});
    };
    return withFileLockSync(`${servicePaths(spec, options.platform).unitFile}.lock`, mutate);
  };
}

const XML_ENTITIES: Readonly<Record<string, string>> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' };
const xmlUnescape = (value: string): string => value.replace(/&(amp|lt|gt|quot);/g, entity => XML_ENTITIES[entity]!);

const xmlEscape = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Every variable a unit sets, in the order it sets them. */
function environmentOf(spec: ServiceSpec): Array<[string, string]> {
  return [['PATH', spec.pathEnv], ['HOME', spec.home], ...Object.entries(spec.env)];
}

/** launchd: run at login, keep it alive, and write both streams to files. */
export function renderLaunchdPlist(spec: ServiceSpec, paths: ServicePaths): string {
  assertUnquotablePath(spec.binaryPath);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xmlEscape(spec.unit.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(spec.binaryPath)}</string>
${spec.unit.args.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  ${spec.unit.restart === 'never' ? '<false/>' : `<dict>
    <key>SuccessfulExit</key><false/>${spec.unit.restartOnFailureOnly === true ? '' : '\n    <key>NetworkState</key><true/>'}
  </dict>`}
  <key>ThrottleInterval</key><integer>${spec.unit.restartDelaySeconds}</integer>
  <key>EnvironmentVariables</key>
  <dict>
${environmentOf(spec).map(([key, value]) => `    <key>${xmlEscape(key)}</key><string>${xmlEscape(value)}</string>`).join('\n')}
  </dict>
  <key>StandardOutPath</key><string>${xmlEscape(paths.outLog)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(paths.errLog)}</string>
  <key>ProcessType</key><string>Background</string>
</dict>
</plist>
`;
}

/** systemd --user: run after the network is up, restart on failure, append both streams. */
export function renderSystemdUnit(spec: ServiceSpec, paths: ServicePaths): string {
  assertUnquotablePath(spec.binaryPath);
  for (const directory of [spec.home, paths.logDir, spec.env.MYCO_HOME]) {
    if (directory !== undefined) assertUnquotablePath(directory, 'directory');
  }
  return `[Unit]
Description=${spec.unit.description}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${commandLine([spec.binaryPath, ...spec.unit.args], 'systemd')}
${environmentOf(spec).map(([key, value]) => `Environment=${commandArgument(`${key}=${value}`, 'systemd-environment')}`).join('\n')}
Restart=${spec.unit.restart === 'never' ? 'no' : 'on-failure'}
RestartSec=${spec.unit.restartDelaySeconds}
StandardOutput=append:${paths.outLog}
StandardError=append:${paths.errLog}

[Install]
WantedBy=default.target
`;
}

const ANY_LOGON = '<LogonTrigger><Enabled>true</Enabled></LogonTrigger>';
/**
 * Starts the task every minute, which Windows ignores while it runs. Its own restart on failure is no use here: that
 * retries only a task it could not start, never a program that ended with an error or was killed.
 */
const KEEP_RUNNING = `
    <TimeTrigger>
      <Repetition><Interval>PT1M</Interval></Repetition>
      <StartBoundary>2026-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>`;

const startsByTheMinute = (xml: string | undefined): boolean => xml?.includes('<Repetition>') === true;

export function renderWindowsTask(spec: ServiceSpec): string {
  const action = writeWindowsAction(spec.binaryPath, spec.env.MYCO_HOME ?? path.join(spec.home, '.myco'), spec.pathEnv, spec.unit.args);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xmlEscape(spec.unit.description)}</Description>
  </RegistrationInfo>
  <Triggers>
    ${ANY_LOGON}${spec.unit.restart === 'never' ? '' : KEEP_RUNNING}
  </Triggers>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions>
    <Exec>
      <Command>${xmlEscape(spec.binaryPath)}</Command>
      <Arguments>${xmlEscape(action)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

export function renderUnit(spec: ServiceSpec, paths: ServicePaths, platform = process.platform): string {
  if (platform === 'darwin') return renderLaunchdPlist(spec, paths);
  if (platform === 'linux') return renderSystemdUnit(spec, paths);
  if (platform === 'win32') return renderWindowsTask(spec);
  throw new ServicePlatformUnsupported(`no per-user service is defined for ${platform}`);
}

/** What one platform command answered: its exit status and what it printed, or the reason it could not be run at all. */
export interface CommandResult {
  status: number | null;
  stdout?: string;
  stdoutBytes?: Uint8Array;
  stderr?: string;
  error?: Error;
}

/** Runs one platform command. The default is the real platform; a test passes its own. */
export interface ServiceRunOptions {
  timeoutMs?: number;
}

export type ServiceRunner = (command: string, args: readonly string[], options?: ServiceRunOptions) => CommandResult;

export function serviceOutput(result: Pick<CommandResult, 'stdout' | 'stdoutBytes'>): string {
  if (result.stdoutBytes === undefined) return result.stdout ?? '';
  const bytes = Buffer.from(result.stdoutBytes);
  const littleEndian = bytes[0] === 0xff && bytes[1] === 0xfe || bytes[1] === 0 && bytes[3] === 0;
  const bigEndian = bytes[0] === 0xfe && bytes[1] === 0xff || bytes[0] === 0 && bytes[2] === 0;
  const text = bigEndian && bytes.length % 2 === 0 ? bytes.swap16().toString('utf16le')
    : bytes.toString(littleEndian ? 'utf16le' : 'utf8');
  return text.replace(/^\uFEFF/, '');
}

export const platformRunner: ServiceRunner = (command, args, options = {}) => {
  const result = spawnSync(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'], timeout: options.timeoutMs });
  const stdoutBytes = result.stdout ?? new Uint8Array();
  return { status: result.status, stderr: result.stderr?.toString().trim(), stdout: serviceOutput({ stdoutBytes }), stdoutBytes, ...(result.error === undefined ? {} : { error: result.error }) };
};

/**
 * How a unit is loaded and unloaded, per platform. Loading restarts a unit that
 * is already running, so the process runs what the unit now says. Unloading
 * names the unit the way the platform registered it, so a registration whose
 * file is already gone is still removed.
 */
function lifecycleCommands(unit: ServiceUnit, paths: ServicePaths, platform: NodeJS.Platform): { load: string[][]; unload: string[][] } {
  if (platform === 'darwin') {
    return {
      load: [['launchctl', 'unload', paths.unitFile], ['launchctl', 'load', '-w', paths.unitFile]],
      unload: [['launchctl', 'unload', '-w', paths.unitFile], ['launchctl', 'remove', unit.label]],
    };
  }
  if (platform === 'linux') {
    const name = `${unit.unitName}.service`;
    return {
      load: [['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', name], ['systemctl', '--user', 'restart', name]],
      unload: [['systemctl', '--user', 'disable', '--now', name], ['systemctl', '--user', 'stop', name]],
    };
  }
  const { end, remove } = windowsCommands(unit);
  return { load: [], unload: [end, remove] };
}

function windowsCommands(unit: ServiceUnit) {
  const target = ['/TN', unit.unitName];
  return {
    end: ['schtasks', '/End', ...target],
    remove: ['schtasks', '/Delete', ...target, '/F'],
    create: (file: string) => ['schtasks', '/Create', ...target, '/XML', file, '/F'],
    query: ['schtasks', '/Query', ...target, '/XML'],
    run: ['schtasks', '/Run', ...target],
    disable: ['schtasks', '/Change', ...target, '/DISABLE'],
    enable: ['schtasks', '/Change', ...target, '/ENABLE'],
  };
}

/**
 * Starts a process in a session of its own and does not wait for it, its output
 * appended to `logFile`; false when it could not be started.
 */
export type DetachedSpawner = (command: string, args: readonly string[], logFile: string) => boolean;

export const platformDetachedSpawner: DetachedSpawner = (command, args, logFile) => {
  let fd: number | null = null;
  try {
    mkdirSync(path.dirname(logFile), { recursive: true });
    fd = openSync(logFile, 'a');
    const child = spawn(command, [...args], { detached: true, stdio: ['ignore', fd, fd] });
    child.unref();
    return child.pid !== undefined;
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
};

/** Seconds the reload helper waits for launchd to let go of the unit it unloaded. */
export const RELOAD_TEARDOWN_SECONDS = 20;

/** Seconds the reload helper keeps loading a unit it unloaded before it gives up. */
export const RELOAD_GIVE_UP_SECONDS = 30;

/**
 * The reload helper. It unloads the unit and waits, for
 * {@link RELOAD_TEARDOWN_SECONDS}, until launchd no longer lists it: the legacy
 * `unload` can return while the job is still being torn down. It then loads the
 * unit until launchd lists it with a process other than the one it replaces,
 * backing off to 8 s between tries for {@link RELOAD_GIVE_UP_SECONDS}. Loading
 * is judged by `launchctl list <label>`, never by `load`'s exit status, which
 * the legacy verb does not set reliably. A helper stopped after the unload says
 * so. The label, the unit file and the replaced process's PID arrive as
 * positional parameters, so no path is ever parsed as shell.
 */
const RELOAD_SCRIPT = [
  'label="$1"; unit="$2"; replaced="$3"',
  'say() { echo "$(date +%Y-%m-%dT%H:%M:%S) myco reload of $label: $*"; }',
  'pid_listed() { launchctl list "$label" 2>/dev/null | sed -n \'s/.*"PID" = \\([0-9]*\\);.*/\\1/p\'; }',
  'sleep 1',
  'trap \'say "stopped after unload; it runs again at the next login, or once $unit is loaded by hand"; exit 1\' TERM HUP INT',
  'say "unloading"',
  'launchctl unload "$unit"',
  'held=0',
  'while launchctl list "$label" >/dev/null 2>&1; do',
  `  if [ "$held" -ge ${RELOAD_TEARDOWN_SECONDS} ]; then say "still listed $held s after unload; loading anyway"; break; fi`,
  '  sleep 1; held=$((held + 1))',
  'done',
  'waited=0; pause=1',
  'while :; do',
  '  launchctl load -w "$unit"',
  '  if launchctl list "$label" >/dev/null 2>&1; then',
  '    now=$(pid_listed)',
  '    if [ -z "$replaced" ] || [ "$now" != "$replaced" ]; then say "loaded again${now:+ as process $now}"; exit 0; fi',
  '  fi',
  `  if [ "$waited" -ge ${RELOAD_GIVE_UP_SECONDS} ]; then break; fi`,
  '  say "not loaded yet; trying again in $pause s"',
  '  sleep "$pause"; waited=$((waited + pause)); pause=$((pause * 2)); if [ "$pause" -gt 8 ]; then pause=8; fi',
  'done',
  'say "could not be loaded again; it runs again at the next login, or once $unit is loaded by hand"',
  'exit 1',
].join('\n');

/**
 * Load a macOS unit again from a process of its own, so the unit's process can
 * ask for it: the unload stops that process, and the helper, in a session of its
 * own, goes on to load the unit, and retries until launchd holds it with a new
 * process. `replacing` is the PID of the process being replaced. What the helper
 * does is appended to the unit's error log.
 *
 * This is how a unit whose program was replaced starts on the new program. A
 * LaunchAgent that launchd loaded at login carries a code requirement Background
 * Task Management recorded for its program, and for an ad hoc signature that
 * requirement is the program's hash. launchd's own restart of a replaced program
 * is killed with OS_REASON_CODESIGNING, and it runs only on the retry a restart
 * delay later. A unit loaded here carries no such requirement. Only macOS: a
 * systemd unit restarts its replaced program, and stopping it kills its cgroup.
 */
export function reloadServiceDetached(spec: ServiceSpec, options: ServiceOptions & { spawnDetached?: DetachedSpawner; replacing?: number } = {}): boolean {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return false;
  const paths = servicePaths(spec, platform);
  if (!existsSync(paths.unitFile)) return false;
  return serviceMutation(() => {
    return (options.spawnDetached ?? platformDetachedSpawner)('/bin/sh', ['-c', RELOAD_SCRIPT, 'myco-reload', spec.unit.label, paths.unitFile, options.replacing === undefined ? '' : String(options.replacing)], paths.errLog);
  })(spec, options);
}

export interface WindowsTaskBackup {
  xml: string;
  fileBase64?: string;
}

export interface WindowsTaskRestart {
  previous: WindowsTaskBackup;
  mode: 'upgrade' | 'restore';
}

interface WindowsSnapshot {
  bytes?: Buffer;
  file?: string;
  registered?: string;
  running?: boolean;
}

function taskRefusal(spec: ServiceSpec, reason: string): Error {
  const name = spec.unit.unitName;
  const file = servicePaths(spec, 'win32').unitFile;
  return new Error('Windows service mutation refused for ' + name + ': ' + reason + '. Nothing changed. ' +
    'Compare schtasks /Query /TN "' + name + '" /XML with "' + file + '". ' +
    'Only if you own the task, run schtasks /Delete /TN "' + name + '" /F, move the saved file aside and reinstall the service.');
}

function ownedTask(spec: ServiceSpec, xml: string): WindowsAction {
  const action = serviceAction(spec, xml);
  if (!action || JSON.stringify(action.args) !== JSON.stringify(spec.unit.args)) {
    throw taskRefusal(spec, 'owning home is unknown or task arguments differ');
  }
  const expected = spec.env.MYCO_HOME ?? path.join(spec.home, '.myco');
  if (canonicalHomePath(action.home) !== canonicalHomePath(expected)) {
    throw new Error('Windows service mutation refused; owning home: ' + action.home + '. Nothing changed; inspect with ' + homeCommand(action.home, 'win32') + ' myco ' + action.args[0] + ' status');
  }
  return action;
}

const HRESULT_FILE_NOT_FOUND = -2147024894; // HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)
const TASK_DISABLED = '1', TASK_QUEUED = '2', TASK_READY = '3', TASK_RUNNING = '4';

/** The platform did not say what it holds or whether it runs. Thrown before a step changes anything, so the step can be asked again. */
export class ServiceUnread extends Error {}

function taskReadFailure(spec: ServiceSpec, result: CommandResult, detail?: string): ServiceUnread {
  const name = spec.unit.unitName;
  const reason = result.error?.message ?? ('exit ' + result.status + (result.stderr ? ' ' + result.stderr : ''));
  return new ServiceUnread('Windows task ' + name + ' ownership could not be read (' + reason + ')' + (detail ? ' ' + detail : '') +
    '. Inspect with schtasks /Query /TN "' + name + '" /XML and resolve the read failure before retrying.');
}

/** Only GetTask's file-not-found result proves absence. Connection and state errors must reach the caller. */
function windowsRegistration(spec: ServiceSpec, runner: ServiceRunner): { registered: string; running: boolean } | undefined {
  const query = runner('schtasks', ownershipProbe(spec, 'win32').slice(1), { timeoutMs: SERVICE_OWNERSHIP_READ_TIMEOUT_MS });
  if (query.error || query.status === null) throw taskReadFailure(spec, query);
  const script = [
    "$ErrorActionPreference = 'Stop'", '$scheduler = New-Object -ComObject Schedule.Service', '$scheduler.Connect()',
    "$folder = $scheduler.GetFolder('\\')",
    "try { $task = $folder.GetTask('" + spec.unit.unitName.replaceAll("'", "''") + "') } catch { " +
      "if ($_.Exception.GetBaseException().HResult -ne " + HRESULT_FILE_NOT_FOUND + ") { throw }; 'absent'; exit 0 }",
    '[int]$task.State',
  ].join('; ');
  const result = runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: POWERSHELL_READ_TIMEOUT_MS });
  if (result.error || result.status !== 0) throw taskReadFailure(spec, result);
  const state = serviceOutput(result).trim();
  if (query.status !== 0) {
    if (state === 'absent') return undefined;
    throw taskReadFailure(spec, query);
  }
  switch (state) {
    case 'absent': throw taskReadFailure(spec, query, 'Registration disappeared during inspection');
    case TASK_QUEUED: throw taskReadFailure(spec, result, 'Task queued. Wait for it to start');
    case TASK_RUNNING:
    case TASK_DISABLED:
    case TASK_READY: return { registered: serviceOutput(query), running: state === TASK_RUNNING };
    default: throw taskReadFailure(spec, result, 'Unconfirmed task state ' + JSON.stringify(state));
  }
}

/** The locked writer can finish a publication only when both sides match its recorded transition. */
function windowsSnapshot(spec: ServiceSpec, options: ServiceOptions, locked = false): WindowsSnapshot {
  const unitFile = servicePaths(spec, 'win32').unitFile;
  const bytes = existsSync(unitFile) ? readFileSync(unitFile) : undefined;
  const file = bytes && serviceOutput({ stdoutBytes: bytes });
  const saved = file === undefined ? undefined : ownedTask(spec, file);
  const registration = windowsRegistration(spec, options.runner ?? platformRunner);
  if (!registration) return { file, bytes };
  const { registered } = registration;
  const active = ownedTask(spec, registered);
  if (saved && saved.binaryPath !== active.binaryPath) {
    const journal = taskPublication(unitFile);
    let pending: unknown;
    if (existsSync(journal)) {
      try { pending = JSON.parse(readFileSync(journal, 'utf8')); }
      catch (error) { throw taskRefusal(spec, 'Cannot read publication record ' + journal + ' (' + String(error) + ')'); }
    }
    if (!pending || typeof pending !== 'object' || !('previous' in pending) || pending.previous !== file ||
        !('next' in pending) || typeof pending.next !== 'string' ||
        JSON.stringify(active) !== JSON.stringify(ownedTask(spec, pending.next))) {
      throw taskRefusal(spec, 'Windows task program differs from its saved unit');
    }
    const publication = taskBytes(pending.next);
    if (locked) {
      atomicWriteFileSync(unitFile, publication, { mode: 0o600, durable: true });
      rmSync(journal);
    }
    return { file: pending.next, bytes: publication, ...registration };
  }
  return { file, bytes, ...registration };
}

export const legacyRunnerTask = serviceMutation((spec: ServiceSpec, options: ServiceOptions, snapshot): boolean => {
  if ((options.platform ?? process.platform) !== 'win32' || !snapshot.registered) return false;
  const action = ownedTask(spec, snapshot.registered);
  return action.role === 'runner' && action.legacy;
});

const previousTaskFile = (spec: ServiceSpec) => servicePaths(spec, 'win32').unitFile + '.previous';

export const completeServerTaskUpdate = serviceMutation((spec: ServiceSpec, options: ServiceOptions, snapshot): void => {
  if ((options.platform ?? process.platform) !== 'win32') return;
  if (!snapshot.registered) throw taskRefusal(spec, 'the restarted task is no longer registered');
  // An update that was cut short leaves the task it published for its own duration, which starts at login only.
  if (!startsByTheMinute(snapshot.registered)) {
    const task = ownedTask(spec, snapshot.registered);
    registerWindowsTask(spec, { ...options, keepRunning: true }, directTask({ ...spec, binaryPath: task.binaryPath }, task), snapshot);
  }
  rmSync(previousTaskFile(spec), { force: true });
});

function checkedTask(runner: ServiceRunner, [command, ...args]: string[]): CommandResult {
  const result = runner(command!, args);
  if (result.error || result.status !== 0) throw new Error(command + ' ' + args[0] + ' failed: ' + (result.error?.message ?? 'exit ' + result.status + (result.stderr ? ' ' + result.stderr : '')) +
    (args[0] === '/Create' || args[0] === '/Delete' ? '. A service installed from an administrator terminal by an older Myco has to be installed once more from one.' : ''));
  return result;
}

/** Ends the task's program. The minute trigger is held back first, or it could start another before the next step. */
function endTask(spec: ServiceSpec, runner: ServiceRunner, registered: string): void {
  const commands = windowsCommands(spec.unit);
  if (startsByTheMinute(registered)) checkedTask(runner, commands.disable);
  checkedTask(runner, commands.end);
}

/** Windows lets the person end a task an administrator registered, and not remove it: that one runs again. */
function removeTask(spec: ServiceSpec, runner: ServiceRunner, previous: WindowsSnapshot): void {
  if (!previous.registered) return;
  const commands = windowsCommands(spec.unit);
  try {
    endTask(spec, runner, previous.registered);
    checkedTask(runner, commands.remove);
  }
  catch (cause) {
    if (startsByTheMinute(previous.registered)) checkedTask(runner, commands.enable);
    if (previous.running) checkedTask(runner, commands.run);
    throw cause;
  }
}

/**
 * The task for the person installing it. A logon trigger that names nobody means anyone's logon, which only an
 * administrator may register. The access list lets the same person replace the task later without those rights.
 */
function personalTask(runner: ServiceRunner, xml: string): string {
  const whoami = path.win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe');
  const sid = /S-1-[\d-]+/.exec(serviceOutput(runner(whoami, ['/user', '/fo', 'csv', '/nh'])))?.[0];
  if (sid === undefined) return xml;
  const personal = xml.replace(ANY_LOGON, `<LogonTrigger><Enabled>true</Enabled><UserId>${sid}</UserId></LogonTrigger>`);
  return personal.includes('<SecurityDescriptor>') ? personal
    : personal.replace('<RegistrationInfo>', `<RegistrationInfo><SecurityDescriptor>D:(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;${sid})</SecurityDescriptor>`);
}

const taskPublication = (unitFile: string) => unitFile + '.publishing';
const taskBytes = (xml: string) => Buffer.from('\uFEFF' + xml, 'utf16le');

/** The state of a task Windows registered and agreed to start. A read it does not answer leaves that start in place. */
function startedTask(spec: ServiceSpec, options: ServiceOptions): Pick<ServiceStatus, 'loaded' | 'running' | 'unread' | 'detail'> {
  try { return statusOfService(spec, { ...options, inspectMissing: true }); }
  catch (error) {
    if (!(error instanceof ServiceUnread)) throw error;
    return { loaded: true, running: false, unread: true, detail: error.message };
  }
}

function registerWindowsTask(spec: ServiceSpec, options: InstallOptions & { publishOnly?: boolean }, xml: string, previous: WindowsSnapshot, publication = taskBytes(xml)): ServiceOutcome {
  const runner = options.runner ?? platformRunner;
  const { unitFile, logDir } = servicePaths(spec, 'win32');
  const expected = ownedTask(spec, xml);
  const running = previous.running;
  let refresh = false;
  if (options.keepRunning && running && previous.file && previous.registered &&
    [previous.file, previous.registered].every(source => {
      const saved = ownedTask(spec, source);
      return saved.binaryPath === expected.binaryPath && saved.legacy === expected.legacy;
    })) {
    if (!startsByTheMinute(xml) || startsByTheMinute(previous.registered)) return { unitFile, loaded: true, running: true, changed: false };
    // An older registration is replaced under its running program, which Windows leaves alone.
    refresh = true;
  }
  const publishOnly = options.publishOnly || refresh;
  mkdirSync(path.dirname(unitFile), { recursive: true });
  mkdirSync(logDir, { recursive: true });
  const stage = unitFile + '.register.xml';
  const journal = taskPublication(unitFile);
  const changingProgram = previous.file !== undefined && ownedTask(spec, previous.file).binaryPath !== expected.binaryPath;
  const commands = windowsCommands(spec.unit);
  const create = (source: string) => {
    atomicWriteFileSync(stage, taskBytes(personalTask(runner, source)), { mode: 0o600 });
    checkedTask(runner, commands.create(stage));
  };
  let replaced = false, ended = false, started = false, published = false;
  try {
    if (changingProgram) {
      const pending = { previous: previous.file, next: serviceOutput({ stdoutBytes: publication }) };
      atomicWriteFileSync(journal, JSON.stringify(pending), { mode: 0o600, durable: true });
    }
    if (previous.registered && !publishOnly) { ended = true; endTask(spec, runner, previous.registered); }
    create(xml);
    replaced = true;
    const registered = serviceAction(spec, serviceOutput(checkedTask(runner, commands.query)));
    if (JSON.stringify(expected) !== JSON.stringify(registered)) throw new Error('Task Scheduler registered a different action');
    atomicWriteFileSync(unitFile, publication, { mode: 0o600, durable: true });
    published = true;
    if (publishOnly) {
      rmSync(journal, { force: true });
      return { unitFile, loaded: true, running: !!running, changed: true };
    }
    checkedTask(runner, commands.run);
    started = true;
    const state = startedTask(spec, options);
    if (!state.loaded) throw new Error(state.detail ?? 'Task Scheduler lost the task');
    rmSync(journal, { force: true });
    return { unitFile, loaded: true, running: state.running, changed: true, ...(state.unread && { unread: true }), detail: state.detail };
  } catch (cause) {
    let detail = String(cause);
    try {
      if (started || (replaced && !publishOnly)) endTask(spec, runner, xml);
      if (published) {
        if (previous.bytes) atomicWriteFileSync(unitFile, previous.bytes, { mode: 0o600, durable: true });
        else rmSync(unitFile, { force: true });
      }
      if (replaced) {
        if (previous.registered) create(previous.registered);
        else checkedTask(runner, commands.remove);
      }
      if (ended && !replaced && startsByTheMinute(previous.registered)) checkedTask(runner, commands.enable);
      if (ended && running) checkedTask(runner, commands.run);
      if (changingProgram) rmSync(journal, { force: true });
    } catch (recovery) { detail += '; restoring the previous task failed: ' + String(recovery); }
    return { unitFile, loaded: refresh, running: refresh, changed: false, detail };
  } finally { rmSync(stage, { force: true }); }
}

/** The unit's text with its `PATH` value blanked, so two units differing only there compare equal. */
function withoutPath(unit: string): string {
  return unit
    .replace(/(<key>PATH<\/key><string>)[^<]*(<\/string>)/, '$1$2')
    .replace(/^Environment=(.*)$/gm, (line, value: string) => {
      const words = systemdWords(value, 'systemd-environment');
      return words === null ? line : `Environment=${words.map(word => commandArgument(word.startsWith('PATH=') ? 'PATH=' : word, 'systemd-environment')).join(' ')}`;
    });
}

export interface ServiceOutcome {
  unitFile: string;
  /** Whether the platform accepted the unit; a written unit that did not load is reported, never assumed. */
  loaded: boolean;
  /** Whether the platform reports the process running. */
  running: boolean;
  /** Whether the platform took the start and then gave no answer about it, so `running` is not known. */
  unread?: true;
  /** False only where a running unit was left as it was. */
  changed: boolean;
  detail?: string;
}

export interface ServiceOptions {
  platform?: NodeJS.Platform;
  runner?: ServiceRunner;
}

export interface InstallOptions extends ServiceOptions {
  /**
   * Leave a running unit alone when nothing but its `PATH` would change. A
   * worker interrupted mid-run loses the run it holds, and the `PATH` a unit is
   * written with depends on the shell the install ran from.
   */
  keepRunning?: boolean;
}

/**
 * Write the unit and hand it to the platform, which starts it, or restarts it
 * where it was already running.
 */
function publishService(spec: ServiceSpec, options: InstallOptions & { publishOnly?: boolean }, previous: WindowsSnapshot): ServiceOutcome {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? platformRunner;
  assertInstalledBinary(spec.binaryPath, platform);
  const paths = servicePaths(spec, platform);
  const unit = renderUnit(spec, paths, platform);
  // A program published before its volume is updated starts at login, and not by the minute under that update.
  if (platform === 'win32') return registerWindowsTask(spec, options, options.publishOnly ? unit.replace(KEEP_RUNNING, '') : unit, previous);
  if (options.keepRunning === true && existsSync(paths.unitFile) && withoutPath(readFileSync(paths.unitFile, 'utf8')) === withoutPath(unit)) {
    const held = statusOfService(spec, options);
    if (held.running) return { unitFile: paths.unitFile, loaded: true, running: true, changed: false };
  }
  mkdirSync(path.dirname(paths.unitFile), { recursive: true });
  mkdirSync(paths.logDir, { recursive: true });
  atomicWriteFileSync(paths.unitFile, unit, { mode: 0o600, durable: true });

  if (options.publishOnly) return { unitFile: paths.unitFile, loaded: true, running: false, changed: true };
  const { load } = lifecycleCommands(spec.unit, paths, platform);
  for (const [command, ...args] of load) {
    const result = runner(command!, args);
    // The first darwin command unloads a unit that may not be loaded, and a
    // refusal there is the expected answer rather than a failure.
    if (result.error !== undefined && command !== 'launchctl') {
      return { unitFile: paths.unitFile, loaded: false, running: false, changed: true, detail: `${command} could not be run: ${result.error.message}` };
    }
  }
  const verify = statusOfService(spec, options);
  return { unitFile: paths.unitFile, loaded: verify.loaded, running: verify.running, changed: true, ...(verify.unread && { unread: true }), ...(verify.detail === undefined ? {} : { detail: verify.detail }) };
}

export const installService = serviceMutation((spec: ServiceSpec, options: InstallOptions, previous) =>
  publishService(spec, options, previous));

/** Publish the boot action before stopping this instance. Keep login startup enabled. */
export const pauseForServerUpdate = serviceMutation((spec: ServiceSpec, options: ServiceOptions & { published: () => void }, previous) => {
  const platform = options.platform ?? process.platform;
  const published = publishService(spec, { ...options, publishOnly: true }, previous);
  if (!published.loaded) throw new Error(published.detail ?? 'Could not publish the server program.');
  options.published();
  const runner = options.runner ?? platformRunner;
  if (platform === 'win32') {
    if (previous.registered) checkedTask(runner, windowsCommands(spec.unit).end);
  } else if (platform === 'linux') {
    runner('systemctl', ['--user', 'stop', spec.unit.unitName + '.service']);
  } else {
    runner('launchctl', ['unload', published.unitFile]);
  }
});

/** The program selected for the next login. An unreadable unit cannot authorize pruning. */
export function installedServiceProgram(spec: ServiceSpec, options: ServiceOptions = {}) {
  const platform = options.platform ?? process.platform;
  const file = servicePaths(spec, platform).unitFile;
  if (platform === 'win32') {
    const state = windowsSnapshot(spec, options);
    const source = state.registered ?? state.file;
    return source && ownedTask(spec, source).binaryPath;
  }
  if (!existsSync(file)) return undefined;
  const source = readFileSync(file, 'utf8');
  const program = platform === 'linux'
    ? systemdWords(/^ExecStart=(.*)$/m.exec(source)?.[1] ?? '')?.[0]
    : xmlUnescape(/<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(source)?.[1] ?? '');
  if (!program) throw new Error('Cannot identify the installed service program.');
  return program;
}

/** Stop the running service without removing its unit, for an operator acting on the volume underneath it. */
export const stopService = serviceMutation((spec: ServiceSpec, options: ServiceOptions & { saveTask?: (backup: WindowsTaskBackup) => void }, previous): void => {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? platformRunner;
  const paths = servicePaths(spec, platform);
  if (platform === 'win32') {
    if (options.saveTask) {
      const xml = previous.registered ?? previous.file;
      if (!xml) throw new Error('Windows service has no readable task to save');
      const task = ownedTask(spec, xml);
      if (task.role === 'runner' && task.binaryPath !== spec.binaryPath) throw new Error('Windows runner program changed before update');
      if (task.role === 'server') {
        atomicWriteFileSync(previousTaskFile(spec), previous.bytes ?? taskBytes(xml), { durable: true, mode: 0o600 });
      }
      options.saveTask({ xml, fileBase64: previous.bytes?.toString('base64') });
    }
    removeTask(spec, runner, previous);
  } else for (const [command, ...args] of lifecycleCommands(spec.unit, paths, platform).unload) runner(command!, args);
});

function directTask(spec: ServiceSpec, task: WindowsAction): string {
  return renderWindowsTask({ ...spec, pathEnv: servicePathEnv(spec.binaryPath, spec.home, 'win32', task.folders) });
}

/** Start a service whose unit is already written. */
export const startService = serviceMutation((spec: ServiceSpec, options: ServiceOptions & { task?: WindowsTaskRestart }, previous): ServiceOutcome => {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? platformRunner;
  const paths = servicePaths(spec, platform);
  if (platform === 'win32' && options.task) {
    const { mode, previous: backup } = options.task;
    const task = ownedTask(spec, backup.xml);
    if (task.role === 'runner' && task.binaryPath !== spec.binaryPath) throw new Error('Saved task names another runner program');
    if (mode === 'restore') {
      const publication = backup.fileBase64 === undefined ? taskBytes(backup.xml) : Buffer.from(backup.fileBase64, 'base64');
      ownedTask(spec, serviceOutput({ stdoutBytes: publication }));
      return registerWindowsTask(spec, options, backup.xml, previous, publication);
    }
    return registerWindowsTask(spec, options, directTask(spec, task), previous);
  }
  if (!existsSync(paths.unitFile)) return { unitFile: paths.unitFile, loaded: false, running: false, changed: false, detail: 'no service unit is installed' };
  if (platform === 'win32') {
    const task = ownedTask(spec, previous.file!);
    const xml = (task.role === 'server' || !task.legacy) && task.binaryPath === spec.binaryPath
      ? directTask(spec, task)
      : previous.file!;
    return registerWindowsTask(spec, { ...options, keepRunning: true }, xml, previous);
  }
  const before = statusOfService(spec, options);
  if (before.loaded && before.running) return { unitFile: paths.unitFile, loaded: true, running: true, changed: false };
  for (const [command, ...args] of lifecycleCommands(spec.unit, paths, platform).load) runner(command!, args);
  const verify = statusOfService(spec, options);
  return { unitFile: paths.unitFile, loaded: verify.loaded, running: verify.running, changed: true, ...(verify.unread && { unread: true }), ...(verify.detail === undefined ? {} : { detail: verify.detail }) };
});

/** Windows starts a task that ended again within the minute, so a service with nothing left to do switches its own off. Installing it switches it on. */
export function restService(spec: ServiceSpec, options: ServiceOptions = {}): void {
  if ((options.platform ?? process.platform) === 'win32') (options.runner ?? platformRunner)('schtasks', ['/Change', '/TN', spec.unit.unitName, '/DISABLE']);
}

export class ServiceStopFailed extends Error {}

/**
 * Stop the service and remove its unit. The platform is asked to let go of the
 * unit whether or not its file is still there; removing a unit that is not
 * there is not an error.
 */
export const uninstallService = serviceMutation((spec: ServiceSpec, options: ServiceOptions, previous): { unitFile: string; removed: boolean } => {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? platformRunner;
  const paths = servicePaths(spec, platform);
  const retirePrevious = platform === 'win32' && spec.unit.label === SERVER_UNIT.label && existsSync(previousTaskFile(spec));
  if (retirePrevious) ownedTask(spec, serviceOutput({ stdoutBytes: readFileSync(previousTaskFile(spec)) }));
  const before = statusOfService(spec, { ...options, inspectMissing: true });
  if (platform === 'win32') {
    try { removeTask(spec, runner, previous); }
    catch (cause) { throw new ServiceStopFailed(`service ${spec.unit.unitName} could not be removed; its unit was retained (${cause instanceof Error ? cause.message : String(cause)})`); }
  } else for (const [command, ...args] of lifecycleCommands(spec.unit, paths, platform).unload) runner(command!, args);
  const state = statusOfService(spec, { ...options, inspectMissing: true });
  if (state.loaded || state.running || (state.detail !== undefined && state.detail !== UNIT_NOT_HELD)) {
    throw new ServiceStopFailed(`service ${spec.unit.unitName} could not be stopped; its unit was retained (${state.detail ?? 'still held by the service manager'})`);
  }
  const removed = existsSync(paths.unitFile) || before.loaded || before.running;
  if (retirePrevious) rmSync(previousTaskFile(spec));
  if (platform === 'win32') rmSync(taskPublication(paths.unitFile), { force: true });
  rmSync(paths.unitFile, { force: true });
  return { unitFile: paths.unitFile, removed };
});

/** Why a written unit is not loaded, when the platform answered and does not hold it. */
export const UNIT_NOT_HELD = 'the unit is installed and the platform is not holding it';

export interface ServiceStatus {
  /** The process the platform reports, when its status exposes one. */
  pid?: number;
  /** Whether the unit file is written. */
  installed: boolean;
  /** Whether the platform holds the unit, to start at login. */
  loaded: boolean;
  /** Whether the platform reports its process running now. */
  running: boolean;
  /** Whether the platform gave no answer, so `loaded` and `running` are not known. */
  unread?: true;
  detail?: string;
}

/** What `systemctl is-active` exits with when it knows: active, not active, no such unit. It exits 1 when it cannot reach the manager. */
const SYSTEMD_ACTIVE_ANSWERS: readonly number[] = [0, 3, 4];
/** What `launchctl list <label>` exits with when it knows: held, no such service. Any other code is an error of its own. */
const LAUNCHD_LIST_ANSWERS: readonly number[] = [0, 113];

/**
 * Whether the platform says the service is not running. A platform that gives
 * no answer has not said so: one slow read is no evidence that a process ended.
 */
export function serviceReportedStopped(spec: ServiceSpec, options: ServiceOptions = {}): boolean {
  if ((options.platform ?? process.platform) === 'win32') {
    try { return !statusOfService(spec, { ...options, inspectMissing: true }).running; }
    catch { return false; }
  }
  const status = statusOfService(spec, { ...options, inspectMissing: true });
  return !status.running && status.unread !== true;
}

/**
 * Whether the platform is holding the service and running it, read from the
 * platform rather than from the unit file: launchd lists a running job with its
 * PID, systemd answers `is-active`, Task Scheduler reports the task's state.
 */
export function statusOfService(spec: ServiceSpec, options: ServiceOptions & { inspectMissing?: boolean; includePid?: boolean; holderPid?: number } = {}): ServiceStatus {
  const platform = options.platform ?? process.platform;
  const runner = options.runner ?? platformRunner;
  const paths = servicePaths(spec, platform);
  const installed = existsSync(paths.unitFile);
  if (!installed && options.inspectMissing !== true) return { installed, loaded: false, running: false, detail: 'no service unit is installed' };
  const ask = (probe: readonly string[]): CommandResult => runner(probe[0]!, probe.slice(1), { timeoutMs: probe[0] === 'powershell.exe' ? POWERSHELL_READ_TIMEOUT_MS : SERVICE_OWNERSHIP_READ_TIMEOUT_MS });
  let loaded: CommandResult;
  let running: boolean;
  let unread: boolean | undefined;
  let pid: number | undefined;
  if (platform === 'darwin') {
    loaded = ask(['launchctl', 'list', spec.unit.label]);
    const reportedPid = /"PID"\s*=\s*(\d+)/.exec(loaded.stdout ?? '');
    pid = loaded.status === 0 && reportedPid !== null ? Number(reportedPid[1]) : undefined;
    running = pid !== undefined && pid > 0;
    unread = loaded.status === null || !LAUNCHD_LIST_ANSWERS.includes(loaded.status);
  } else if (platform === 'linux') {
    loaded = ask(['systemctl', '--user', 'is-enabled', `${spec.unit.unitName}.service`]);
    const active = loaded.error === undefined ? ask(['systemctl', '--user', 'is-active', `${spec.unit.unitName}.service`]).status : null;
    running = active === 0;
    unread = active === null || !SYSTEMD_ACTIVE_ANSWERS.includes(active);
    if (running && options.includePid) {
      const reportedPid = ask(['systemctl', '--user', 'show', `${spec.unit.unitName}.service`, '--property=MainPID', '--value']);
      const value = Number(reportedPid.stdout?.trim());
      if (reportedPid.status === 0 && Number.isInteger(value) && value > 0) pid = value;
    }
  } else {
    const registration = windowsRegistration(spec, runner);
    if (!registration) return { installed, loaded: false, running: false, detail: UNIT_NOT_HELD };
    loaded = { status: 0 };
    running = registration.running;
    if (running && options.includePid) {
      const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
      const program = installed ? ownedTask(spec, serviceOutput({ stdoutBytes: readFileSync(paths.unitFile) })).binaryPath : spec.binaryPath;
      const holder = Number.isSafeInteger(options.holderPid) ? ' -and $_.ProcessId -eq ' + options.holderPid : '';
      const script = [
        '$scheduler = New-Object -ComObject Schedule.Service', '$scheduler.Connect()',
        `$task = $scheduler.GetFolder('\\').GetTask(${literal(spec.unit.unitName)})`,
        '$ids = @($task.GetInstances(0) | ForEach-Object { $_.EnginePID })',
        '$processes = @(Get-CimInstance Win32_Process)',
        `for ($depth = 0; $depth -lt ${MAX_TASK_PROCESS_DEPTH}; $depth++) { $next = @($processes | Where-Object { $ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }); if ($next.Count -eq 0) { break }; $ids += $next }`,
        `$processes | Where-Object { $ids -contains $_.ProcessId -and $_.ExecutablePath -eq ${literal(program)}${holder} } | Select-Object -First 1 -ExpandProperty ProcessId`,
      ].join('; ');
      const reported = ask(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script]);
      const value = Number(reported.stdout?.trim());
      if (reported.status === 0 && Number.isInteger(value) && value > 0) pid = value;
    }
  }
  if (loaded.error !== undefined || loaded.status === null || unread) return { installed, loaded: false, running: false, unread: true, detail: `the platform's service manager did not say` };
  if (loaded.status !== 0) return { installed, loaded: false, running, detail: UNIT_NOT_HELD };
  return running
    ? { installed, loaded: true, running: true, ...(pid === undefined ? {} : { pid }) }
    : { installed, loaded: true, running: false, detail: 'the platform holds the unit and its process is not running' };
}
