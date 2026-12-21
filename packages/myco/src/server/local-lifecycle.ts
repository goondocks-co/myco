import { operatorState } from '../runtime/operator-state.js';
import { getPluginVersion } from '../version.js';
import { servingRelease } from '@goondocks/myco-shared/server-update';
import { firstProgram, localOwner, localProgram, selectLocalProgram } from './local-program.js';
import { withOperatorLock } from '../runtime/operator-lock.js';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from '@goondocks/myco-shared/child-process';
import { setTimeout as delay } from 'node:timers/promises';
import { isProcessAlive } from '@goondocks/myco-shared';
import { homedir } from 'node:os';
import { inspectNativeDeployment, type NativeSqlite } from '@goondocks/myco-server/native';
import type { OwnerLinkState } from '@goondocks/myco-server/deployment';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { readLockHolder } from '@myco/utils/lifecycle-lock.js';
import { createLocalDeployment, localSecretNames, localStorageKeysReady, LOCAL_STORAGE_KEYS_MISSING, LOCAL_DATABASE_MISSING, DEFAULT_LOCAL_RECORD, peekLocalPaths, readLocalRecord, assertRecordServable } from './local.js';
import { setupLocalOwner, type LocalOwnerLink } from './local-owner.js';
import { hasPendingSignIn, registerGitHubApp, type RegisterOptions } from './github-app.js';
import { assertUnquotablePath, assertServiceTargetHome, defaultSpec, installService, startService, stopService, statusOfService, servicePaths, UNIT_NOT_HELD, type ServiceOptions, type ServiceSpec, type WindowsTaskRestart } from './service.js';

export interface LocalInspection {
  url?: string;
  creation: 'absent' | { incomplete: ('record' | 'secrets' | 'schema')[] } | 'complete' | 'behind' | { unavailable: string };
  signIn: 'absent' | 'configured' | { unavailable: string };
  owner: OwnerLinkState['state'] | { unavailable: string };
  ownerLinkExpiresAt?: number;
  serving: { mode: 'service' | 'foreground' | 'stopped'; pid: number | null; healthy: boolean };
}

export const LOCAL_HEALTH_TIMEOUT_MS = 2_000;
export const LOCAL_SERVICE_WAIT_MS = 30_000;
export const LOCAL_SCHEMA_BEHIND = 'native Deployment data needs update; run myco server update --target local before setup';
const HEALTH_POLL_MS = 500;

export interface LocalLifecycleDeps {
  native?: NativeSqlite;
  service?: ServiceOptions;
  binaryPath?: string;
  restoreProgram?: (release: string) => Promise<unknown>;
  userHome?: string;
  fetchImpl?: typeof fetch;
  /** File-only observations omit health checks. */
  checkRemote?: boolean;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  /** Consent for stopping the installed service during exclusive work. */
  confirmStop?: () => Promise<boolean>;
}

export function localServiceSpec(home: string, deps: LocalLifecycleDeps): ServiceSpec {
  return defaultSpec(localProgram(home)?.program ?? deps.binaryPath ?? process.execPath, deps.userHome ?? homedir(), deps.service?.platform ?? process.platform, home);
}

function cause(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return /busy|locked/i.test(message) ? 'busy' : message;
}

async function healthy(url: string, deps: LocalLifecycleDeps): Promise<boolean> {
  const timeout = AbortSignal.timeout(LOCAL_HEALTH_TIMEOUT_MS);
  const signal = deps.signal === undefined ? timeout : AbortSignal.any([deps.signal, timeout]);
  try {
    const response = await (deps.fetchImpl ?? fetch)(`${url}/health`, { signal, redirect: 'error' });
    await response.body?.cancel();
    return response.ok;
  } catch {
    deps.signal?.throwIfAborted();
    return false;
  }
}

/** Read creation, identity and serving state without taking a lease or reconciling the layout. */
export async function inspectLocal(home: string, deps: LocalLifecycleDeps = {}): Promise<LocalInspection> {
  home = path.resolve(home);
  const paths = peekLocalPaths(home);
  const result: LocalInspection = {
    creation: 'absent', signIn: 'absent', owner: 'none',
    serving: { mode: 'stopped', pid: null, healthy: false },
  };
  const incomplete: ('record' | 'secrets' | 'schema')[] = [];
  let url: string | undefined;
  let behind = false;
  try {
    const root = fs.lstatSync(paths.root, { throwIfNoEntry: false });
    if (root !== undefined && !root.isDirectory()) throw new Error('local Deployment volume must be a directory, not a symlink');
    if (!fs.existsSync(paths.recordFile)) incomplete.push('record');
    else {
      const record = readLocalRecord(paths);
      assertRecordServable(record);
      url = `http://127.0.0.1:${record.port}`;
      result.url = url;
    }
    const names = localSecretNames(paths);
    if (fs.existsSync(paths.recordFile) && !fs.existsSync(paths.databasePath)) throw new Error(LOCAL_DATABASE_MISSING);
    if (!localStorageKeysReady(paths)) {
      if (fs.existsSync(paths.databasePath)) throw new Error(LOCAL_STORAGE_KEYS_MISSING);
      incomplete.push('secrets');
    }
    result.signIn = names.has('GITHUB_CLIENT_ID') && names.has('GITHUB_CLIENT_SECRET') ? 'configured' : 'absent';
    if (!fs.existsSync(paths.databasePath)) incomplete.push('schema');
    else {
      try {
        const { version, deploymentId, owner } = await inspectNativeDeployment(paths.databasePath, deps.native);
        if (version !== null && version > SERVER_SCHEMA_VERSION) throw new Error("this Myco is older than the server's data; update Myco");
        if (!deploymentId || version === null || !Number.isSafeInteger(version) || version < 1) incomplete.push('schema');
        else if (version < SERVER_SCHEMA_VERSION) behind = true;
        else if (owner !== null) {
          result.owner = owner.state;
          if (owner.state === 'pending-link') result.ownerLinkExpiresAt = owner.expiresAt ?? undefined;
        }
      } catch (error) {
        if (/no such table|no such column/i.test(cause(error))) incomplete.push('schema');
        else throw error;
      }
    }
    result.creation = root === undefined ? 'absent' : incomplete.length > 0 ? { incomplete } : behind ? 'behind' : 'complete';
  } catch (error) {
    const unavailable = { unavailable: cause(error) };
    result.creation = unavailable;
    result.signIn = unavailable;
    result.owner = unavailable;
  }
  const spec = localServiceSpec(home, deps);
  try {
    if (fs.existsSync(servicePaths(spec, deps.service?.platform).unitFile)) assertServiceTargetHome(spec, deps.service);
  }
  catch (error) { result.creation = { unavailable: cause(error) }; return result; }
  const holder = liveServeHolder(paths.root);
  const service = statusOfService(spec, { ...deps.service, includePid: true, holderPid: holder?.pid });
  if (service.detail !== undefined && service.detail !== UNIT_NOT_HELD && service.installed && !service.loaded) {
    result.creation = { unavailable: service.detail };
  }
  result.serving = holder !== null
    ? { mode: holder.pid === service.pid ? 'service' : 'foreground', pid: holder.pid, healthy: false }
    : { mode: service.running ? 'service' : 'stopped', pid: service.pid ?? null, healthy: false };
  if (holder !== null && url !== undefined && deps.checkRemote !== false) result.serving.healthy = await healthy(url, deps);
  return result;
}

export interface LocalPreparePlan {
  retryCommand: string;
  port: number;
  signIn: RegisterOptions | 'skip';
  owner: 'mint' | 'skip';
  serve: 'service' | 'terminal';
}

export interface LocalPrepareDeps extends LocalLifecycleDeps {
  native: NativeSqlite;
  registerSignIn?: typeof registerGitHubApp;
  /** Explicit fresh-link recovery may replace a still-pending link. */
  renewOwnerLink?: boolean;
  terminalInstruction?: string;
}

async function pause(deps: LocalLifecycleDeps, ms: number): Promise<void> {
  deps.signal?.throwIfAborted();
  if (deps.sleep !== undefined) await deps.sleep(ms);
  else await delay(ms, undefined, { signal: deps.signal });
  deps.signal?.throwIfAborted();
}

async function waitForHealth(url: string, spec: ServiceSpec, terminal: boolean, deps: LocalLifecycleDeps): Promise<void> {
  const now = deps.now ?? Date.now;
  const deadline = now() + LOCAL_SERVICE_WAIT_MS;
  while (true) {
    const answered = await healthy(url, deps);
    const holder = liveServeHolder(peekLocalPaths(spec.env.MYCO_HOME!).root);
    if (answered && holder !== null && (terminal || holder.pid === statusOfService(spec, { ...deps.service, includePid: true, holderPid: holder.pid }).pid)) return;
    if (!terminal && now() >= deadline) {
      throw new Error(`Your Myco did not answer at ${url}; data was kept. Check ${servicePaths(spec, deps.service?.platform).errLog}; run myco server status --target local, then myco server install --target local`);
    }
    await pause(deps, HEALTH_POLL_MS);
  }
}

/** Start the native service and prove that its process holds the answering volume. */
export async function startLocalService(spec: ServiceSpec, url: string, deps: LocalLifecycleDeps = {}, action: 'install' | 'replace' | 'start' = 'start', task?: WindowsTaskRestart) {
  const home = spec.env.MYCO_HOME!;
  const outcome = action === 'install' ? await withOperatorLock(home, 'local', async () => {
    assertServiceTargetHome(spec, deps.service);
    const pin = localProgram(home);
    if (pin && pin.owner !== localOwner(home)) {
      const status = statusOfService(spec, { ...deps.service, inspectMissing: true });
      if (status.installed || status.running || status.loaded || liveServeHolder(peekLocalPaths(home).root)) {
        throw new Error('The service has another owner. Stop it with myco server uninstall --target local as that user before installing it here.');
      }
    }
    if (pin && !fs.existsSync(pin.program) && pin.release !== servingRelease(getPluginVersion())) await deps.restoreProgram?.(pin.release);
    const initial = firstProgram(spec, deps.service, pin ? deps.binaryPath ?? process.execPath : spec.binaryPath);
    selectLocalProgram(home, initial.release);
    return installService(initial.spec, deps.service);
  }) : action === 'replace' ? installService(spec, deps.service) : startService(spec, { ...deps.service, task });
  if (!outcome.loaded) throw new Error(`native service was not registered: ${outcome.detail ?? 'platform refused'}. Run myco server install --target local; check ${servicePaths(spec, deps.service?.platform).errLog}`);
  deps.log?.('Deployment service registered; waiting for its listener.');
  await waitForHealth(url, spec, false, deps);
  if (action === 'install') {
    const { operatorNotice } = operatorState('local');
    if (operatorNotice.read(home)?.paused) operatorNotice.clear(home);
  }
  return outcome;
}

/** Wait until the previous service releases its serving volume. */
export async function waitForLocalStop(home: string, deps: LocalLifecycleDeps): Promise<void> {
  const deadline = (deps.now ?? Date.now)() + LOCAL_SERVICE_WAIT_MS;
  while (liveServeHolder(peekLocalPaths(home).root) !== null) {
    if ((deps.now ?? Date.now)() >= deadline) throw new Error('native service did not release its volume; run myco server status --target local before retrying');
    await pause(deps, HEALTH_POLL_MS);
  }
}

/** Complete stopped-volume work before serving; restore the installed service even when that work fails. */
export async function prepareLocal(home: string, plan: LocalPreparePlan, deps: LocalPrepareDeps): Promise<{ ownerLink: LocalOwnerLink | null; url: string }> {
  home = path.resolve(home);
  deps.signal?.throwIfAborted();
  if (plan.serve === 'service' && (deps.service?.platform ?? process.platform) === 'linux') assertUnquotablePath(home, 'home');
  assertRecordServable({ ...DEFAULT_LOCAL_RECORD, port: plan.port });
  const before = await inspectLocal(home, { ...deps, checkRemote: false });
  for (const state of [before.creation, before.signIn, before.owner]) {
    if (typeof state === 'object' && 'unavailable' in state) throw new Error(`native Deployment unavailable: ${state.unavailable}`);
  }
  if (before.creation === 'behind') throw new Error(LOCAL_SCHEMA_BEHIND);
  const paths = peekLocalPaths(home);
  const record = fs.existsSync(paths.recordFile) ? readLocalRecord(paths) : { ...DEFAULT_LOCAL_RECORD, port: plan.port };
  if (record.port !== plan.port) throw new Error(`native Deployment uses port ${record.port}; keep that port in the setup plan`);
  const create = before.creation !== 'complete';
  const signIn = plan.signIn !== 'skip' && (before.signIn === 'absent' || hasPendingSignIn({ kind: 'local', paths }, plan.signIn.url));
  const pendingLive = before.owner === 'pending-link' && (before.ownerLinkExpiresAt ?? 0) > (deps.now ?? Date.now)();
  const mint = plan.owner === 'mint' && before.owner !== 'linked' && (!pendingLive || deps.renewOwnerLink === true);
  const exclusive = create || signIn || mint;
  if ((exclusive || plan.serve === 'service') && before.serving.mode === 'foreground') {
    throw new Error(`Your Myco is running in another terminal (process ${before.serving.pid}). Stop it there with Ctrl-C, then rerun ${plan.retryCommand}.`);
  }
  const spec = localServiceSpec(home, deps);
  const service = before.serving.mode === 'service' || plan.serve === 'service';
  const restoreService = before.serving.mode === 'service';
  if (exclusive && before.serving.mode === 'service' && !await deps.confirmStop?.()) {
    throw new Error('This stops your Myco for a moment; consent is required before continuing.');
  }
  let ownerLink: LocalOwnerLink | null = null;
  let failed: unknown;
  let workFailed = false;
  const url = `http://127.0.0.1:${record.port}`;
  try {
    if (exclusive && before.serving.mode === 'service') {
      stopService(spec, deps.service);
      await waitForLocalStop(home, deps);
    }
    if (create) createLocalDeployment(record, deps.native, paths);
    if (signIn && plan.signIn !== 'skip') {
      await (deps.registerSignIn ?? registerGitHubApp)({ ...plan.signIn, url: record.origin ?? url, target: { kind: 'local', paths } });
    }
    if (mint) ownerLink = await setupLocalOwner(paths, deps.native);
  } catch (error) { failed = error; workFailed = true; }
  finally {
    try {
      const shouldServe = workFailed ? restoreService : service;
      if (shouldServe) {
        const current = statusOfService(spec, deps.service);
        await startLocalService(spec, url, deps, workFailed || current.running || (current.installed && localProgram(home)) ? 'start' : 'install');
      } else if (!workFailed) deps.log?.(deps.terminalInstruction ?? 'In another terminal, run: myco server run --target local');
      if (!workFailed && !shouldServe) await waitForHealth(url, spec, true, deps);
    } catch (error) {
      if (workFailed) throw new AggregateError([failed, error], `native preparation failed (${cause(failed)}) and serving could not be restored (${cause(error)})`);
      throw error;
    }
  }
  if (workFailed) throw failed;
  return { ownerLink, url };
}

/** A fresh link requires the terminal's owner to stop and restart their own server. */
export async function recoverLocalOwnerLink(home: string, plan: LocalPreparePlan, deps: LocalPrepareDeps) {
  home = path.resolve(home);
  const state = await inspectLocal(home, { ...deps, checkRemote: false });
  if (state.serving.mode === 'foreground') {
    deps.log?.('Stop your Myco (Ctrl-C in its terminal); setup makes a fresh link.');
    while (liveServeHolder(peekLocalPaths(home).root) !== null) await pause(deps, HEALTH_POLL_MS);
  }
  return prepareLocal(home, { ...plan, owner: 'mint' }, { ...deps, renewOwnerLink: true,
    terminalInstruction: 'Start it again: myco server run --target local' });
}

export function liveServeHolder(root: string) {
  const holder = readLockHolder(`${root}.serve.lock`);
  if (holder === null || !Number.isSafeInteger(holder.pid) || holder.pid < 1 || !isProcessAlive(holder.pid)) return null;
  const birth = processStartedAt(holder.pid);
  return birth !== null && birth > holder.startedAt * 1_000 + PROCESS_START_PRECISION_MS ? null : holder;
}

const PROCESS_START_PRECISION_MS = 1_000;

/** A process born after the recorded lease cannot be that lease's owner. */
function processStartedAt(pid: number): number | null {
  if (pid === process.pid) return Date.now() - process.uptime() * 1_000;
  const probe = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`], { encoding: 'utf8', timeout: LOCAL_HEALTH_TIMEOUT_MS })
    : spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: LOCAL_HEALTH_TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } });
  const value = Date.parse(probe.stdout?.trim() ?? '');
  return probe.status === 0 && Number.isFinite(value) ? value : null;
}
