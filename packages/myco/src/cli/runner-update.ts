/** Runner update commands share the supervisor's release and binary handoff capability. */
import { readyExecutable } from '../install/place-binary.js';
import { readInstallMarker } from '@myco/install/marker-reader.js';
import { effectiveUpdateChannel, recordUpdateCheck } from '../upgrade/check-cache.js';
import { channelAdmits } from '../upgrade/release-choice.js';
import { getPluginVersion } from '../version.js';
import fs from 'node:fs';
import path from 'node:path';
import semver from 'semver';
import { resolveMycoHome } from '../paths/home.js';
import { holdWorkerInstance, workerHolder, workerLockDir } from '../runner/instance.js';
import { isLiveRunner, readRunnerRecord, runnerRunRoot } from '../runner/runner-registry.js';
import { workerServiceSpec, installedRunnerTarget, workerServiceStatus } from '../runner/service.js';
import { runnerProgramVersion } from '../runner/program.js';
import { createRunnerUpdateController, readRunnerUpdateState, runnerUpdateStatePath, type OwnUpdate, type RunnerLocalArtifactInput, type RunnerUpdateAvailability, type RunnerUpdateController, type RunnerUpdateDeps, type RunnerUpdateReceipt, type RunnerUpdateSelection, type RunnerUpdateState, type RunnerUpdateTransaction } from '../runner/update.js';
import { runRunnerUpdateHelper, type RunnerUpdateHelperDeps } from '../runner/update-helper.js';
import { startService, stopService } from '../server/service.js';
import { presenceOf } from '../utils/process-presence.js';
import { RUNNER_REQUEST_TIMEOUT_MS, runnerRequestSignal } from '../runner/request.js';
import { runningJob } from '../runner/run-directory.js';
import { endLeftAgents } from '../runner/process-group.js';
import { postRunnerRoute, RUNNER_HAND_BACK_PATH } from '../runner/runner-routes.js';
import { taskWords } from '@goondocks/myco-shared/task-words';
import { agoWords, clockWords } from '@goondocks/myco-shared/time-words';
import { executorServiceTarget, executionDeploymentUrls } from './worker-service.js';
import type { RunnerServiceDeps } from './runner-service.js';

export interface RunnerUpdateCliDeps extends RunnerServiceDeps {
  update?: RunnerUpdateDeps;
  updateHelper?: RunnerUpdateHelperDeps;
  version?: string;
  programVersion?: (file: string) => string;
  sourceArtifact?: RunnerLocalArtifactInput;
  /** Whether to wait, for a short time, until the runner has taken the update: its server was updated in the same run. Not on Windows, where the wait would hold the program. */
  settle?: boolean;
  /** How long an update this machine makes by itself is waited for; defaults to `OWN_UPDATE_WAIT_MS`. */
  ownUpdateWaitMs?: number;
  /** The command that updates without waiting for the running job, as the person would type it; defaults to this runner's own. */
  nowCommand?: string;
}

export function runnerUpdater(serverUrl: string, deps: RunnerUpdateCliDeps, log: (line: string) => void, running = false): RunnerUpdateController {
  const home = deps.mycoHome ?? resolveMycoHome();
  const caller = executorServiceTarget(serverUrl, { ...deps, mycoHome: home }, 'runner');
  let unavailable = false;
  let installed = caller;
  try { installed = installedRunnerTarget(caller); }
  catch (error) {
    if (!running) throw error;
    unavailable = true;
    log('runner update service metadata unavailable: ' + String(error));
  }
  const foreground = running && path.resolve(caller.binaryPath) !== path.resolve(installed.binaryPath);
  const target = foreground ? caller : installed;
  if (foreground) log('foreground runner uses another program; service updates require the installed runner');
  let currentVersion = deps.version ?? getPluginVersion();
  // The installed program itself is asked, also where this process was started from it: another runner's update may have replaced it since.
  if (!running && (deps.sourceArtifact !== undefined || deps.version === undefined)) {
    if (!fs.existsSync(target.binaryPath)) { currentVersion = 'unknown'; log('installed runner program is unavailable'); }
    else try { currentVersion = (deps.programVersion ?? runnerProgramVersion)(target.binaryPath); }
    catch (error) { currentVersion = 'unknown'; log(error instanceof Error ? error.message : String(error)); }
  }
  return createRunnerUpdateController({
    serverUrl, home, binaryPath: target.binaryPath, currentVersion,
    serviceSpec: workerServiceSpec(target, []), platform: deps.platform, log,
    taskRunner: running && !foreground && !unavailable ? deps.runner : undefined,
    runningService: running && !foreground && !unavailable,
    deps: { ...deps.update, ...(foreground || unavailable ? { serviceInstalled: () => false } : {}), ...(deps.now === undefined ? {} : { now: deps.now }) },
  });
}

export function activeRunnerSupports(home: string, serverUrl: string, lockDir: string, pid: number | undefined, feature: 'localArtifacts' | 'taskRefresh'): boolean {
  const capability = readRunnerUpdateState(home).runtimeCapabilities?.[serverUrl];
  const holder = workerHolder(lockDir, serverUrl);
  return holder !== null && holder.pid === pid && capability?.[feature] === true
    && capability.pid === holder.pid && capability.lockStartedAt === holder.startedAt;
}

/** Whether nothing is queued because this machine's server cannot serve the release yet, or the version named is not one to install here; which is said. */
async function saidDeclined(update: RunnerUpdateController, deps: RunnerUpdateCliDeps, selection: RunnerUpdateSelection): Promise<boolean> {
  if (deps.sourceArtifact) return false;
  let words: string | undefined;
  // A check that fails here is made again, and reported, by the update itself.
  try { words = await update.declined(selection); } catch { return false; }
  if (words !== undefined) (deps.stdout ?? console.log)(words);
  return words !== undefined;
}

/** How long the wait between two asks of a server that does not answer is, and between two looks at the instance lock. */
const HAND_BACK_RETRY_MS = 1_000;
const LOCK_POLL_MS = 100;

/** The job a runner process works on, in the middle of a sentence: "titling and summarizing sessions, since 14:05 (3 min ago)". */
function jobWords({ task, since }: NonNullable<ReturnType<typeof runningJob>>, now: number): string {
  return `${taskWords(task).doing}${since === null ? '' : `, since ${clockWords(since)} (${agoWords(since, now)})`}`;
}

/** Give the server back the job this runner was stopped in. A server that takes none back starts it again once its lease ends, and the update goes on either way. */
async function handBack(serverUrl: string, home: string, deps: RunnerUpdateCliDeps, attemptId: string | null): Promise<void> {
  const signal = runnerRequestSignal();
  for (;;) {
    const token = readRunnerRecord(serverUrl, home)?.token;
    const answer = token === undefined ? undefined : await postRunnerRoute(serverUrl, token, RUNNER_HAND_BACK_PATH, { attemptId }, deps.fetch, signal, home);
    if (answer?.class === 'acked' && typeof answer.body.handedBack === 'number') return;
    if (answer?.class !== 'retry' || signal.aborted) break;
    await new Promise(resolve => setTimeout(resolve, HAND_BACK_RETRY_MS));
  }
  (deps.stdout ?? console.log)('The server did not take the job back at once. It starts the job again by itself in a few minutes.');
}

/** The runner service as stopped for an immediate update. */
interface StoppedRunner {
  /** The job it was at work on. */
  job?: ReturnType<typeof runningJob>;
  runner: number | null;
  /** Whether it has been started again since. */
  serving: boolean;
  /** The release it still ran, where the newest one is on disk already and starting it again is the whole update. */
  replaced?: string;
}

/** How long a command waits for an update this machine makes by itself, and how long is between two looks at it. */
const OWN_UPDATE_WAIT_MS = 90_000;
const OWN_UPDATE_POLL_MS = 500;
const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const standingWords = (serverUrl: string): string => `To see how it stands, run myco runner status --server ${serverUrl}`;
/** Windows does not replace a program that runs, and this command may be that program: there it never waits for a replacement. */
const holdsProgram = (deps: RunnerUpdateCliDeps): boolean => (deps.platform ?? process.platform) === 'win32';
const stillGoesOn = (serverUrl: string): string => `It takes longer than this command waits, and goes on by itself. ${standingWords(serverUrl)}`;

function ownUpdateWords({ stage, release }: OwnUpdate): string | undefined {
  switch (stage) {
    case 'looking': return 'This machine is already looking for a newer release by itself.';
    case 'installing': return `This machine is already updating itself${release === undefined ? '' : ` to Myco ${release}`}.`;
    case 'checking': return `Myco ${release} is installed, and Myco is checking that the runner works with it.`;
    case 'returning': return `The new release did not hold, and this machine is going back to Myco ${release}.`;
    case 'other': return 'Another update of Myco is already running on this machine.';
    case 'cleaning': return undefined;
  }
}

/** The release the program on disk names now, whoever put it there. */
const installedVersion = (serverUrl: string, deps: RunnerUpdateCliDeps): string => runnerUpdater(serverUrl, deps, () => {}).statusPayload().currentVersion;

/**
 * Wait for an update this machine makes by itself, or for the one `request` asks for, and say each step as it is
 * reached and how it ended. Only the result of an update seen here, or of that request, counts as its end. `updated`:
 * its release is on disk. `trial`: so it is, and time ran out while it is still checked. `failed`: it did not go
 * through. `over`: it ended with nothing installed, so there is something left to decide. `late`: time ran out before
 * its release was in place.
 */
async function followOwnUpdate(serverUrl: string, home: string, update: RunnerUpdateController, deps: RunnerUpdateCliDeps, until: number, request?: string): Promise<'updated' | 'trial' | 'failed' | 'over' | 'late'> {
  const out = deps.stdout ?? console.log;
  const next = `Next: myco runner status --server ${serverUrl}`;
  const receipts = (state: RunnerUpdateState): RunnerUpdateReceipt[] => Object.values(state.lastResults ?? {});
  const before = new Set(receipts(readRunnerUpdateState(home)).map(receipt => JSON.stringify(receipt)));
  const attempts = new Set<string | undefined>();
  let said: string | undefined;
  for (;;) {
    // Read before the results, so that an update that ends between the two is still found among them.
    const own = update.underWay();
    if (own?.attempt !== undefined) attempts.add(own.attempt);
    const state = readRunnerUpdateState(home);
    // The result of a request is its own whenever it came, also before this wait began.
    const ended = receipts(state).find(receipt => request !== undefined ? receipt.requestId === request
      : !before.has(JSON.stringify(receipt)) && receipt.attemptId !== undefined && attempts.has(receipt.attemptId));
    if (ended?.result === 'no_update') return 'over';
    if (ended?.result === 'updated') {
      const installed = installedVersion(serverUrl, deps);
      if (installed === ended.toVersion) { out(`Myco: from ${ended.fromVersion} to ${ended.toVersion} (updated).`); return 'updated'; }
      out(`Myco ${ended.toVersion} was installed, but this machine has ${installed} now. ${next}`);
      return 'failed';
    }
    if (ended !== undefined) {
      const reason = ended.reason?.replace(/\.$/, '');
      out(`The update${ended.toVersion === ended.fromVersion ? '' : ` to Myco ${ended.toVersion}`} did not go through${reason === undefined ? '' : `: ${reason}`}. This machine runs Myco ${ended.fromVersion}. ${next}`);
      return 'failed';
    }
    const waits = request === undefined ? own !== undefined && own.stage !== 'cleaning' : state.requests?.[serverUrl]?.id === request || state.transaction?.requestId === request;
    if (!waits) {
      if (request === undefined) return 'over';
      out(`Another update was asked for in place of this one. ${next}`);
      return 'failed';
    }
    const words = own === undefined ? undefined : ownUpdateWords(own);
    if (words !== undefined && holdsProgram(deps)) {
      out(`${words} Windows can replace Myco only once this command has ended, so it doesn't wait for it. ${standingWords(serverUrl)}`);
      return 'late';
    }
    if (words !== undefined && words !== said) out(said === undefined ? `${words} Waiting for it to finish.` : words);
    said = words ?? said;
    if (performance.now() >= until) {
      const trial = own?.stage === 'checking' && (request === undefined || state.transaction?.requestId === request) ? state.transaction : undefined;
      if (trial !== undefined && installedVersion(serverUrl, deps) === trial.toVersion) {
        out(`Myco ${trial.toVersion} is installed and still being checked. If the check fails, this runner goes back to Myco ${trial.fromVersion}. ${standingWords(serverUrl)}`);
        return 'trial';
      }
      out(stillGoesOn(serverUrl));
      return 'late';
    }
    await pause(OWN_UPDATE_POLL_MS);
  }
}

/**
 * Whether the installed release is what was asked for: the one named, or what the machine's own update chose for the
 * channel it follows. That channel may have changed since, so it has to admit the release too.
 */
function answers(home: string, selection: RunnerUpdateSelection, installed: string): boolean {
  if (selection.targetVersion !== undefined) return selection.targetVersion === installed;
  const follows = effectiveUpdateChannel(home);
  return !selection.aheadOfServer && (selection.channel ?? follows) === follows && channelAdmits(installed, follows);
}

/** Say why an immediate update installs nothing, with the runner left at work. Answers whether that is what was asked for: the newest release is installed. */
function saidNothingToInstall(serverUrl: string, home: string, update: RunnerUpdateController, deps: RunnerUpdateCliDeps, selection: RunnerUpdateSelection, found: Extract<RunnerUpdateAvailability, { version: null }>): boolean {
  const out = deps.stdout ?? console.log;
  if (found.why === 'current' && !leavesSource(home, deps)) { sayInstalled(serverUrl, home, update, selection, out); return true; }
  out(`${found.why === 'held' ? '' : 'Nothing to install: '}${found.words}${found.words.endsWith('.') ? '' : '.'} The runner was not stopped.`);
  return found.why === 'current';
}

/** Check immediately, or queue the same idle operation the running supervisor executes. */
export async function updateRunner(serverUrl: string, checkOnly: boolean, deps: RunnerUpdateCliDeps, selection: RunnerUpdateSelection = {}, immediate = false): Promise<boolean> {
  if (!immediate) return updateRunnerIdle(serverUrl, checkOnly, deps, selection);
  if (checkOnly) throw new Error('--now and --check cannot be combined');
  const home = deps.mycoHome ?? resolveMycoHome();
  if (!isLiveRunner(readRunnerRecord(serverUrl, home))) throw new Error(`this machine is not registered with ${serverUrl}`);
  const out = deps.stdout ?? console.log;
  let update = runnerUpdater(serverUrl, deps, out);
  const target = installedRunnerTarget(executorServiceTarget(serverUrl, { ...deps, mycoHome: home }, 'runner'));
  const spec = workerServiceSpec(target, []);
  const options = { platform: target.platform, runner: deps.runner };
  if (!workerServiceStatus(target, options).installed) throw new Error('runner service is not installed; run myco runner install first');
  const lockDir = deps.lockDir ?? workerLockDir(deps.home);
  out('Checking whether a newer release exists.');
  let found = await update.available(selection, deps.sourceArtifact), followed = false;
  const until = performance.now() + (deps.ownUpdateWaitMs ?? OWN_UPDATE_WAIT_MS);
  for (let unnamed = 0; found.version === null && found.why === 'busy';) {
    // A hold that ended between the two reads names nothing, so what is still not named is asked once more.
    if (update.underWay() === undefined) { if (++unnamed > 1) break; }
    else {
      const ended = await followOwnUpdate(serverUrl, home, update, deps, until);
      if (ended === 'late' || ended === 'failed') return false;
      if (ended === 'trial') return answers(home, selection, installedVersion(serverUrl, deps));
      if (ended === 'updated') followed = answers(home, selection, installedVersion(serverUrl, deps));
      if (performance.now() >= until) { if (!followed) out(stillGoesOn(serverUrl)); return followed; }
    }
    await pause(OWN_UPDATE_POLL_MS);
    // That update may have replaced the program, and with it the version to go on from.
    update = runnerUpdater(serverUrl, deps, out);
    found = await update.available(selection, deps.sourceArtifact);
  }
  // Read once the wait for the releases is over: the runner may have been started again meanwhile.
  const holder = workerHolder(lockDir, serverUrl);
  const { currentVersion } = update.statusPayload();
  // A runner reports the program it runs before it records what it can do. Another runner's update may have replaced that program on disk.
  const reported = readRunnerUpdateState(home).reports?.[serverUrl]?.currentVersion;
  const replaced = found.version === null && found.why === 'current' && reported !== undefined && reported !== currentVersion
    && activeRunnerSupports(home, serverUrl, lockDir, holder?.pid, 'localArtifacts') ? reported : undefined;
  if (followed && found.version === null && replaced === undefined && (found.why === 'current' || found.why === 'busy')) return true;
  if (found.version === null && replaced === undefined) return saidNothingToInstall(serverUrl, home, update, deps, selection, found);
  if ((target.platform ?? process.platform) === 'win32') {
    const ready = readyExecutable(target.binaryPath, 'win32');
    if (!ready.runs) throw new Error('Immediate update refused before stopping the runner. ' + ready.detail +
      ' Run myco runner update --server ' + serverUrl + ' from the installed runner release.');
  }
  const stopped: StoppedRunner = { runner: holder?.pid ?? null, serving: false, ...(replaced === undefined ? {} : { replaced }) };
  /** Leave the service running, by whoever is to start it. */
  const resume = (): void => {
    const pending = readRunnerUpdateState(home);
    if ((target.platform ?? process.platform) === 'win32' && pending.guardian && pending.transaction?.ownerPid === process.pid) {
      out('The update helper starts the runner service after this command exits.');
      return;
    }
    if (stopped.serving) return;
    out('Starting runner service.');
    const started = startService(spec, options);
    if (started.unread) out(`Whether the runner service is running could not be read. Check with myco runner status --server ${serverUrl}`);
    else if (!started.running) throw new Error(started.detail ?? 'runner service did not start');
  };
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
  const handlers = Object.entries(signals).map(([signal, code]) => {
    const handler = (): void => {
      try { resume(); }
      catch (error) { (deps.stderr ?? console.error)(`runner service restart failed: ${error instanceof Error ? error.message : String(error)}`); }
      process.exit(code);
    };
    process.once(signal, handler);
    return { signal, handler };
  });
  const job = holder === null ? undefined : runningJob(runnerRunRoot(serverUrl, home), holder.pid);
  if (job !== undefined) out(`Stopping the running job: ${jobWords(job, (deps.now ?? Date.now)())}. It starts again by itself after the update.`);
  stopped.job = job;
  out('Stopping runner service for immediate update.');
  try {
    stopService(spec, options);
    const after = workerServiceStatus(target, options);
    if (after.running || after.unread) throw new Error(`${after.unread ? 'whether the runner service stopped could not be read' : 'runner service did not stop'}; no update applied`);
    out('Applying runner update under the instance lock.');
    return await updateRunnerIdle(serverUrl, false, { ...deps, binaryPath: target.binaryPath }, selection, stopped);
  } finally {
    try { resume(); } finally { for (const { signal, handler } of handlers) process.off(signal, handler); }
  }
}

/**
 * Whether the newest release is the one installed, so a busy runner has nothing to wait for: `current`, or `trial` while
 * that release is still being checked and may be rolled back. Anything unsure is neither and is queued: a check or record that cannot be read, a record still to be repaired, a program whose version is
 * unknown, a request already waiting, which only a new one replaces, and another version being installed.
 */
async function newestInstalled(serverUrl: string, home: string, update: RunnerUpdateController, selection: RunnerUpdateSelection, checking: () => void): Promise<'current' | 'trial' | null> {
  try {
    const { currentVersion } = update.statusPayload();
    const state = readRunnerUpdateState(home);
    if (semver.valid(currentVersion) === null || state.metadataFailure !== undefined || state.requests?.[serverUrl] !== undefined) return null;
    if (state.transaction !== undefined && state.transaction.toVersion !== currentVersion) return null;
    const installed = (): 'current' | 'trial' => readRunnerUpdateState(home).transaction === undefined ? 'current' : 'trial';
    if (selection.targetVersion !== undefined) return selection.targetVersion === currentVersion ? installed() : null;
    checking();
    const found = await update.check(selection);
    return found.channel !== null && (found.latestVersion === null || found.latestVersion === currentVersion) ? installed() : null;
  } catch { return null; }
}

const leavesSource = (home: string, deps: RunnerUpdateCliDeps): boolean => deps.sourceArtifact === undefined && readInstallMarker(home)?.source === 'checkout';

/** Whether the newest release is installed already, which is said, so that nothing is queued. */
async function saidInstalled(serverUrl: string, home: string, update: RunnerUpdateController, deps: RunnerUpdateCliDeps, selection: RunnerUpdateSelection, checking: string): Promise<boolean> {
  const out = deps.stdout ?? console.log;
  if (deps.sourceArtifact || leavesSource(home, deps)) return false;
  const newest = await newestInstalled(serverUrl, home, update, selection, () => out(checking));
  if (newest === null) return false;
  sayInstalled(serverUrl, home, update, selection, out, newest === 'trial' ? readRunnerUpdateState(home).transaction : undefined);
  return true;
}

/** That the newest release is installed, or on `trial` and may yet be rolled back. */
function sayInstalled(serverUrl: string, home: string, update: RunnerUpdateController, selection: RunnerUpdateSelection, out: (line: string) => void, trial?: RunnerUpdateTransaction): void {
  const { currentVersion } = update.statusPayload();
  updateSummary(home, update, selection, out)(trial ? 'installed; still being checked' : 'already current', undefined, currentVersion);
  if (trial) out(`Myco ${currentVersion} is installed and still being checked. If the check fails, this runner goes back to ${trial.fromVersion}. Nothing was queued. Next: myco runner status --server ${serverUrl}`);
}

const updateSummary = (home: string, update: RunnerUpdateController, selection: RunnerUpdateSelection, out: (line: string) => void) =>
  (suffix: string, checked?: ReturnType<RunnerUpdateController['statusPayload']>, queued?: string): void => {
    const status = checked ?? update.statusPayload();
    const transaction = readRunnerUpdateState(home).transaction;
    const target = queued ?? (checked ? checked.latestVersion ?? checked.currentVersion
      : transaction?.toVersion ?? status.lastResult?.toVersion ?? status.currentVersion);
    const channel = checked?.channel ?? selection.channel ?? transaction?.installMarker?.channel ?? status.channel ?? 'unavailable';
    out(`Myco: from ${status.currentVersion} to ${target} on channel ${channel} (${suffix}).`);
  };

/** `immediate` is set once the service has been stopped for the update. */
async function updateRunnerIdle(serverUrl: string, checkOnly: boolean, deps: RunnerUpdateCliDeps, selection: RunnerUpdateSelection, immediate?: StoppedRunner): Promise<boolean> {
  const out = deps.stdout ?? console.log;
  const home = deps.mycoHome ?? resolveMycoHome();
  const record = readRunnerRecord(serverUrl, home);
  if (!isLiveRunner(record)) throw new Error(`this machine is not registered with ${serverUrl}; run \`myco runner register ${serverUrl}\` first`);
  let update = runnerUpdater(serverUrl, deps, out);
  const leavingSource = leavesSource(home, deps);
  let summary = updateSummary(home, update, selection, out);
  if (checkOnly) {
    const status = await update.check(selection);
    const recordedChannel = update.statusPayload().channel;
    if (recordedChannel !== null && selection.targetVersion === undefined && !selection.aheadOfServer
      && (selection.channel === undefined || selection.channel === recordedChannel)) {
      recordUpdateCheck(home, recordedChannel, status.currentVersion, status.latestVersion);
    }
    const held = deps.sourceArtifact ? undefined : status.held;
    if (held === undefined) out(`${status.currentVersion} (${status.channel ?? 'channel unavailable'}): ${status.latestVersion === null || status.latestVersion === status.currentVersion ? 'no newer release' : `update available: ${status.latestVersion}`}`);
    summary('check only', status);
    if (held !== undefined) out(held);
    return status.channel !== null;
  }
  const lockDir = deps.lockDir ?? workerLockDir(deps.home);
  const aliases = await executionDeploymentUrls(serverUrl, deps);
  let instance = holdWorkerInstance(lockDir, aliases, record.deploymentId);
  const deadline = performance.now() + RUNNER_REQUEST_TIMEOUT_MS;
  while (immediate && !instance.held && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, LOCK_POLL_MS));
    instance = holdWorkerInstance(lockDir, aliases, record.deploymentId);
  }
  if (immediate && !instance.held) throw new Error('runner did not release its instance lock; no update applied');
  const queue = (): string => deps.sourceArtifact ? update.queueLocal(deps.sourceArtifact, selection.aheadOfServer) : update.queueManual(selection);
  if (!instance.held) {
    if (deps.sourceArtifact) {
      if (!activeRunnerSupports(home, serverUrl, lockDir, instance.holder?.pid, 'localArtifacts')) {
        out('Source adoption was not queued because the active runner has not confirmed support. Wait for it to become idle, or stop it through its normal controls, then retry this source install.');
        return false;
      }
    }
    const until = performance.now() + (deps.ownUpdateWaitMs ?? OWN_UPDATE_WAIT_MS), settle = deps.settle === true && !holdsProgram(deps);
    if (settle && update.underWay() !== undefined) {
      const ended = await followOwnUpdate(serverUrl, home, update, deps, until);
      if (ended === 'late' || ended === 'failed') return false;
      if (ended === 'trial') return answers(home, selection, installedVersion(serverUrl, deps));
      update = runnerUpdater(serverUrl, deps, out);
      summary = updateSummary(home, update, selection, out);
      if (ended === 'updated' && await newestInstalled(serverUrl, home, update, selection, () => {}) !== null) return true;
    }
    if (await saidDeclined(update, deps, selection)) return false;
    if (await saidInstalled(serverUrl, home, update, deps, selection, 'Checking whether a newer release exists.')) return true;
    const queued = queue();
    if (leavingSource) out('Source build replacement with the selected channel release is queued; the binary stays unchanged until the runner is idle.');
    // Nothing has checked for a release yet, so only a version the request itself names is known.
    const request = readRunnerUpdateState(home).requests?.[serverUrl];
    const job = instance.holder === null ? undefined : runningJob(runnerRunRoot(serverUrl, home), instance.holder.pid);
    if (settle && job === undefined) {
      out('The runner on this machine takes the new release now.');
      const ended = await followOwnUpdate(serverUrl, home, update, deps, until, queued);
      if (ended !== 'over') return ended === 'updated' || ended === 'trial';
      const now = installedVersion(serverUrl, deps);
      if (selection.targetVersion !== undefined && selection.targetVersion !== now) {
        out(`Myco ${selection.targetVersion} was not installed. This machine runs Myco ${now}. Next: myco runner status --server ${serverUrl}`);
        return false;
      }
      sayInstalled(serverUrl, home, runnerUpdater(serverUrl, deps, out), selection, out);
      return true;
    }
    summary('queued; binary unchanged until the runner is idle', undefined, request?.localCandidate?.version ?? request?.targetVersion ?? 'the newest release');
    if (job !== undefined) out(`The runner updates when its running job has finished: ${jobWords(job, (deps.now ?? Date.now)())}. To stop that job and update at once, run ${deps.nowCommand ?? `myco runner update --now --server ${serverUrl}`}. The job then starts again by itself.`);
    out(`${job === undefined ? 'Update queued. The runner checks between jobs. ' : ''}Next: myco runner status --server ${serverUrl}`);
    return true;
  }
  let result: Awaited<ReturnType<RunnerUpdateController['idle']>>, request: string;
  try {
    if (immediate) {
      const left = await endLeftAgents(runnerRunRoot(serverUrl, home), immediate.runner);
      if (left.length > 0) throw new Error(`what the stopped job started is still running (${(deps.platform ?? process.platform) === 'win32' ? 'process' : 'process group'} ${left.join(', ')}); end it and try again; no update applied`);
      if (immediate.job !== undefined) await handBack(serverUrl, home, deps, immediate.job.attemptId);
      if (immediate.replaced !== undefined) {
        const { currentVersion, channel } = update.statusPayload();
        out(`Myco: from ${immediate.replaced} to ${currentVersion} on channel ${selection.channel ?? channel} (installed already; this runner starts again on it).`);
        return true;
      }
    }
    // Windows requires the process holding the executable to exit before its replacement.
    const applyHere = immediate !== undefined && (deps.platform ?? process.platform) !== 'win32';
    request = queue();
    result = await update.idle(applyHere ? 'caller' : undefined);
    if (applyHere && result === 'restart') {
      const target = installedRunnerTarget(executorServiceTarget(serverUrl, deps, 'runner'));
      const options = { platform: target.platform, runner: deps.runner };
      await runRunnerUpdateHelper(runnerUpdateStatePath(home), {
        runner: deps.runner,
        ...deps.updateHelper,
        now: deps.updateHelper?.now ?? deps.now,
        // This command owns the handoff it applies, so its own id is never waited for; `cannot_tell` of any other passes to the helper as it is.
        presence: pid => pid === process.pid ? 'absent' : (deps.updateHelper?.presence ?? presenceOf)(pid),
        stop: spec => { immediate.serving = false; stopService(spec, options); },
        start: spec => {
          instance.release();
          out('Starting runner service with the updated program.');
          const started = deps.updateHelper?.start?.(spec, target.platform ?? process.platform) ?? startService(spec, options);
          // A start the platform took counts, also where it then said nothing about it: a second one would restart the runner.
          immediate.serving = started.running || started.unread === true;
          return started;
        },
      });
      result = 'continue';
    }
  } finally { instance.release(); }
  if (result === 'restart') {
    if (leavingSource) out('Source build replacement with the selected channel release is staged; the runner handoff is pending.');
    summary('verified and staged; awaiting idle service handoff');
    out('Verified update staged; the service restarts after this command exits.');
    return true;
  }
  if (result === 'hold') { summary('awaiting restart or health verification'); out('A runner update is already awaiting restart or health verification.'); return true; }
  const status = update.statusPayload();
  // An earlier update's result says nothing of this one.
  const receipt = status.lastResult?.requestId === request ? status.lastResult : undefined;
  summary('runner update result', undefined, receipt?.result === 'updated' ? undefined : status.currentVersion);
  out(receipt === undefined ? 'Not updated yet: Myco is still busy with this installation. Run the same command again in a minute.' : `${receipt.result}: ${receipt.fromVersion} → ${receipt.toVersion}${receipt.reason === undefined ? '' : ` (${receipt.reason})`}`);
  return receipt?.result === 'no_update' || receipt?.result === 'updated';
}
