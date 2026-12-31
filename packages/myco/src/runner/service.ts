/** Per-user executor units with credential-class commands over the shared platform adapter. */
import { readWindowsAction } from '../runtime/windows-task.js';
import { executorLog } from '../runtime/service-arguments.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { systemdEnvironment, systemdWords } from '@goondocks/myco-shared/shell-command';
import { deploymentUrl } from '../member/registry.js';
import { HARNESSES } from './harnesses.js';
import { locate } from './detect.js';
import { workerHolder, workerLockDir } from './instance.js';
import {
  serviceOutput,
  installService,
  servicePathEnv,
  servicePaths,
  statusOfService,
  uninstallService,
  type ServiceOptions,
  type ServiceOutcome,
  type ServiceSpec,
  type ServiceUnit,
} from '../server/service.js';
import type { LockHolder } from '../utils/lifecycle-lock.js';

const UNIT_ID_HEX_CHARS = 16;

/**
 * Seconds before a worker that exited is started again. A worker exits on its
 * own only when the Deployment refused it, and a refusal answered again every
 * few seconds is load on the Deployment and noise in the log.
 */
export const WORKER_RESTART_DELAY_SECONDS = 60;

/** The Deployment, credential home and machine paths an executor service names. */
export interface WorkerServiceTarget {
  executor?: 'runner' | 'legacy-member';
  serverUrl: string;
  /** The credential home the unit reads through MYCO_HOME. */
  mycoHome: string;
  /** The installed `myco` binary the unit runs. */
  binaryPath: string;
  /** The user's home directory. */
  home: string;
  platform?: NodeJS.Platform;
}

/** Deployment and credential home name the unit; machine-wide locks serialize execution. */
export function workerServiceUnit(serverUrl: string, mycoHome: string, executor: 'runner' | 'legacy-member' = 'legacy-member'): ServiceUnit {
  const url = deploymentUrl(serverUrl);
  const id = crypto.createHash('sha256').update(JSON.stringify([url, path.resolve(mycoHome)])).digest('hex').slice(0, UNIT_ID_HEX_CHARS);
  return unitWithId(id, url, executor);
}

function unitWithId(id: string, url: string, executor: 'runner' | 'legacy-member' = 'legacy-member'): ServiceUnit {
  const kind = executor === 'runner' ? 'runner' : 'worker';
  return {
    label: `co.goondocks.myco-${kind}.${id}`,
    unitName: `myco-${kind}-${id}`,
    description: `Myco ${kind} for ${url}`,
    args: executor === 'runner' ? ['runner', 'run', '--server', url] : ['worker', '--server', url],
    logName: executorLog(kind, url),
    restartDelaySeconds: WORKER_RESTART_DELAY_SECONDS,
    ...(executor === 'runner' ? { restartOnFailureOnly: true } : {}),
  };
}

/** A worker unit found on disk, with the Deployment and member home it names where it can be read. */
export interface FoundWorkerUnit {
  executor: 'runner' | 'legacy-member';
  unitFile: string;
  serverUrl: string | null;
  mycoHome: string | null;
  spec: ServiceSpec;
}

const UNIT_FILE = {
  darwin: /^co\.goondocks\.myco-(worker|runner)\.([0-9a-f]{16})\.plist$/,
  linux: /^myco-(worker|runner)-([0-9a-f]{16})\.service$/,
  win32: /^myco-(worker|runner)-([0-9a-f]{16})\.task\.xml$/,
} as const;

const unescapeXml = (value: string): string =>
  value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function readLinuxUnit(text: string): { args: string[] | null; home: string | undefined } {
  const command = /^ExecStart=(.*)$/m.exec(text)?.[1];
  return { args: command === undefined ? null : systemdWords(command), home: systemdEnvironment(text)?.MYCO_HOME };
}

function readWindowsUnit(text: string) {
  const unit = readWindowsAction(text);
  if (unit?.role !== 'runner' && unit?.role !== 'worker') return null;
  return { executor: unit.role === 'runner' ? 'runner' : 'legacy-member',
    binaryPath: unit.binaryPath, home: unit.home, serverUrl: unit.args.at(-1)! };
}

/** Read the installed runner unit's program, refusing an unreadable or foreign unit. */
export function installedRunnerTarget(target: WorkerServiceTarget): WorkerServiceTarget {
  const platform = target.platform ?? process.platform;
  const spec = workerServiceSpec({ ...target, executor: 'runner' }, []);
  const file = servicePaths(spec, platform).unitFile;
  let text: string;
  try {
    text = serviceOutput({ stdoutBytes: fs.readFileSync(file) });
    if (platform === 'darwin') text = unescapeXml(text);
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return target; throw error; }
  let binaryPath: string | undefined, serverUrl: string | undefined, home: string | undefined;
  if (platform === 'darwin') {
    const argumentsText = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1];
    const args = [...(argumentsText ?? '').matchAll(/<string>([\s\S]*?)<\/string>/g)].map(match => match[1]);
    if (args[1] === 'runner' && args[2] === 'run' && args[3] === '--server') { binaryPath = args[0]; serverUrl = args[4]; }
    home = /<key>MYCO_HOME<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(text)?.[1];
  } else if (platform === 'linux') {
    const { args, home: recordedHome } = readLinuxUnit(text);
    if (args?.length === 5 && args[1] === 'runner' && args[2] === 'run' && args[3] === '--server') {
      binaryPath = args[0]; serverUrl = args[4];
    }
    home = recordedHome;
  } else if (platform === 'win32') {
    const task = readWindowsUnit(text);
    if (task?.executor === 'runner') ({ binaryPath, serverUrl, home } = task);
  }
  if (binaryPath === undefined || !(platform === 'win32' ? path.win32 : path).isAbsolute(binaryPath) || home !== target.mycoHome || serverUrl !== target.serverUrl) {
    throw new Error(`runner unit ${file} does not name this Deployment and home with an absolute runner program`);
  }
  return { ...target, binaryPath };
}

/**
 * Every worker unit written for this user, whichever home wrote it. The
 * Deployment and home are read back from the unit's own arguments and
 * environment; a unit that cannot be read names neither, and can still be
 * removed by its file name.
 */
export function listWorkerUnits(home: string, platform: NodeJS.Platform = process.platform, includeRunners = false): FoundWorkerUnit[] {
  const pattern = UNIT_FILE[platform as keyof typeof UNIT_FILE];
  if (pattern === undefined) return [];
  const probe: ServiceSpec = {
    unit: unitWithId('0'.repeat(UNIT_ID_HEX_CHARS), 'https://unit.invalid'), binaryPath: '/myco', home, pathEnv: '', logDir: home, env: {},
  };
  const dir = path.dirname(servicePaths(probe, platform).unitFile);
  if (!fs.existsSync(dir)) return [];
  const found: FoundWorkerUnit[] = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const match = pattern.exec(name);
    if (match === null || (!includeRunners && match[1] === 'runner')) continue;
    const executor = match[1] === 'runner' ? 'runner' : 'legacy-member';
    const id = match[2]!;
    const unitFile = path.join(dir, name);
    const raw = serviceOutput({ stdoutBytes: fs.readFileSync(unitFile) });
    const text = platform === 'darwin' ? unescapeXml(raw) : raw;
    const linux = platform === 'linux' ? readLinuxUnit(text) : null;
    const windows = platform === 'win32' ? readWindowsUnit(text) : null;
    const owned = windows?.executor === executor ? windows : null;
    const serverIndex = linux?.args?.indexOf('--server') ?? -1;
    const serverUrl = platform === 'win32' ? owned?.serverUrl ?? null : linux === null ? /--server(?:<\/string>\s*<string>|\s+)([^<\s"]+)/.exec(text)?.[1] ?? null
      : serverIndex < 0 ? null : linux.args?.[serverIndex + 1] ?? null;
    const mycoHome = platform === 'win32' ? owned?.home ?? null : linux === null ? /MYCO_HOME(?:<\/key><string>|=)([^<\n"]+)/.exec(text)?.[1] ?? null : linux.home ?? null;
    found.push({
      executor, unitFile, serverUrl, mycoHome,
      spec: { ...probe, ...(owned ? { binaryPath: owned.binaryPath, env: { MYCO_HOME: owned.home } } : {}), unit: unitWithId(id, serverUrl ?? 'https://unit.invalid', executor) },
    });
  }
  return found;
}

/** Directories holding the harnesses this machine has, so a service finds them without a login shell's `PATH`. */
export function harnessDirectories(find: (binary: string) => string | null = locate): string[] {
  const binaries = HARNESSES.flatMap((h) => (h.launch.kind === 'sidecar' ? [h.binary, h.launch.binary] : [h.binary]));
  const dirs = binaries.map(find).filter((found): found is string => found !== null).map((found) => path.dirname(found));
  return [...new Set(dirs)];
}

export function workerServiceSpec(target: WorkerServiceTarget, harnessDirs: readonly string[]): ServiceSpec {
  const platform = target.platform ?? process.platform;
  return {
    unit: workerServiceUnit(target.serverUrl, target.mycoHome, target.executor),
    binaryPath: target.binaryPath,
    home: target.home,
    pathEnv: servicePathEnv(target.binaryPath, target.home, platform, harnessDirs),
    logDir: path.join(target.mycoHome, 'logs'),
    env: { MYCO_HOME: target.mycoHome },
  };
}

/** What a worker service needs before one is written. */
/** Install the worker unit. A worker already running under the same unit, give or take its `PATH`, keeps running. */
export function installWorkerService(target: WorkerServiceTarget, harnessDirs: readonly string[], options: ServiceOptions = {}): ServiceOutcome {
  return installService(workerServiceSpec(target, harnessDirs), { platform: target.platform, ...options, keepRunning: true });
}

export function uninstallWorkerService(target: WorkerServiceTarget, options: ServiceOptions = {}): { unitFile: string; removed: boolean } {
  return uninstallService(workerServiceSpec(target, []), { platform: target.platform, ...options });
}

/** A worker service's state: the unit, whether the platform holds it, which process serves the Deployment, and where it writes. */
export interface WorkerServiceStatus {
  unitFile: string;
  installed: boolean;
  loaded: boolean;
  running: boolean;
  /** Whether the platform gave no answer, so `loaded` and `running` are not known. */
  unread?: true;
  detail?: string;
  /** The process serving this Deployment on this machine, whichever started it. */
  serving: LockHolder | null;
  outLog: string;
  errLog: string;
}

/** Installed service ownership is established by its unit file, without contacting the manager. */
export function workerServiceInstalled(target: WorkerServiceTarget): boolean {
  return fs.existsSync(servicePaths(workerServiceSpec(target, []), target.platform ?? process.platform).unitFile);
}

export function workerServiceStatus(
  target: WorkerServiceTarget, options: ServiceOptions & { lockDir?: string } = {},
): WorkerServiceStatus {
  const spec = workerServiceSpec(target, []);
  const platform = target.platform ?? process.platform;
  const paths = servicePaths(spec, platform);
  const state = statusOfService(spec, { platform, ...options });
  return {
    unitFile: paths.unitFile,
    installed: state.installed,
    loaded: state.loaded,
    running: state.running,
    ...(state.unread && { unread: true }),
    ...(state.detail === undefined ? {} : { detail: state.detail }),
    serving: workerHolder(options.lockDir ?? workerLockDir(target.home), target.serverUrl),
    outLog: paths.outLog,
    errLog: paths.errLog,
  };
}
