import { runnerRequest, runnerRequestSignal, RUNNER_REQUEST_TIMEOUT_MS } from './request.js';
import { isReportOrder } from '@goondocks/myco-shared/report-order';
import { deploymentKeyFor } from '@myco/member/registry.js';
import { issueReportOrder } from '@myco/utils/order-stamp.js';
/** Runner-owned release checks and an idle-only, durable binary handoff. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sleep } from '@myco/utils/sleep.js';
import { spawnSync } from '@goondocks/myco-shared/child-process';
import semver from 'semver';
import { compareReleaseVersions, isDevelopmentVersion, releaseKey } from '../../scripts/release-policy.mjs';
import { RELEASE_CHANNELS, type ReleaseChannel } from '../constants/update.js';
import { readInstallMarker, versionBinaryPath, versionsDir, type InstallMarker } from '../install/managed-binary.js';
import { acquireInstallationLease, installationWork, recoverInterruptedBinaryPublication, assertSourceAdoptionAllowed, validateSourceIntent } from '../install/adoption.js';
import { validInstallMarker } from '../install/marker-reader.js';
import { placeExecutable, readyExecutable, type ProgramProbe } from '../install/place-binary.js';
import { stageBinary, pruneVersions, createBinaryUpdateDeps, type StageBinaryDeps } from '../upgrade/apply-binary.js';
import { MAX_RELEASE_PAGES } from '../upgrade/release-resolver.js';
import { githubHeaders, mycoReleasesApiUrl, resolveAssetRefs, resolveTargetTriple, type AssetRefs, type GitHubRelease } from '../upgrade/release-assets.js';
import { installService, legacyRunnerTask, type ServiceRunner, servicePathEnv, servicePaths, uninstallService, type ServiceOutcome, type ServiceSpec, type WindowsTaskBackup } from '../server/service.js';
import { chooseRelease, type HeldRelease, type ReleaseRefs } from '../upgrade/release-choice.js';
import { heldReleaseWords, servedBounds, servedRelease, tooNewFor, type ServedBound, type ServedReleases } from './served-release.js';
import { runnerAheadWords } from '@goondocks/myco-shared/server-update';
import { LifecycleLock } from '../utils/lifecycle-lock.js';
import { bootMoment, type BootMoment } from '../utils/process-birth.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { presenceOf } from '../utils/process-presence.js';
import type { ProcessPresence } from '@goondocks/myco-shared/vocabulary';
import { effectiveUpdateChannel, recordUpdateCheck } from '../upgrade/check-cache.js';
import { dateTimeWords } from '@goondocks/myco-shared/time-words';
import { RUNNER_UPDATE_RESULTS, sanitizeRunnerUpdateReason, type RunnerUpdateResult as UpdateReceipt, type RunnerUpdateReport } from '@goondocks/myco-shared/runner-update';

import { updateJournal as statePath, guardianId, guardianLog } from '../runtime/service-arguments.js';
const UPDATE_LOCK = '.update.lock';
const UPDATE_OPERATION_LOCK = '.update-operation.lock';
const UPDATE_CLEANUP_LOCK = '.update-cleanup.lock';
export const UPDATE_HELPER_LOCK = '.update-helper.lock';
const CHECK_MIN_MS = 60 * 60 * 1000;
const CHECK_JITTER_MS = 30 * 60 * 1000;
/** How long a job goes on before an update asked for meanwhile is looked for again, where the releases could not be read. */
const ASKED_RETRY_MS = 5 * 60 * 1000;
const FAILURE_BACKOFF_MS = 60 * 60 * 1000;
/** After a new release was installed and put back for a reason that may pass. Each such try stops the runner and downloads the program. */
const FAILED_TRIAL_RETRY_MS = 6 * 60 * 60 * 1000;
const MAX_FAILURE_BACKOFF_MS = 24 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 30_000;
const TX_DEADLINE_MS = 3 * 60 * 1000;
const GUARDIAN_RECOVERY_MS = 30_000;
const MAX_GUARDIAN_RECOVERIES = 2;
export const RUNNER_UPDATE_PROBATION_MS = 5 * 60_000;
/** How long a server update waits for an update of this machine's runner. */
export const RUNNER_UPDATE_WAIT_MS = 2 * RUNNER_UPDATE_PROBATION_MS;
const BLOCK_EXPIRY_MS = 24 * 60 * 60 * 1000;
const MAX_VERSION_ATTEMPTS = 20;
/** 82 MB at roughly 0.37 Mbit/s, including checksum retrieval and verification. */
export const RUNNER_DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const SOURCE_INSTALLED = 'This build is already installed. Build Myco again before installing another source build.';
const CANDIDATE_SLOT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type RunnerUpdateResult = UpdateReceipt['result'];
export type RunnerUpdateReceipt = UpdateReceipt;
export type RunnerUpdateContact = RunnerUpdateReport;
export interface RunnerUpdateSelection {
  channel?: ReleaseChannel;
  targetVersion?: string;
  /** The person chose to update beyond the server release. */
  aheadOfServer?: true;
}
export interface RunnerLocalArtifactInput { binaryPath: string; version: string; checkout: string; commit: string }
export interface RunnerLocalCandidate extends RunnerLocalArtifactInput { kind: 'local'; sha256: string; slot: string; platform: NodeJS.Platform }
export interface RunnerUpdateRequest extends RunnerUpdateSelection { id: string; requestedAt: number; clearBlock?: boolean }
type QueuedRunnerUpdate = RunnerUpdateRequest & { manual?: true; localCandidate?: RunnerLocalCandidate };
type RunnerUpdateTransaction = ({ taskOnly: true; installMarker?: never } | { taskOnly?: never; installMarker: InstallMarker }) & {
  id: string;
  serverUrl: string;
  fromVersion: string;
  toVersion: string;
  binaryPath: string;
  home: string;
  platform: NodeJS.Platform;
  localAppData?: string;
  serviceSpec: ServiceSpec;
  previousTask?: WindowsTaskBackup;
  localCandidate?: RunnerLocalCandidate;
  ownerPid: number;
  startedAt: number;
  deadlineAt?: number;
  recoveryAt?: number;
  recoveryAttempts?: number;
  requestId?: string;
  attemptId?: string;
  startedPid?: number;
  contactAt?: number;
  firstClaimAt?: number;
  completedClaimAt?: number;
  startAttempts?: number;
  /** When, and in which boot of the computer, the release was last started. */
  startedBoot?: StartMoment;
  healthRefusal?: string;
  aheadOfServer?: true;
  /** Why the server's answer leaves this release without work, and since when. */
  withoutWork?: { since: number; reason: string };
  phase: 'waiting' | 'placing' | 'adopted' | 'healthy' | 'probation' | 'rollback';
  failureReason?: string;
  rollbackResult?: 'rolled_back' | 'failed';
}
interface RunnerUpdateState {
  download?: { id: string; pid: number; since: number; release?: string };
  reports?: Record<string, RunnerUpdateContact>;
  reportFloors?: Record<string, number>;
  /** A newer release may write a higher one: a record is judged by what it holds. */
  version: number;
  /** Machine-wide automatic checks only. Each runner takes its own request at the next idle point. */
  nextCheckAt: number;
  lastProtocolAttemptAt?: number;
  lastCheckAt: number | null;
  latestVersion: string | null;
  etag?: string;
  releaseChannel?: ReleaseChannel;
  /** The bounds the cached release was chosen under. */
  releaseBounds?: string;
  servers?: ServedReleases;
  retiredCandidates?: RunnerLocalCandidate[];
  runtimeCapabilities?: Record<string, { pid: number; lockStartedAt: number; localArtifacts: true; taskRefresh?: true }>;
  failures: number;
  failedVersions?: string[];
  blockedVersions?: Record<string, { until: number; reason: string }>;
  attempts?: Record<string, { id: string; failures: number; nextRetryAt: number }>;
  candidate?: { channel: ReleaseChannel; refs: AssetRefs };
  /** Why the record before this one was set aside, until it has been said. `lost` when that record named no update under way that could still be read. */
  metadataFailure?: { at: number; reason: string; lost?: true };
  cleanupFailures?: number;
  nextCleanupAt?: number;
  cleanupReason?: string;
  taskRefresh?: string[];
  requests?: Record<string, QueuedRunnerUpdate>;
  lastResults?: Record<string, RunnerUpdateReceipt>;
  transaction?: RunnerUpdateTransaction;
  guardian?: ServiceSpec;
  cleanup?: { taskOnly?: true; failedVersion?: string; currentVersion: string; previousVersion?: string; platform: NodeJS.Platform; localAppData?: string;
    serverUrl?: string; fromVersion?: string; toVersion?: string; attemptId?: string; localCandidate?: RunnerLocalCandidate };
}

interface StartMoment extends BootMoment { when: number }
export const startMoment = (): StartMoment => ({ ...bootMoment(), when: Date.now() });
/**
 * Whether the computer has restarted since the release was last started: that start, and what it showed, say nothing of it
 * now. Where a boot has no name, on Windows, a start longer ago than the computer has been up was in an earlier one.
 */
export function startedBeforeThisBoot({ startedBoot: start }: Pick<RunnerUpdateTransaction, 'startedBoot'>, here = startMoment()): boolean {
  return start !== undefined && (start.boot !== here.boot || (here.boot === '' && (start.at > here.at || here.when - start.when > here.at * 1_000)));
}
function hasAuthenticatedContact(tx: RunnerUpdateTransaction): boolean {
  return finite(tx.contactAt ?? tx.withoutWork?.since) && finite(tx.startedPid) && Number.isSafeInteger(tx.startedPid) && tx.startedPid > 0;
}
/** A runner whose server gives it no work has contact but is not healthy, unless a person chose to run ahead of it. */
export function runnerUpdateHealthReady(tx: RunnerUpdateTransaction, at: number): boolean {
  return tx.healthRefusal === undefined && (tx.phase === 'healthy' || (tx.phase === 'probation' && finite(tx.contactAt)
    && (finite(tx.completedClaimAt)
      || (tx.firstClaimAt === undefined && at - tx.contactAt >= RUNNER_UPDATE_PROBATION_MS))));
}
function finishTaskRefresh(state: RunnerUpdateState, tx: RunnerUpdateTransaction): void {
  state.cleanup = { taskOnly: true, platform: tx.platform, currentVersion: tx.fromVersion };
  delete state.transaction;
}

export function finishRunnerUpdate(tx: RunnerUpdateTransaction, result: RunnerUpdateReceipt['result'], reason: string | undefined, at: number): boolean {
  return withState(tx.home, state => {
    if (state.transaction?.id !== tx.id) return false;
    reason ??= state.transaction.withoutWork?.reason;
    // A job that began, or an answer that came, since the caller looked: the trial goes on.
    if (result === 'updated' && !tx.taskOnly && !runnerUpdateHealthReady(state.transaction, at)) return false;
    if (!tx.taskOnly || result !== 'updated') (state.lastResults ??= {})[tx.serverUrl] = {
      ...(tx.requestId ? { requestId: tx.requestId } : {}), ...(tx.attemptId ? { attemptId: tx.attemptId } : {}),
      fromVersion: tx.fromVersion, toVersion: tx.toVersion, result, ...(reason ? { reason } : {}), at,
    };
    if (tx.taskOnly) {
      finishTaskRefresh(state, tx);
      return true;
    }
    if (result === 'rolled_back' && state.transaction.withoutWork === undefined) blockRunnerUpdateVersion(state, tx.toVersion, reason ?? 'updated runner failed health', at);
    if (result === 'failed') state.nextCheckAt = Math.max(state.nextCheckAt, at + FAILED_TRIAL_RETRY_MS);
    state.cleanup = {
      currentVersion: result === 'updated' ? tx.toVersion : tx.fromVersion,
      ...(result === 'updated' ? { previousVersion: tx.fromVersion } : { failedVersion: tx.toVersion }),
      ...(tx.localCandidate ? { localCandidate: tx.localCandidate } : {}),
      platform: tx.platform, serverUrl: tx.serverUrl, fromVersion: tx.fromVersion, toVersion: tx.toVersion,
      ...(tx.attemptId ? { attemptId: tx.attemptId } : {}),
      ...(tx.localAppData ? { localAppData: tx.localAppData } : {}),
    };
    delete state.transaction;
    return true;
  });
}

export interface RunnerUpdateOptions {
  home: string;
  serverUrl: string;
  binaryPath: string;
  currentVersion: string;
  serviceSpec: ServiceSpec;
  runningService?: boolean;
  taskRunner?: ServiceRunner;
  platform?: NodeJS.Platform;
  localAppData?: string;
  log: (line: string) => void;
  deps?: RunnerUpdateDeps;
}
export interface RunnerUpdateDeps {
  now?: () => number;
  presence?: (pid: number) => ProcessPresence;
  random?: () => number;
  fetch?: typeof fetch;
  stage?: typeof stageBinary;
  stageDeps?: StageBinaryDeps;
  probe?: (file: string, version: string, platform: NodeJS.Platform) => ProgramProbe;
  installGuardian?: (spec: ServiceSpec, platform: NodeJS.Platform) => ServiceOutcome;
  removeGuardian?: (spec: ServiceSpec, platform: NodeJS.Platform) => void;
  /** Transport for a guardian service stub that does not launch its command. */
  spawnHelper?: (binary: string, statePath: string) => Promise<void>;
  targetTriple?: typeof resolveTargetTriple;
  serviceInstalled?: (spec: ServiceSpec, platform: NodeJS.Platform) => boolean;
  prune?: typeof pruneVersions;
  statePublisher?: typeof atomicWriteFileSync;
}

function freshState(): RunnerUpdateState {
  return { version: 1, nextCheckAt: 0, lastCheckAt: null, latestVersion: null, failures: 0 };
}
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const entriesMatch = (value: unknown, valid: (entry: Record<string, unknown>) => boolean): boolean =>
  record(value) && Object.values(value).every(entry => record(entry) && valid(entry));
function localCandidatePath(home: string, candidate: RunnerLocalCandidate, platform: NodeJS.Platform): string {
  return path.join(home, 'runner', 'candidates', candidate.slot, platform === 'win32' ? 'myco.exe' : 'myco');
}
function validLocalCandidate(value: unknown, home: string, platform: NodeJS.Platform): value is RunnerLocalCandidate {
  if (!record(value) || value.kind !== 'local' || !['darwin', 'linux', 'win32'].includes(platform) || value.platform !== platform || typeof value.version !== 'string' || !semver.valid(value.version)
    || typeof value.checkout !== 'string' || typeof value.commit !== 'string'
    || typeof value.sha256 !== 'string' || value.sha256.length !== 64 || !/^[a-f0-9]{64}$/.test(value.sha256)
    || typeof value.slot !== 'string' || CANDIDATE_SLOT.exec(value.slot)?.[0] !== value.slot) return false;
  try { validateSourceIntent(value.checkout, value.commit, value.version); } catch { return false; }
  return value.binaryPath === localCandidatePath(home, value as unknown as RunnerLocalCandidate, platform);
}
function retireCandidate(state: RunnerUpdateState, candidate: RunnerLocalCandidate): void {
  if (!state.retiredCandidates?.some(retired => retired.slot === candidate.slot)) (state.retiredCandidates ??= []).push(candidate);
}
function endRequest(state: RunnerUpdateState, url: string, id?: string): void {
  const request = state.requests?.[url];
  if (request === undefined || (id !== undefined && request.id !== id)) return;
  if (request.localCandidate) retireCandidate(state, request.localCandidate);
  delete state.requests![url];
}
function removeLocalCandidate(home: string, state: RunnerUpdateState, candidate: RunnerLocalCandidate, owner: 'retired' | 'cleanup'): void {
  if (!validLocalCandidate(candidate, home, candidate.platform)) throw new Error('invalid runner local candidate path');
  if (state.transaction?.localCandidate?.slot === candidate.slot
    || Object.values(state.requests ?? {}).some(request => request.localCandidate?.slot === candidate.slot)
    || (owner !== 'cleanup' && state.cleanup?.localCandidate?.slot === candidate.slot)) {
    throw new Error('retired runner candidate is still in use');
  }
  fs.rmSync(path.dirname(localCandidatePath(home, candidate, candidate.platform)), { recursive: true, force: true });
}
function sweepLocalCandidates(home: string): void {
  const held = LifecycleLock.acquire(path.join(home, 'runner', UPDATE_OPERATION_LOCK), { command: 'myco runner candidate cleanup' });
  if (!held.acquired) return;
  try {
    const state = readState(home);
    const referenced = new Set([
      ...Object.values(state.requests ?? {}).flatMap(request => request.localCandidate ? [request.localCandidate.slot] : []),
      ...(state.transaction?.localCandidate ? [state.transaction.localCandidate.slot] : []),
      ...(state.cleanup?.localCandidate ? [state.cleanup.localCandidate.slot] : []),
      ...(state.retiredCandidates ?? []).map(candidate => candidate.slot),
    ]);
    const root = path.join(home, 'runner', 'candidates');
    if (!fs.existsSync(root)) return;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || CANDIDATE_SLOT.exec(entry.name)?.[0] !== entry.name || referenced.has(entry.name)) continue;
      fs.rmSync(path.join(root, entry.name), { recursive: true, force: true });
    }
  } finally { held.lock.release(); }
}
export function probeRunnerLocalCandidate(candidate: RunnerLocalCandidate, file: string, probe: () => ProgramProbe): ProgramProbe {
  assertRunnerLocalCandidate(candidate, file);
  const ready = probe();
  if (ready.runs) assertRunnerLocalCandidate(candidate, file);
  return ready;
}
export function assertRunnerLocalCandidate(candidate: RunnerLocalCandidate, file = candidate.binaryPath): void {
  if (crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== candidate.sha256) {
    throw new Error('queued local runner candidate digest changed');
  }
}
/** Clock and wait of a server action behind the runner's update, and where it says that it waits. */
export interface RunnerWait { now?: () => number; sleep?: (ms: number) => Promise<unknown>; say?: (line: string) => void; platform?: NodeJS.Platform }

/** Runs `begin` until it answers, with a pause after each time something else kept it from beginning, up to `RUNNER_UPDATE_WAIT_MS`.
 * Windows cannot replace a program that runs, and a waiting command runs the one the helper may have to put back: there it
 * is refused at once behind the runner's update, and what started by itself is tried again. */
async function behindRunnerUpdate<T>(home: string, begin: () => Promise<{ value: T } | null>,
  { now = () => performance.now(), sleep: pause = sleep, say = console.log, platform = process.platform }: RunnerWait = {}): Promise<T> {
  const until = now() + RUNNER_UPDATE_WAIT_MS;
  for (let said = false; ; said = true) {
    const began = await begin();
    if (began !== null) return began.value;
    // Waiting holds no lock: the runner's update needs it to finish.
    const updating = runnerUpdating(home);
    if (now() >= until || (platform === 'win32' && updating)) {
      throw new Error(updating ? 'This machine’s runner is still finishing its own update, so the server was not changed. It takes about five minutes; myco runner status shows it. Then try again.'
        : 'Another Myco command on this machine is still at work on a server or a runner, so the server was not changed. Try again when it has ended.');
    }
    if (!said) say(updating ? 'This machine’s runner is finishing its own update. The server goes on after it, within about five minutes.'
      : 'Another Myco command on this machine is at work on a server or a runner. This goes on when that ends.');
    await pause(1000);
  }
}

/** A damaged record is set aside here as anywhere, and holds the server only for an update under way that it still names. */
function runnerUpdating(home: string): boolean {
  const state = readState(home);
  return state.transaction !== undefined || runnerHandoffUnread(home, state);
}

/** The operation lock excludes binary recovery and handoff until the server finishes.
 * A runner transaction extends that exclusion through the detached helper, and the server waits for it. */
export function outsideRunnerUpdate<T>(home: string, operation: () => Promise<T>, wait?: RunnerWait): Promise<T> {
  const directory = path.join(home, 'runner');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  return behindRunnerUpdate(home, async () => {
    const held = LifecycleLock.acquire(path.join(directory, UPDATE_OPERATION_LOCK), { command: 'myco server update' });
    if (!held.acquired) return null;
    try { return runnerUpdating(home) ? null : { value: await operation() }; }
    finally { held.lock.release(); }
  }, wait);
}

/** Waits for the runner's own update before an action takes the server's lock, so that other commands on the server go on
 * meanwhile. It looks at the update alone: another server action holds the lock above, and has its own turn to wait for. */
export const afterRunnerUpdate = (home: string, wait?: RunnerWait): Promise<void> =>
  behindRunnerUpdate(home, async () => runnerUpdating(home) ? null : { value: undefined }, wait);

const text = (value: unknown): value is string => typeof value === 'string';
/**
 * The parts of a record that name an update under way, each judged by itself so that damage elsewhere loses none of
 * them. A phase, channel or result this build does not know is a newer release's word and stands.
 */
function validTransaction(value: unknown, home: string): value is RunnerUpdateTransaction {
  if (!record(value)) return false;
  const tx = value as unknown as RunnerUpdateTransaction;
  return text(tx.id) && text(tx.serverUrl) && text(tx.fromVersion) && text(tx.toVersion)
    && text(tx.binaryPath) && path.isAbsolute(tx.binaryPath) && text(tx.home) && path.resolve(tx.home) === path.resolve(home)
    && text(tx.phase) && Number.isSafeInteger(tx.ownerPid) && tx.ownerPid > 0 && finite(tx.startedAt) && tx.serviceSpec?.binaryPath === tx.binaryPath
    && optional(tx.startedBoot, boot => record(boot) && typeof boot.boot === 'string' && finite(boot.at) && finite(boot.when))
    && (tx.previousTask === undefined || (text(tx.previousTask?.xml) && (tx.previousTask.fileBase64 === undefined || text(tx.previousTask.fileBase64))))
    && (tx.taskOnly === undefined ? validInstallMarker(tx.installMarker)
      : tx.taskOnly === true && tx.platform === 'win32' && tx.fromVersion === tx.toVersion && tx.phase === 'waiting' && tx.localCandidate === undefined)
    && (tx.localCandidate === undefined || (validLocalCandidate(tx.localCandidate, home, tx.platform) && tx.localCandidate.version === tx.toVersion));
}
function validCleanup(value: unknown, home: string): value is NonNullable<RunnerUpdateState['cleanup']> {
  if (!record(value)) return false;
  const cleanup = value as unknown as NonNullable<RunnerUpdateState['cleanup']>;
  return (cleanup.taskOnly === undefined || (cleanup.taskOnly === true && cleanup.platform === 'win32' && !cleanup.failedVersion && !cleanup.localCandidate))
    && (cleanup.failedVersion === undefined || semver.valid(cleanup.failedVersion) !== null) && semver.valid(cleanup.currentVersion) !== null
    && cleanup.failedVersion !== cleanup.currentVersion && text(cleanup.platform)
    && (cleanup.localAppData === undefined || text(cleanup.localAppData))
    && (cleanup.previousVersion === undefined || semver.valid(cleanup.previousVersion) !== null)
    && (cleanup.localCandidate === undefined || validLocalCandidate(cleanup.localCandidate, home, cleanup.platform));
}
function validGuardian(value: unknown, home: string, platform: NodeJS.Platform): value is ServiceSpec {
  if (!record(value)) return false;
  const guardian = value as unknown as ServiceSpec;
  const label = runnerUpdateGuardianLabel(home);
  const args = guardian.unit?.args;
  return guardian.unit?.label === label && guardian.unit.unitName === `myco-runner-update-${label.slice(-16)}`
    && args?.length === 3 && args[0] === 'runner' && args[1] === '__apply-update' && args[2] === statePath(home)
    && guardian.binaryPath === runnerUpdateGuardianBinary(home, platform);
}
const guardianPlatform = (state: Partial<RunnerUpdateState>): NodeJS.Platform => state.transaction?.platform ?? state.cleanup?.platform ?? process.platform;
const optional = (value: unknown, valid: (value: unknown) => boolean): boolean => value === undefined || valid(value);

function validState(value: unknown, home: string): value is RunnerUpdateState {
  if (!record(value)) return false;
  const state = value as unknown as RunnerUpdateState;
  return Number.isSafeInteger(state.version) && state.version >= 1 && finite(state.nextCheckAt) && finite(state.failures)
    && optional(state.lastProtocolAttemptAt, finite)
    && (state.lastCheckAt === null || finite(state.lastCheckAt))
    && (state.latestVersion === null || text(state.latestVersion))
    && optional(state.download, download => record(download) && text(download.id) && Number.isSafeInteger(download.pid) && (download.pid as number) > 0 && finite(download.since) && optional(download.release, text))
    && optional(state.reports, reports => entriesMatch(reports, entry => isReportOrder(entry.observedOrder)))
    && optional(state.reportFloors, floors => record(floors) && Object.values(floors).every(isReportOrder))
    && optional(state.releaseBounds, text)
    && optional(state.servers, servers => entriesMatch(servers, entry => (entry.release === null || text(entry.release)) && (entry.schema === null || finite(entry.schema))
      && optional(entry.target, text) && optional(entry.tooNew, text)))
    && optional(state.etag, text) && optional(state.releaseChannel, text)
    && optional(state.retiredCandidates, retired => Array.isArray(retired) && retired.every(candidate => validLocalCandidate(candidate, home, candidate?.platform)))
    && optional(state.taskRefresh, urls => Array.isArray(urls) && urls.every(text))
    && optional(state.runtimeCapabilities, capabilities => entriesMatch(capabilities, entry =>
      Number.isSafeInteger(entry.pid) && (entry.pid as number) > 0 && finite(entry.lockStartedAt) && entry.lockStartedAt > 0
      && entry.localArtifacts === true && (entry.taskRefresh === undefined || entry.taskRefresh === true)))
    && optional(state.attempts, attempts => entriesMatch(attempts, entry => text(entry.id) && finite(entry.failures) && finite(entry.nextRetryAt)))
    && optional(state.blockedVersions, blocked => entriesMatch(blocked, entry => finite(entry.until) && text(entry.reason)))
    && optional(state.cleanupFailures, finite) && optional(state.nextCleanupAt, finite) && optional(state.cleanupReason, text)
    && optional(state.metadataFailure, failure => record(failure) && finite(failure.at) && text(failure.reason))
    && optional(state.candidate, candidate => record(candidate) && text(candidate.channel) && record(candidate.refs) && text(candidate.refs.targetVersion)
      && text(candidate.refs.assetUrl) && text(candidate.refs.sha256sumsUrl) && text(candidate.refs.assetName))
    && optional(state.requests, requests => entriesMatch(requests, entry => {
      const request = entry as unknown as QueuedRunnerUpdate;
      return text(request.id) && finite(request.requestedAt) && optional(request.channel, text)
        && (request.targetVersion === undefined || semver.valid(request.targetVersion) !== null)
        && (request.localCandidate === undefined || (request.manual === true && validLocalCandidate(request.localCandidate, home, request.localCandidate.platform)));
    }))
    && optional(state.lastResults, results => entriesMatch(results, entry => text(entry.fromVersion) && text(entry.toVersion) && finite(entry.at)
      && text(entry.result) && optional(entry.reason, text)))
    && optional(state.transaction, tx => validTransaction(tx, home))
    && optional(state.cleanup, cleanup => validCleanup(cleanup, home))
    && optional(state.guardian, guardian => validGuardian(guardian, home, guardianPlatform(state)));
}

/**
 * The record as it stands, changing nothing. A damaged one answers a fresh record that keeps what it still names of an
 * update under way, and says why. A file the system will not read is not damage: that fails, and nothing is set aside.
 */
function inspectState(home: string): { state: RunnerUpdateState; damaged: boolean } {
  const file = statePath(home);
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: freshState(), damaged: false };
    throw error;
  }
  let parsed: unknown;
  let detail = `Invalid runner update record at ${file}`;
  try { parsed = JSON.parse(raw); } catch (error) { detail += `: ${String(error)}`; }
  if (validState(parsed, home)) return { state: parsed, damaged: false };
  const kept: Partial<RunnerUpdateState> = {};
  if (record(parsed)) {
    if (validTransaction(parsed.transaction, home)) kept.transaction = parsed.transaction;
    if (validCleanup(parsed.cleanup, home)) kept.cleanup = parsed.cleanup;
    if (validGuardian(parsed.guardian, home, guardianPlatform(kept))) kept.guardian = parsed.guardian;
  }
  const at = Date.now();
  const reason = sanitizeRunnerUpdateReason(`The update record was damaged, so a new one was started and the old one kept beside it.${
    kept.transaction ? ' The update under way goes on.' : ''} ${detail}`);
  return { damaged: true, state: { ...freshState(), nextCheckAt: at + FAILURE_BACKOFF_MS, ...kept,
    metadataFailure: { at, reason, ...(kept.transaction ? {} : { lost: true }) } } };
}
/** The record, with a damaged one set aside and its replacement written first. */
function readState(home: string): RunnerUpdateState {
  const { state, damaged } = inspectState(home);
  return damaged ? withState(home, recovered => recovered) : state;
}
/** The damaged record is copied, never moved: until the new one replaces it in one step, a reader finds one of the two. */
function setAside(home: string): void {
  const file = statePath(home);
  try { fs.copyFileSync(file, `${file}.quarantine-${Date.now()}-${crypto.randomUUID()}`); }
  catch (error) { console.warn(`The damaged runner update record could not be kept: ${sanitizeRunnerUpdateReason(String(error))}`); }
}
/** Whether a guardian is at work on an update the damaged record could not name: it puts that update back itself. */
export function runnerHandoffUnread(home: string, state: RunnerUpdateState): boolean {
  if (state.metadataFailure?.lost !== true) return false;
  const observed = LifecycleLock.acquire(path.join(home, 'runner', UPDATE_HELPER_LOCK), { mode: 'shared' });
  if (observed.acquired) observed.lock.release();
  return !observed.acquired;
}
/** Take the reason a damaged record was set aside, to say it once. */
export function takeRunnerRecordDamage(home: string): string | undefined {
  if (readState(home).metadataFailure === undefined) return undefined;
  return withState(home, state => { const reason = state.metadataFailure?.reason; delete state.metadataFailure; return reason; });
}
function writeState(home: string, state: RunnerUpdateState, publisher = atomicWriteFileSync): void {
  const file = statePath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  for (const result of Object.values(state.lastResults ?? {})) if (result.reason !== undefined) result.reason = sanitizeRunnerUpdateReason(result.reason);
  if (state.transaction?.failureReason !== undefined) state.transaction.failureReason = sanitizeRunnerUpdateReason(state.transaction.failureReason);
  publisher(file, `${JSON.stringify(state)}\n`, { mode: 0o600, durable: true });
}
/** The release a server runs, as the machine that just updated it knows it. Its runners follow at their next idle point, as they do once the server itself tells them. With `newerOnly` an older release than the one known by then changes nothing. */
export function recordServedRelease(home: string, url: string, release: string, newerOnly = false): void {
  withState(home, state => {
    const before = state.servers?.[url], known = before?.release;
    if (known === release || (newerOnly && known != null && releaseKey(known) !== null && compareReleaseVersions(release, known) < 0)) return;
    (state.servers ??= {})[url] = servedRelease({ release, target: before?.target }, before, release, true);
    state.nextCheckAt = 0;
  });
}
export function queueRunnerTaskRefresh(home: string, serverUrl: string): void {
  withState(home, state => {
    if (!state.taskRefresh?.includes(serverUrl)) (state.taskRefresh ??= []).push(serverUrl);
  });
}

function withState<T>(home: string, change: (state: RunnerUpdateState) => T, publisher = atomicWriteFileSync): T {
  const dir = path.dirname(statePath(home));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let held = LifecycleLock.acquire(path.join(dir, UPDATE_LOCK), { command: 'myco runner update' });
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (let tries = 0; !held.acquired && tries < 20; tries++) {
    Atomics.wait(sleeper, 0, 0, 10);
    held = LifecycleLock.acquire(path.join(dir, UPDATE_LOCK), { command: 'myco runner update' });
  }
  if (!held.acquired) throw new Error('another runner update holds the machine binary');
  try {
    const { state, damaged } = inspectState(home);
    if (damaged) setAside(home);
    const before = JSON.stringify(state);
    const result = change(state);
    if (damaged || JSON.stringify(state) !== before) writeState(home, state, publisher);
    return result;
  } finally { held.lock.release(); }
}

/** Candidate admission requires a valid signature; ad hoc signatures are accepted. */
export function strictRunnerReleaseProbe(file: string, version: string, platform: NodeJS.Platform): ProgramProbe {
  if (platform === 'darwin') {
    const signed = spawnSync('codesign', ['--verify', '--strict', file], { cwd: path.dirname(file), encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
    if (signed.status !== 0) return { runs: false, detail: `macOS code signature verification failed: ${signed.error?.message ?? signed.stderr?.trim() ?? signed.status}` };
  }
  if (platform === 'win32') {
    const check = readyExecutable(file, platform);
    if (!check.runs) return check;
  }
  return runnerCurrentReleaseProbe(file, version, platform);
}

/** A trusted current executable is launch-probed without requiring a new signature. */
export function runnerCurrentReleaseProbe(file: string, version: string, _platform: NodeJS.Platform): ProgramProbe {
  const ran = spawnSync(file, ['--version'], { cwd: path.dirname(file), encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
  if (ran.status !== 0) return { runs: false, detail: `version probe failed: ${ran.error?.message ?? ran.stderr?.trim() ?? ran.status}` };
  const actual = ran.stdout.trim();
  return actual === version ? { runs: true } : { runs: false, detail: `version probe answered ${JSON.stringify(actual)}; expected ${version}` };
}

export function blockRunnerUpdateVersion(state: RunnerUpdateState, version: string, reason: string, now: number): void {
  (state.blockedVersions ??= {})[version] = { until: now + BLOCK_EXPIRY_MS, reason: sanitizeRunnerUpdateReason(reason) };
  state.blockedVersions = Object.fromEntries(Object.entries(state.blockedVersions).filter(([, value]) => value.until > now).slice(-MAX_VERSION_ATTEMPTS));
}

/** The block a runner's failed trial of `version` still holds on this machine's program, or undefined where none does. */
export function runnerVersionBlock(state: RunnerUpdateState, version: string, now: number): { until: number; reason: string } | undefined {
  const blocked = state.blockedVersions?.[version];
  return blocked !== undefined && blocked.until > now ? blocked : undefined;
}

async function releases(channel: ReleaseChannel, currentVersion: string, etag: string | undefined, deps: RunnerUpdateDeps, bounds: readonly ServedBound[], targetVersion?: string): Promise<ReleaseRefs & { etag?: string; unchanged: boolean }> {
  const fetchFn = deps.fetch ?? fetch;
  const triple = (deps.targetTriple ?? resolveTargetTriple)();
  const all: GitHubRelease[] = [];
  let firstEtag: string | undefined;
  for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
    const url = mycoReleasesApiUrl() + (page === 1 ? '' : `&page=${page}`);
    const result = await runnerRequest(async signal => {
      const response = await fetchFn(url, {
        headers: { ...githubHeaders(), ...(page === 1 && etag ? { 'If-None-Match': etag } : {}) }, signal,
      });
      if (page === 1 && response.status === 304) return { unchanged: true as const };
      if (!response.ok) throw new Error(`GitHub releases responded with ${response.status}`);
      return { unchanged: false as const, etag: response.headers.get('etag') ?? undefined, batch: await response.json() };
    });
    if (result.unchanged) return { refs: null, etag, unchanged: true };
    if (page === 1) firstEtag = result.etag;
    const batch = result.batch;
    if (!Array.isArray(batch)) throw new Error('GitHub releases response must be an array');
    all.push(...batch as GitHubRelease[]);
    const eligible = targetVersion === undefined ? all : all.filter(release => release.tag_name === `myco/v${targetVersion}`);
    const { release, ...held } = chooseRelease(eligible, { channel, currentVersion, triple, bounds });
    if (release !== null || batch.length < 100) {
      // An unchanged first page says nothing of a later one.
      return { refs: release === null ? null : resolveAssetRefs(release, triple), etag: page === 1 ? firstEtag : undefined, unchanged: false, ...held };
    }
  }
  throw new Error(`GitHub release discovery exceeded ${MAX_RELEASE_PAGES} pages`);
}

/** One per-home OS unit runs a bounded handoff from a verified executable. */
export function runnerUpdateGuardianLabel(home: string): string {
  return `co.goondocks.myco-runner-update.${guardianId(home)}`;
}
export function runnerUpdateGuardianSpec(tx: RunnerUpdateTransaction): ServiceSpec {
  const id = guardianId(tx.home);
  const binaryPath = runnerUpdateGuardianBinary(tx.home, tx.platform);
  return {
    unit: {
      label: runnerUpdateGuardianLabel(tx.home),
      unitName: `myco-runner-update-${id}`,
      description: 'Myco runner update guardian',
      args: ['runner', '__apply-update', statePath(tx.home)],
      logName: guardianLog(tx.home),
      restartDelaySeconds: 60,
      restart: 'never',
    },
    binaryPath,
    home: tx.serviceSpec.home,
    pathEnv: servicePathEnv(binaryPath, tx.serviceSpec.home, tx.platform),
    logDir: path.join(tx.home, 'logs'),
    env: { MYCO_HOME: tx.home },
  };
}

function runnerUpdateGuardianBinary(home: string, platform: NodeJS.Platform): string {
  return path.join(home, 'runner', 'guardian', platform === 'win32' ? 'myco.exe' : 'myco');
}

/** Guardian removal precedes deletion of the verified but failed release slot. */
export function cleanupRunnerUpdateGuardian(home: string, platform: NodeJS.Platform, deps: {
  removeGuardian?: (spec: ServiceSpec, platform: NodeJS.Platform) => void;
  prune?: typeof pruneVersions;
} = {}): 'complete' | 'deferred' {
  const held = LifecycleLock.acquire(path.join(home, 'runner', UPDATE_CLEANUP_LOCK), { command: 'myco runner update cleanup' });
  if (!held.acquired) return 'deferred';
  try {
  let state = readState(home);
  if (state.transaction !== undefined) return 'deferred';
  const hasGuardianWork = state.guardian !== undefined || state.cleanup !== undefined;
  if (state.guardian !== undefined) {
    if (state.guardian.unit.label !== runnerUpdateGuardianLabel(home)) throw new Error('runner update guardian belongs to another home');
    (deps.removeGuardian ?? ((spec, targetPlatform) => { uninstallService(spec, { platform: targetPlatform }); }))(state.guardian, platform);
    withState(home, next => { if (next.transaction === undefined) delete next.guardian; });
    state = readState(home);
  }
  for (const retired of state.retiredCandidates ?? []) {
    withState(home, next => {
      removeLocalCandidate(home, next, retired, 'retired');
      next.retiredCandidates = next.retiredCandidates?.filter(candidate => candidate.slot !== retired.slot);
      if (next.retiredCandidates?.length === 0) delete next.retiredCandidates;
    });
  }
  sweepLocalCandidates(home);
  if (!hasGuardianWork) return 'complete';
  const cleanup = state.cleanup;
  fs.rmSync(runnerUpdateGuardianBinary(home, platform), { force: true });
  if (cleanup === undefined) return 'complete';
  if (state.guardian !== undefined) return 'deferred';
  if (!cleanup.taskOnly) {
    const root = versionsDir(home, cleanup.platform, cleanup.localAppData);
    let failedDir: string | undefined;
    if (cleanup.failedVersion !== undefined) {
      failedDir = path.dirname(versionBinaryPath(home, cleanup.platform, cleanup.failedVersion, cleanup.localAppData));
      if (path.dirname(failedDir) !== root || path.basename(failedDir) !== cleanup.failedVersion) throw new Error('invalid runner update cleanup slot');
      fs.rmSync(failedDir, { recursive: true, force: true });
    }
    if (cleanup.localCandidate) removeLocalCandidate(home, readState(home), cleanup.localCandidate, 'cleanup');
    (deps.prune ?? pruneVersions)(home, cleanup.platform, 2, cleanup.currentVersion, cleanup.previousVersion, cleanup.localAppData);
    const retained = fs.existsSync(root) ? fs.readdirSync(root).filter(version =>
      semver.valid(version) !== null && fs.statSync(path.join(root, version)).isDirectory()) : [];
    if ((failedDir !== undefined && fs.existsSync(failedDir)) || retained.length > 2) throw new Error('runner update version cleanup is incomplete');
  }
  withState(home, next => { if (next.transaction === undefined && next.guardian === undefined) { delete next.cleanup; delete next.cleanupReason; delete next.nextCleanupAt; next.cleanupFailures = 0; } });
  return 'complete';
  } finally { held.lock.release(); }
}

/**
 * Whether there is a release this program can take now: its version, or why nothing is installed and what a person is
 * told. `current`: the newest one, or the one asked for, is installed. `none`: the version asked for is older or was not
 * found. `held`: a server can't serve it yet. `waiting`: an earlier failure is waited out. `unable`: this program can't
 * be updated as asked. `busy` and `unread` may answer otherwise soon.
 */
export type RunnerUpdateAvailability = { version: string } | { version: null; why: 'current' | 'none' | 'held' | 'waiting' | 'unable' | 'busy' | 'unread'; words: string };

/**
 * An update this machine is making by itself. `looking`: which release there is to take is being read. `installing`:
 * `release`, where the record names it, is fetched or put in place. `checking`: it is installed and may still be rolled back. `returning`: it did
 * not hold, and `release` is put back. `cleaning`: the files of the last one are being removed. `other`: another
 * update changes the program and names no release. `attempt` is the one its result will name, where the record says.
 */
export interface OwnUpdate { stage: 'looking' | 'installing' | 'checking' | 'returning' | 'cleaning' | 'other'; release?: string; attempt?: string }

type CheckedRelease = RunnerUpdateContact & { held?: string };

export interface RunnerUpdateController {
  contactPayload(): RunnerUpdateContact;
  statusPayload(): RunnerUpdateContact;
  hasLiveDownload(): boolean;
  /** `takesWork` is whether the server that sent it gives this release work. */
  onContact(body: Record<string, unknown>, takesWork?: boolean): void;
  /** What this machine's own update of Myco is at, as its record and the lease on the program say; undefined where neither says that one is at work. */
  underWay(): OwnUpdate | undefined;
  /** Decides, before a running job is stopped for an update, whether there is one to install. It queues nothing. */
  available(selection?: RunnerUpdateSelection, source?: RunnerLocalArtifactInput): Promise<RunnerUpdateAvailability>;
  /** Takes an update asked for on the machine's page while a job runs, and answers whether that job is to stop for it: once for each request, and only where one is `available`. */
  asked(request: unknown): Promise<boolean>;
  /** Called after this version starts; health is acknowledged only by authenticated contact. */
  startup(): void;
  acknowledgeHealthy(takesWork?: boolean): void;
  recordClaim(completed?: boolean): void;
  endClaim(): void;
  /** `serverBehind` is whether the server refused this release for being newer than itself. */
  recordHealthRefusal(reason: string, serverBehind?: boolean): void;
  recordRuntimeCapability(holder: { pid: number; startedAt: number }): void;
  /** Both answer the id the result of what was queued will name. */
  queueManual(selection?: RunnerUpdateSelection): string;
  queueLocal(input: RunnerLocalArtifactInput, aheadOfServer?: true): string;
  /** The newest release this runner may install, and, as `held`, what a person is told where the only newer one is a release a server of this machine's cannot serve yet. */
  check(selection?: RunnerUpdateSelection): Promise<CheckedRelease>;
  /** The same words alone; nothing is read where no server of this machine's could hold a release back. */
  declined(selection?: RunnerUpdateSelection): Promise<string | undefined>;
  /** The release this machine follows, and the server that decides it. */
  follows(): { release: string; url: string } | undefined;
  /** Called only between runs; the from-version program holds claims for its bounded handoff. */
  idle(handoff?: 'caller', signal?: AbortSignal): Promise<'continue' | 'restart' | 'hold'>;
}

export function createRunnerUpdateController(options: RunnerUpdateOptions): RunnerUpdateController {
  const { home, serverUrl, binaryPath, currentVersion, log } = options;
  if (path.resolve(binaryPath) !== path.resolve(options.serviceSpec.binaryPath)) throw new Error('runner update binary does not match service binary');
  const platform = options.platform ?? process.platform;
  const deps = options.deps ?? {};
  const changeState = <T>(change: (state: RunnerUpdateState) => T): T => withState(home, change, deps.statePublisher);
  const now = deps.now ?? Date.now;
  const jitter = (): number => CHECK_MIN_MS + Math.floor((deps.random ?? Math.random)() * CHECK_JITTER_MS);
  const backoff = (failures: number): number => Math.min(MAX_FAILURE_BACKOFF_MS, FAILURE_BACKOFF_MS * 2 ** Math.min(Math.max(failures - 1, 0), 5));
  let fault: RunnerUpdateReceipt | undefined;
  let authenticatedTransactionId: string | undefined;
  let reportedMetadataAt: number | undefined;
  /** The channel this machine follows, as every other update here does; null where the runner has no published release to follow. */
  const channel = (explicit = false): ReleaseChannel | null => {
    try {
      const marker = readInstallMarker(home, true);
      if (marker === null || !RELEASE_CHANNELS.includes(marker.channel) || !semver.valid(currentVersion)
        || (!explicit && (marker.source === 'checkout' || semver.major(currentVersion) < 2))) return null;
      return effectiveUpdateChannel(home);
    } catch (error) { log('runner update channel unavailable: ' + sanitizeRunnerUpdateReason(String(error))); return null; }
  };
  const read = (): RunnerUpdateState => {
    const state = readState(home);
    if (state.metadataFailure && reportedMetadataAt !== state.metadataFailure.at) {
      log(state.metadataFailure.reason);
      reportedMetadataAt = state.metadataFailure.at;
    }
    return state;
  };
  /** The request this controller is carrying out: one whose work throws is answered with the failure, not tried again at every turn. */
  let carrying: string | undefined;
  const fail = (error: unknown, requestId?: string): void => {
    const reason = sanitizeRunnerUpdateReason('runner update failed: ' + String(error));
    fault = { fromVersion: currentVersion, toVersion: currentVersion, result: 'failed', reason, at: now(), ...(requestId === undefined ? {} : { requestId }) };
    log(reason);
    try { changeState(state => { (state.lastResults ??= {})[serverUrl] = fault!; if (requestId !== undefined) endRequest(state, serverUrl, requestId); state.nextCheckAt = now() + FAILURE_BACKOFF_MS; }); fault = undefined; }
    catch (writeError) { log('runner update failure could not be persisted: ' + sanitizeRunnerUpdateReason(String(writeError))); }
  };
  const guard = <A extends unknown[], R>(operation: (...args: A) => R, fallback: () => R): ((...args: A) => R) =>
    (...args) => {
      try {
        const result = operation(...args);
        if (result instanceof Promise) return result.catch((error: unknown) => { fail(error); return fallback(); }) as R;
        return result;
      } catch (error) { fail(error); return fallback(); }
    };
  const report = (state: RunnerUpdateState, result: RunnerUpdateResult, toVersion: string, reason?: string, request?: RunnerUpdateRequest, attemptId?: string): void => {
    (state.lastResults ??= {})[serverUrl] = {
      fromVersion: currentVersion, toVersion, result, at: now(),
      ...(reason === undefined ? {} : { reason: sanitizeRunnerUpdateReason(reason) }),
      ...(request === undefined ? {} : { requestId: request.id }), ...(attemptId === undefined ? {} : { attemptId }),
    };
    if (request) endRequest(state, serverUrl, request.id);
  };
  const liveDownload = (state: RunnerUpdateState): RunnerUpdateState['download'] => {
    if (state.download === undefined) return undefined;
    const observed = LifecycleLock.acquire(path.join(home, 'runner', UPDATE_OPERATION_LOCK), { mode: 'shared' });
    if (observed.acquired) { observed.lock.release(); return undefined; }
    return observed.holderPid === state.download.pid ? state.download : undefined;
  };
  const payload = (state: RunnerUpdateState): RunnerUpdateContact => {
    const blocked = state.latestVersion === null ? undefined : state.blockedVersions?.[state.latestVersion];
    if (fault && (state.lastResults?.[serverUrl]?.at ?? -1) >= fault.at) fault = undefined;
    const held = state.lastResults?.[serverUrl];
    const result = fault ?? (held !== undefined && RUNNER_UPDATE_RESULTS.includes(held.result) ? held : undefined) ?? (state.metadataFailure ? {
      fromVersion: currentVersion, toVersion: currentVersion, result: 'failed' as const, reason: state.metadataFailure.reason, at: state.metadataFailure.at,
    } : undefined);
    const tx = state.transaction;
    const download = liveDownload(state);
    const updateState: RunnerUpdateContact['updateState'] = tx ? {
      phase: tx.phase === 'probation' || tx.phase === 'healthy' ? 'probation' : 'updating', since: tx.startedAt,
      ...(tx.phase === 'waiting' ? { reason: 'Waiting for the bounded service handoff' } : {}),
    } : download ? {
      phase: 'updating', since: download.since, reason: 'Downloading and verifying the release',
    } : state.cleanupReason ? { phase: 'cleanup_pending', since: result?.at ?? now(), reason: state.cleanupReason } : undefined;
    return { channel: channel(), currentVersion, latestVersion: state.latestVersion, lastCheckAt: state.lastCheckAt,
      ...(result === undefined ? {} : { lastResult: { ...result, ...(result.reason === undefined ? {} : { reason: sanitizeRunnerUpdateReason(result.reason) }) } }),
      ...(blocked && blocked.until > now() ? { blockedVersion: { version: state.latestVersion!, ...blocked } } : {}),
      ...(updateState === undefined ? {} : { updateState }),
    };
  };
  const contactPayload = (): RunnerUpdateContact => changeState(state => {
    const floor = state.reportFloors?.[serverUrl];
    const observed = payload(state);
    const previous = state.reports?.[serverUrl];
    const { observedOrder: previousOrder, ...previousBody } = previous ?? {};
    if (floor === undefined && previousOrder !== undefined && JSON.stringify(previousBody) === JSON.stringify(observed)) return previous!;
    let observedOrder: number;
    try { observedOrder = issueReportOrder(home, deploymentKeyFor(serverUrl), floor); }
    catch {
      log('report_order_unavailable: update report refused; repair the reporting counter before retrying');
      return observed;
    }
    const report = { ...payload(state), observedOrder };
    (state.reports ??= {})[serverUrl] = report;
    if (state.reportFloors) delete state.reportFloors[serverUrl];
    return report;
  });
  const cleanupGuardian = (installationHeld = false): boolean => {
    const installation = installationHeld ? null : acquireInstallationLease(home, { command: 'myco runner update cleanup' });
    if (installation?.acquired === false) return false;
    try {
    const state = read();
    const candidateRoot = path.join(home, 'runner', 'candidates');
    const hasSlots = fs.existsSync(candidateRoot) && fs.readdirSync(candidateRoot).length > 0;
    if (state.guardian === undefined && state.cleanup === undefined && !state.retiredCandidates?.length && !hasSlots) return true;
    if (state.transaction !== undefined || runnerHandoffUnread(home, state) || now() < (state.nextCleanupAt ?? 0)) return false;
    try {
      return cleanupRunnerUpdateGuardian(home, platform, { removeGuardian: deps.removeGuardian, prune: deps.prune }) === 'complete';
    } catch (error) {
      const reason = sanitizeRunnerUpdateReason('runner update cleanup failed: ' + String(error));
      log(reason);
      changeState(next => {
        next.cleanupFailures = (next.cleanupFailures ?? 0) + 1;
        next.nextCleanupAt = now() + backoff(next.cleanupFailures);
        next.cleanupReason = reason;
        const cleanup = next.cleanup;
        const targetUrl = cleanup?.serverUrl ?? serverUrl;
        (next.lastResults ??= {})[targetUrl] = { fromVersion: cleanup?.fromVersion ?? currentVersion,
          toVersion: cleanup?.toVersion ?? currentVersion, result: 'failed', reason, at: now(),
          ...(cleanup?.attemptId ? { attemptId: cleanup.attemptId } : {}) };
      });
      return false;
    }
    } finally { if (installation?.acquired) installation.release(); }
  };
  const clearBlocks = (state: RunnerUpdateState): void => {
    delete state.blockedVersions;
    delete state.failedVersions;
    delete state.attempts;
  };
  const ownsTransaction = (tx: RunnerUpdateTransaction | undefined): tx is RunnerUpdateTransaction =>
    tx !== undefined && !tx.taskOnly && tx.serverUrl === serverUrl && tx.toVersion === currentVersion && tx.binaryPath === binaryPath;
  const boundsOf = (state: RunnerUpdateState): ServedBound[] => servedBounds(home, state.servers, now(), serverUrl);
  const heldWords = (held: HeldRelease): string => `${heldReleaseWords(home, held.version, held.by)} The runner follows by itself.`;
  const underWay = (): OwnUpdate | undefined => {
    const { state } = inspectState(home);
    const tx = state.transaction;
    if (tx !== undefined && !tx.taskOnly) {
      const attempt = tx.attemptId === undefined ? {} : { attempt: tx.attemptId };
      if (tx.phase === 'rollback') return { stage: 'returning', release: tx.fromVersion, ...attempt };
      return { stage: ['adopted', 'probation', 'healthy'].includes(tx.phase) ? 'checking' : 'installing', release: tx.toVersion, ...attempt };
    }
    if (tx !== undefined || runnerHandoffUnread(home, state)) return { stage: 'other' };
    const work = installationWork(home);
    if (work === 'myco runner update installation') {
      const download = liveDownload(state);
      if (download === undefined) return { stage: 'looking' };
      const attempt = download.release === undefined ? undefined : state.attempts?.[download.release]?.id;
      return { stage: 'installing', ...(download.release === undefined ? {} : { release: download.release }), ...(attempt === undefined ? {} : { attempt }) };
    }
    if (state.cleanup !== undefined || state.guardian !== undefined || work === 'myco runner update cleanup') return { stage: 'cleaning' };
    return work?.startsWith('myco update') || work?.startsWith('myco runner') ? { stage: 'other' } : undefined;
  };
  /** A server that moved to a release newer than this one is followed at the next idle point, not at the next scheduled check. */
  const noteServer = (state: RunnerUpdateState, body: Record<string, unknown>, takesWork: boolean): void => {
    const before = state.servers?.[serverUrl];
    const served = servedRelease(body, before, currentVersion, takesWork);
    if (served.release === null && served.tooNew === undefined) { delete state.servers?.[serverUrl]; return; }
    (state.servers ??= {})[serverUrl] = served;
    if (served.release !== null && served.release !== before?.release && releaseKey(currentVersion) !== null && semver.gt(served.release, currentVersion)) state.nextCheckAt = 0;
  };
  const onContact = (body: Record<string, unknown>, takesWork = true): void => {
    changeState(state => noteServer(state, body, takesWork));
    if (body.updateRecorded === false && isReportOrder(body.observedOrder)) {
      const floor = body.observedOrder;
      changeState(state => {
        if ((state.reports?.[serverUrl]?.observedOrder ?? 0) <= floor) {
          (state.reportFloors ??= {})[serverUrl] = Math.max(state.reportFloors?.[serverUrl] ?? 0, floor);
        }
      });
    }
    recordRequest(body.updateRequest);
  };
  const recordRequest = (raw: unknown): void => {
    if (raw === undefined) return;
    if (raw === null) { changeState(state => { if (state.requests?.[serverUrl]?.manual !== true) endRequest(state, serverUrl); }); return; }
    if (typeof raw !== 'object' || typeof (raw as RunnerUpdateRequest).id !== 'string' || !Number.isFinite((raw as RunnerUpdateRequest).requestedAt)) throw new Error('Deployment sent an invalid runner update request');
    const sent = raw as RunnerUpdateRequest;
    const request: RunnerUpdateRequest = { id: sent.id, requestedAt: sent.requestedAt,
      ...(sent.channel === undefined ? {} : { channel: sent.channel }),
      ...(sent.targetVersion === undefined ? {} : { targetVersion: sent.targetVersion }),
      ...(sent.clearBlock === undefined ? {} : { clearBlock: sent.clearBlock }) };
    changeState(state => {
      if (state.lastResults?.[serverUrl]?.requestId === request.id || (state.transaction?.serverUrl === serverUrl && state.transaction.requestId === request.id)) return;
      const queued = state.requests?.[serverUrl];
      if (queued?.id === request.id) return;
      if (queued?.manual !== true && (queued === undefined || queued.requestedAt <= request.requestedAt)) {
        endRequest(state, serverUrl);
        (state.requests ??= {})[serverUrl] = request;
      }
    });
  };
  /** Why this program cannot be updated as asked, whatever has been released. */
  const cannotUpdate = (request: Pick<QueuedRunnerUpdate, 'manual' | 'channel'> | undefined): string | undefined => {
    if (request?.manual !== true && (readInstallMarker(home, true)?.source === 'checkout' || isDevelopmentVersion(currentVersion))) return 'automatic updates skipped: this is a source build';
    if (channelFor(request) === null) return 'runner has no installed 2.x release channel';
    return (deps.serviceInstalled ?? ((spec, targetPlatform) => fs.existsSync(servicePaths(spec, targetPlatform).unitFile)))(options.serviceSpec, platform) ? undefined : 'runner service is not installed';
  };
  const channelFor = (request: Pick<QueuedRunnerUpdate, 'manual' | 'channel'> | undefined): ReleaseChannel | null => request?.channel ?? channel(request?.manual === true);
  const isNewer = (refs: AssetRefs): boolean => !!semver.valid(currentVersion) && !!semver.valid(refs.targetVersion) && semver.major(refs.targetVersion) >= 2 && semver.gt(refs.targetVersion, currentVersion);
  /** The hold an earlier failure of `version` still has on it. A request that clears holds is not bound by one. */
  const heldBack = (state: RunnerUpdateState, version: string): { until: number; reason: string } | undefined => {
    const blocked = runnerVersionBlock(state, version, now()), retryAt = state.attempts?.[version]?.nextRetryAt ?? 0;
    if (blocked) return blocked;
    return now() < retryAt ? { until: retryAt, reason: `the last try to install ${version} failed; Myco tries it again after ${dateTimeWords(retryAt, now(), 'UTC')}` } : undefined;
  };
  /** Why no update starts while the files of the last one wait to be cleaned up, or undefined where none do. */
  const cleanupHold = (state: RunnerUpdateState): string | undefined => now() < (state.nextCleanupAt ?? 0)
    ? `the last update is not cleaned up yet; Myco tries that again after ${dateTimeWords(state.nextCleanupAt, now(), 'UTC')}${state.cleanupReason === undefined ? '' : ` (${state.cleanupReason})`}` : undefined;
  /** Why a version a person named is not one to install here, whatever a server admits. */
  const olderWords = (version: string): string | undefined => semver.valid(version) !== null && semver.valid(currentVersion) !== null && semver.lt(version, currentVersion)
    ? `${version} is older than ${currentVersion}, which is installed` : undefined;
  const missing = (version: string, on: ReleaseChannel | null): string => `there is no release ${version} for this machine on the ${on} channel`;
  const decide = async (request: Omit<QueuedRunnerUpdate, 'id' | 'requestedAt'>, source?: RunnerLocalArtifactInput): Promise<RunnerUpdateAvailability> => {
    const no = (why: Exclude<RunnerUpdateAvailability, { version: string }>['why'], words: string): RunnerUpdateAvailability => ({ version: null, why, words });
    const state = read();
    if (state.transaction || runnerHandoffUnread(home, state)) return no('busy', 'another update of this runner is still being installed or checked');
    const unable = cannotUpdate(request);
    if (unable !== undefined) return no('unable', unable);
    if (semver.valid(currentVersion) === null) return no('unable', 'the version of the installed Myco could not be read');
    const { targetVersion } = request;
    const older = targetVersion === undefined ? undefined : olderWords(targetVersion);
    if (older !== undefined) return no('none', older);
    let version = source?.version ?? request.localCandidate?.version;
    if (version === undefined) {
      let found: Awaited<ReturnType<typeof releases>>;
      try { found = await releases(channelFor(request)!, currentVersion, undefined, deps, request.aheadOfServer ? [] : boundsOf(state), targetVersion); }
      catch (error) { return no('unread', `the releases could not be read (${sanitizeRunnerUpdateReason(String(error))})`); }
      const { refs, held } = found;
      if (held !== undefined) return no('held', heldWords(held));
      if (refs === null && targetVersion !== undefined && targetVersion !== currentVersion) return no('none', missing(targetVersion, channelFor(request)));
      if (refs === null || !isNewer(refs)) return no('current', `${currentVersion} is the newest release`);
      version = refs.targetVersion;
    } else if (version === currentVersion) return no('unable', SOURCE_INSTALLED);
    if (source !== undefined) assertSourceAdoptionAllowed(home, binaryPath);
    if (!cleanupGuardian()) {
      const hold = cleanupHold(read());
      return hold === undefined ? no('busy', 'another Myco setup or update is running on this machine') : no('waiting', hold);
    }
    const hold = request.clearBlock ? undefined : heldBack(read(), version);
    return hold === undefined ? { version } : no('waiting', hold.reason);
  };
  const available = (selection: RunnerUpdateSelection = {}, source?: RunnerLocalArtifactInput): Promise<RunnerUpdateAvailability> => decide({ manual: true, clearBlock: true, ...selection }, source);
  const considered = { id: '', done: false, nextAt: 0 };
  const asked = async (raw: unknown): Promise<boolean> => {
    if (raw === undefined || raw === null) return false;
    recordRequest(raw);
    const { id } = raw as RunnerUpdateRequest;
    const state = read(), request = state.requests?.[serverUrl];
    if (request === undefined || state.lastResults?.[serverUrl]?.requestId === id || state.transaction || runnerHandoffUnread(home, state)) return false;
    if (considered.id !== id) Object.assign(considered, { id, done: false, nextAt: 0 });
    if (considered.done || now() < considered.nextAt) return false;
    considered.nextAt = now() + ASKED_RETRY_MS;
    const found = await decide(request);
    // What may answer otherwise soon is asked again; the rest is said on the page once the job has ended.
    considered.done = found.version !== null || (found.why !== 'unread' && found.why !== 'busy');
    if (found.version === null) log(`nothing to install for the update asked for on the machine's page: ${found.words}; the running job goes on`);
    return found.version !== null;
  };
  const startup = (): void => {
    read();
    changeState(state => {
      const tx = state.transaction;
      if (ownsTransaction(tx)) {
        if (startedBeforeThisBoot(tx)) {
          // The computer restarted, not the release: this start is held against nothing, and its trial begins again.
          // The contact it made before stands, so a computer that comes up without its network still ends the trial.
          if (hasAuthenticatedContact(tx)) tx.contactAt = now();
          delete tx.firstClaimAt; delete tx.completedClaimAt;
          // A refusal already made keeps the reason it was made for.
          if (tx.healthRefusal === undefined) delete tx.withoutWork;
          if (tx.deadlineAt !== undefined) tx.deadlineAt = Math.max(tx.deadlineAt, now() + TX_DEADLINE_MS);
        } else if (tx.startedPid !== process.pid) tx.startAttempts = (tx.startAttempts ?? 0) + 1;
        tx.startedPid = process.pid; tx.startedBoot = startMoment();
        if ((tx.startAttempts ?? 0) > 2 && tx.completedClaimAt === undefined) tx.healthRefusal = 'updated runner repeatedly restarted before completing a claim';
      }
    });
    cleanupGuardian();
  };
  const acknowledgeHealthy = (takesWork = true): void => {
    authenticatedTransactionId = changeState(state => {
      const tx = state.transaction;
      if (ownsTransaction(tx) && ['adopted', 'probation', 'healthy'].includes(tx.phase)) {
        tx.phase = 'probation'; tx.startedPid = process.pid;
        if (takesWork) delete tx.withoutWork;
        else tx.withoutWork ??= { since: now(), reason: runnerAheadWords(state.servers?.[serverUrl]?.target ?? null) };
        // Contacts are made between jobs, so none is running now, also where its end could not be written.
        delete tx.firstClaimAt;
        if (takesWork || tx.aheadOfServer) tx.contactAt = Math.min(tx.contactAt ?? now(), now());
        else {
          // While its server gives no work the time starts again with every answer. It has a start all the same: a trial without one never ends.
          tx.contactAt = now();
          if (now() - tx.withoutWork!.since >= RUNNER_UPDATE_PROBATION_MS) tx.healthRefusal = tx.withoutWork!.reason;
        }
        return tx.id;
      }
      return undefined;
    });
  };
  const recordClaim = (completed = false): void => {
    changeState(state => {
      const tx = state.transaction;
      if (ownsTransaction(tx)) {
        tx.firstClaimAt ??= now();
        if (completed) tx.completedClaimAt = now();
      }
    });
  };
  /** The job is over, whether or not the server took its outcome: the trial's time decides again. */
  const endClaim = (): void => {
    changeState(state => { if (ownsTransaction(state.transaction)) delete state.transaction.firstClaimAt; });
  };
  const recordHealthRefusal = (reason: string, serverBehind = false): void => {
    changeState(state => { const tx = state.transaction;
      // A server past this release's protocol names no release to it, so the last one it named no longer bounds the update that catches up.
      if (serverBehind) (state.servers ??= {})[serverUrl] = { ...(state.servers[serverUrl] ?? { release: null, schema: null }), ...tooNewFor(state.servers[serverUrl]?.tooNew, currentVersion, false) };
      else if (reason === 'protocol_version_unsupported') delete state.servers?.[serverUrl];
      if (ownsTransaction(tx)) {
        tx.healthRefusal = sanitizeRunnerUpdateReason(reason);
        // It is the server that is behind: the release is not at fault, and is taken again once that server has moved.
        if (serverBehind) tx.withoutWork ??= { since: now(), reason: runnerAheadWords(state.servers?.[serverUrl]?.target ?? null) };
      }
      if (reason === 'protocol_version_unsupported' && !tx) {
        const at = now();
        if (state.lastProtocolAttemptAt === undefined || at < state.lastProtocolAttemptAt || at - state.lastProtocolAttemptAt >= FAILURE_BACKOFF_MS) {
          state.lastProtocolAttemptAt = at;
          state.nextCheckAt = 0;
        }
      }
    });
  };
  const recordRuntimeCapability = (holder: { pid: number; startedAt: number }): void => {
    if (holder.pid !== process.pid || !finite(holder.startedAt) || holder.startedAt <= 0) {
      throw new Error('runner update capability requires this process to hold the runner instance lock');
    }
    const previous = read().runtimeCapabilities?.[serverUrl];
    const taskRefresh = platform === 'win32' && options.runningService === true;
    if (previous?.pid === holder.pid && previous.lockStartedAt === holder.startedAt && !!previous.taskRefresh === taskRefresh) return;
    changeState(state => {
      (state.runtimeCapabilities ??= {})[serverUrl] = { pid: holder.pid, lockStartedAt: holder.startedAt, localArtifacts: true,
        ...(taskRefresh ? { taskRefresh: true } : {}) };
    });
  };
  const queueManual = (selection: RunnerUpdateSelection = {}): string => {
    const id = crypto.randomUUID();
    changeState(state => {
      endRequest(state, serverUrl);
      (state.requests ??= {})[serverUrl] = { id, requestedAt: now(), manual: true, clearBlock: true, ...selection };
    });
    return id;
  };
  const queueLocal = (input: RunnerLocalArtifactInput, aheadOfServer?: true): string => {
    validateSourceIntent(input.checkout, input.commit, input.version);
    const installation = acquireInstallationLease(home, { command: 'myco runner local update' });
    if (!installation.acquired) throw new Error('Myco is already updating on this machine. Try again when it finishes.');
    try {
    const held = LifecycleLock.acquire(path.join(home, 'runner', UPDATE_OPERATION_LOCK), { command: 'myco runner local update' });
    if (!held.acquired) throw new Error('Another runner update is in progress. Try again when it finishes.');
    try {
      const state = read();
      if (state.transaction || runnerHandoffUnread(home, state) || state.guardian || state.cleanup) throw new Error('runner update already in progress');
      recoverInterruptedBinaryPublication(home, binaryPath, platform);
      assertSourceAdoptionAllowed(home, binaryPath);
      if (input.version === currentVersion) throw new Error(SOURCE_INSTALLED);
      const probe = deps.probe ?? strictRunnerReleaseProbe;
      const ready = probe(input.binaryPath, input.version, platform);
      if (!ready.runs) throw new Error(ready.detail);
      const candidate: RunnerLocalCandidate = { ...input, kind: 'local', platform, slot: crypto.randomUUID(),
        sha256: crypto.createHash('sha256').update(fs.readFileSync(input.binaryPath)).digest('hex') };
      candidate.binaryPath = localCandidatePath(home, candidate, platform);
      fs.mkdirSync(path.dirname(candidate.binaryPath), { recursive: true, mode: 0o700 });
      placeExecutable(input.binaryPath, candidate.binaryPath, { platform,
        ready: file => probeRunnerLocalCandidate(candidate, file, () => probe(file, input.version, platform)),
      });
      changeState(next => {
        if (next.transaction || next.guardian || next.cleanup) throw new Error('runner update already in progress');
        if (next.requests?.[serverUrl]?.id !== state.requests?.[serverUrl]?.id) {
          throw new Error('Another update was requested while preparing this build. Retry if you still want to install it.');
        }
        endRequest(next, serverUrl);
        (next.requests ??= {})[serverUrl] = { id: candidate.slot, requestedAt: now(), manual: true,
          clearBlock: true, targetVersion: candidate.version, localCandidate: candidate, ...(aheadOfServer ? { aheadOfServer } : {}) };
      });
      return candidate.slot;
    } finally { held.lock.release(); }
    } finally { installation.release(); }
  };
  const check = async (selection: RunnerUpdateSelection = {}): Promise<CheckedRelease> => {
    const releaseChannel = selection.channel ?? channel(true);
    if (releaseChannel === null) return payload(inspectState(home).state);
    const checked = await releases(releaseChannel, currentVersion, undefined, deps, selection.aheadOfServer ? [] : boundsOf(inspectState(home).state), selection.targetVersion);
    return { ...payload(inspectState(home).state), channel: releaseChannel, latestVersion: checked.refs?.targetVersion ?? null, lastCheckAt: now(),
      ...(checked.held === undefined ? {} : { held: heldWords(checked.held) }) };
  };
  /** Why there is nothing to queue for `selection`: its server holds the release back, or the version it names is not one to install here. */
  const declined = async (selection: RunnerUpdateSelection = {}): Promise<string | undefined> => {
    const named = selection.targetVersion === currentVersion ? undefined : selection.targetVersion;
    if (named === undefined && (selection.aheadOfServer || boundsOf(inspectState(home).state).length === 0)) return undefined;
    const older = named === undefined ? undefined : olderWords(named);
    if (older !== undefined) return `Nothing to install: ${older}.`;
    const checked = await check(selection);
    return checked.held ?? (named === undefined || checked.channel === null || checked.latestVersion !== null ? undefined : `Nothing to install: ${missing(named, checked.channel)}.`);
  };
  const follows = (): { release: string; url: string } | undefined => {
    const oldest = boundsOf(inspectState(home).state).flatMap(({ release, url }) => release === null ? [] : [{ release, url }]).sort((left, right) => semver.compare(left.release, right.release))[0];
    return oldest;
  };
  const abandon = (tx: RunnerUpdateTransaction, reason: string, retainedVersion = tx.fromVersion): boolean => {
    if (tx.phase !== 'waiting') return false;
    const installation = acquireInstallationLease(home, { command: 'myco runner cancel unplaced update' });
    if (!installation.acquired) return false;
    let abandoned = false;
    try {
      const observed = readState(home).transaction;
      if (observed?.id !== tx.id || observed.phase !== 'waiting') return false;
      if (!runnerCurrentReleaseProbe(binaryPath, retainedVersion, platform).runs) return false;
      abandoned = changeState(state => {
        if (state.transaction?.id !== tx.id || state.transaction.phase !== 'waiting') return false;
        (state.lastResults ??= {})[tx.serverUrl] = { fromVersion: tx.fromVersion, toVersion: tx.toVersion, result: 'failed', reason,
          at: now(), ...(tx.requestId ? { requestId: tx.requestId } : {}), ...(tx.attemptId ? { attemptId: tx.attemptId } : {}) };
        if (tx.taskOnly) {
          finishTaskRefresh(state, tx);
          return true;
        }
        if (retainedVersion === tx.fromVersion) blockRunnerUpdateVersion(state, tx.toVersion, reason, now());
        state.cleanup = { failedVersion: tx.toVersion, currentVersion: retainedVersion, platform: tx.platform,
          ...(retainedVersion === tx.fromVersion ? {} : { previousVersion: tx.fromVersion }),
          serverUrl: tx.serverUrl, fromVersion: tx.fromVersion, toVersion: tx.toVersion, attemptId: tx.attemptId,
          ...(tx.localCandidate ? { localCandidate: tx.localCandidate } : {}),
          ...(tx.localAppData ? { localAppData: tx.localAppData } : {}) };
        delete state.transaction;
        return true;
      });
    } finally { installation.release(); }
    if (abandoned) cleanupGuardian();
    return abandoned;
  };
  /** A guardian takes over a handoff that records none only when its owner is `absent`; `cannot_tell` takes nothing over. */
  const presence = deps.presence ?? presenceOf;
  const recoverGuardian = (tx: RunnerUpdateTransaction): void => {
    try {
      const orphaned = read().guardian === undefined && presence(tx.ownerPid) === 'absent';
      if (!orphaned && now() - (tx.recoveryAt ?? tx.startedAt) < GUARDIAN_RECOVERY_MS) return;
      const needsRecovery = tx.phase !== 'waiting';
      if (!orphaned && !needsRecovery && (tx.recoveryAttempts ?? 0) >= MAX_GUARDIAN_RECOVERIES) return;
      const guardian = changeState(state => {
        if (state.transaction?.id !== tx.id) return null;
        if (state.guardian === undefined) {
          if (presence(state.transaction.ownerPid) !== 'absent') return null;
          state.guardian = runnerUpdateGuardianSpec(state.transaction);
        }
        state.transaction.recoveryAt = now();
        state.transaction.recoveryAttempts = (state.transaction.recoveryAttempts ?? 0) + 1;
        return state.guardian;
      });
      if (guardian === null) return;
      const outcome = (deps.installGuardian ?? ((spec, targetPlatform) => installService(spec, { platform: targetPlatform, keepRunning: true })))(guardian, platform);
      if (!outcome.loaded || !outcome.running) throw new Error(outcome.detail ?? 'update guardian is not running');
    } catch (error) { log('runner update watcher recovery failed: ' + sanitizeRunnerUpdateReason(String(error))); }
  };
  /** `again`: the machine follows another channel since the release was chosen, so nothing was handed over and the choice is made anew. */
  const idle = async (handoff?: 'caller', signal?: AbortSignal): Promise<'continue' | 'restart' | 'hold' | 'again'> => {
    const state = read();
    if (runnerHandoffUnread(home, state)) return 'continue';
    if (state.transaction) {
      const tx = state.transaction;
      if (tx.binaryPath !== binaryPath) return 'continue';
      if (!semver.valid(currentVersion)) return 'continue';
      if (currentVersion !== tx.fromVersion && currentVersion !== tx.toVersion) {
        if (!abandon(tx, 'runner update handoff superseded by installed version ' + currentVersion, currentVersion)) recoverGuardian(tx);
        return 'continue';
      }
      if (currentVersion === tx.fromVersion && (now() >= (tx.deadlineAt ?? tx.startedAt + TX_DEADLINE_MS)
        || (tx.recoveryAttempts ?? 0) >= MAX_GUARDIAN_RECOVERIES)) {
        if (abandon(tx, 'runner update handoff exceeded its bounded deadline')) return 'continue';
      }
      if (ownsTransaction(tx) && (tx.recoveryAttempts ?? 0) >= MAX_GUARDIAN_RECOVERIES
        && !['placing', 'rollback'].includes(tx.phase)) {
        const authenticated = hasAuthenticatedContact(tx);
        const healthy = authenticated && tx.startedPid === process.pid && authenticatedTransactionId === tx.id
          && runnerUpdateHealthReady(tx, now());
        let pairMatches = false;
        if (healthy) {
          try {
            const marker = readInstallMarker(home, true);
            pairMatches = runnerCurrentReleaseProbe(binaryPath, tx.toVersion, platform).runs
              && marker !== null && path.resolve(marker.bin) === path.resolve(binaryPath) && marker.version === tx.toVersion
              && marker.binary_sha256?.toLowerCase() === crypto.createHash('sha256').update(fs.readFileSync(binaryPath)).digest('hex');
          } catch (error) { log('runner update health verification failed: ' + sanitizeRunnerUpdateReason(String(error))); }
          if (pairMatches && finishRunnerUpdate(tx, 'updated', undefined, now())) {
            cleanupGuardian();
            return 'continue';
          }
        }
        const expiredWithoutContact = !authenticated && now() >= (tx.deadlineAt ?? tx.startedAt + TX_DEADLINE_MS);
        if (tx.healthRefusal !== undefined || expiredWithoutContact || (healthy && !pairMatches)) {
          const rollingBack = changeState(next => {
            const observed = next.transaction;
            if (observed?.id !== tx.id || ['placing', 'rollback'].includes(observed.phase)) return false;
            const stillExpired = !hasAuthenticatedContact(observed) && now() >= (observed.deadlineAt ?? observed.startedAt + TX_DEADLINE_MS);
            const invalidHealthyPair = healthy && !pairMatches && runnerUpdateHealthReady(observed, now());
            if (observed.healthRefusal === undefined && !stillExpired && !invalidHealthyPair) return false;
            observed.phase = 'rollback';
            observed.failureReason = observed.withoutWork !== undefined ? observed.withoutWork.reason : observed.healthRefusal !== undefined
              ? 'updated runner contact was refused: ' + observed.healthRefusal
              : 'runner update could not confirm authenticated health after guardian recovery';
            observed.rollbackResult = 'rolled_back';
            return true;
          });
          if (rollingBack) {
            const rollback = readState(home).transaction;
            if (rollback?.id === tx.id) recoverGuardian(rollback);
            return 'hold';
          }
        }
      }
      recoverGuardian(tx);
      return tx.taskOnly || ['placing', 'rollback'].includes(tx.phase) ? 'hold' : currentVersion === tx.toVersion ? 'continue' : 'hold';
    }
    const installation = acquireInstallationLease(home, { command: 'myco runner update installation' });
    if (!installation.acquired) return 'continue';
    let installationReleased = false;
    try {
    const launch = async (tx: RunnerUpdateTransaction): Promise<'continue' | 'restart'> => {
      const guardian = runnerUpdateGuardianSpec(tx);
      changeState(next => { if (next.transaction || next.guardian || next.cleanup) throw new Error('runner update already in progress');
        next.transaction = tx; delete next.metadataFailure; if (handoff !== 'caller') next.guardian = guardian;
        if (tx.taskOnly) next.taskRefresh = next.taskRefresh?.filter(url => url !== serverUrl);
        if (tx.requestId && next.requests?.[serverUrl]?.id === tx.requestId) delete next.requests[serverUrl];
      });
      installation.release();
      installationReleased = true;
      if (handoff === 'caller') return 'restart';
      try {
        const installedGuardian = (deps.installGuardian ?? ((spec, targetPlatform) => installService(spec, { platform: targetPlatform })))(guardian, platform);
        if (!installedGuardian.loaded || !installedGuardian.running) throw new Error(installedGuardian.detail ?? 'update guardian is not running');
        await deps.spawnHelper?.(guardian.binaryPath, statePath(home));
      } catch (error) { abandon(tx, 'update guardian start failed: ' + sanitizeRunnerUpdateReason(String(error))); return 'continue'; }
      log(tx.taskOnly ? 'Windows task change ready for idle restart' : 'runner update ' + currentVersion + ' → ' + tx.toVersion + ' staged; handing service to the trusted update helper');
      return 'restart';
    };
    const prepareGuardian = (version: string, localCandidate?: RunnerLocalCandidate): void => {
      const guardianPath = runnerUpdateGuardianBinary(home, platform);
      const source = platform === 'win32' ? undefined : localCandidate;
      placeExecutable(source?.binaryPath ?? binaryPath, guardianPath, { platform, ready: file => source
        ? probeRunnerLocalCandidate(source, file, () => (deps.probe ?? strictRunnerReleaseProbe)(file, version, platform))
        : (platform === 'win32' ? strictRunnerReleaseProbe : runnerCurrentReleaseProbe)(file, currentVersion, platform) });
    };
    if (!cleanupGuardian(true)) {
      // An update asked for on the page is answered now. One asked for on this machine waits for the clean-up.
      const waiting = read(), hold = cleanupHold(waiting), asked = waiting.requests?.[serverUrl];
      if (asked && asked.manual !== true && hold !== undefined) changeState(next => { if (next.requests?.[serverUrl]?.id === asked.id) report(next, 'refused', currentVersion, hold, asked); });
      return 'continue';
    }
    const held = LifecycleLock.acquire(path.join(home, 'runner', UPDATE_OPERATION_LOCK), { command: 'myco runner update operation' });
    if (!held.acquired) return 'continue';
    try {
      const admitted = readState(home);
      if (admitted.transaction || runnerHandoffUnread(home, admitted)) return 'continue';
      recoverInterruptedBinaryPublication(home, binaryPath, platform);
      if (platform === 'win32' && options.runningService && admitted.taskRefresh?.includes(serverUrl)) {
        let refresh = false;
        try {
          refresh = legacyRunnerTask(options.serviceSpec, { platform, runner: options.taskRunner });
          if (refresh) prepareGuardian(currentVersion);
        } catch (error) {
          const reason = sanitizeRunnerUpdateReason('Windows task change refused. Resolve the error and retry myco runner install --server ' +
            serverUrl + ': ' + String(error));
          changeState(next => {
            next.taskRefresh = next.taskRefresh?.filter(url => url !== serverUrl);
            report(next, 'refused', currentVersion, reason);
          });
          log(reason);
          return 'continue';
        }
        if (refresh) {
          return await launch({
            id: crypto.randomUUID(), taskOnly: true, serverUrl, fromVersion: currentVersion, toVersion: currentVersion,
            binaryPath, home, platform, serviceSpec: options.serviceSpec, ownerPid: process.pid, startedAt: now(),
            deadlineAt: now() + TX_DEADLINE_MS, phase: 'waiting',
          });
        }
        changeState(next => { next.taskRefresh = next.taskRefresh?.filter(url => url !== serverUrl); });
      }
      const request = state.requests?.[serverUrl];
      carrying = request?.id;
      const following = channel();
      // Another channel has other releases: what the last check found says nothing of them, and they are looked for now.
      const moved = following !== null && state.releaseChannel !== undefined && state.releaseChannel !== following;
      if (moved) changeState(next => { next.releaseChannel = following; next.latestVersion = null; next.nextCheckAt = 0; delete next.etag; delete next.candidate; });
      if (!request && !moved && now() < state.nextCheckAt) return 'continue';
      const localCandidate = request?.localCandidate;
      const releaseChannel = channelFor(request);
      const unable = cannotUpdate(request);
      if (releaseChannel === null || unable !== undefined) {
        changeState(next => { next.nextCheckAt = now() + jitter(); if (request) report(next, 'refused', currentVersion, unable, request); });
        return 'continue';
      }
      const recordsAutomaticCandidate = request?.targetVersion === undefined && releaseChannel === channel();
      const active = readState(home);
      if (active.transaction || active.guardian || active.cleanup || active.requests?.[serverUrl]?.id !== request?.id) return 'continue';
      const current = runnerCurrentReleaseProbe(binaryPath, currentVersion, platform);
      if (!current.runs) {
        changeState(next => {
          report(next, 'refused', localCandidate?.version ?? currentVersion, 'installed runner changed before handoff: ' + current.detail, request);
          next.nextCheckAt = now() + jitter();
        });
        return 'continue';
      }
      if (localCandidate?.version === currentVersion) {
        const retired = changeState(next => {
          if (next.requests?.[serverUrl]?.id !== request?.id) return false;
          report(next, 'no_update', currentVersion, undefined, request);
          next.nextCheckAt = now() + jitter();
          return true;
        });
        if (retired) cleanupGuardian(true);
        return 'continue';
      }
      if (request?.clearBlock) changeState(clearBlocks);
      let refs: AssetRefs | null = null;
      if (!localCandidate) try {
        const cached = state.candidate?.channel === releaseChannel ? state.candidate.refs : null;
        const bounds = request?.aheadOfServer ? [] : boundsOf(state);
        const releaseBounds = JSON.stringify(bounds.map(({ url, release, tooNew }) => [url, release, tooNew ?? null]));
        // An unchanged answer names no release, so a person who asks where a server holds one back is given a full one.
        const etag = recordsAutomaticCandidate && !(request && bounds.length > 0) && state.releaseChannel === releaseChannel && state.releaseBounds === releaseBounds && !request?.clearBlock ? state.etag : undefined;
        const found = await releases(releaseChannel, currentVersion, etag, deps, bounds, request?.targetVersion);
        refs = found.unchanged ? cached : found.refs;
        const { held } = found;
        changeState(next => {
          delete next.metadataFailure;
          next.lastCheckAt = now(); next.nextCheckAt = now() + jitter(); next.failures = 0;
          if (recordsAutomaticCandidate) { next.releaseChannel = releaseChannel; next.releaseBounds = releaseBounds; }
          if (recordsAutomaticCandidate && !found.unchanged) {
            next.latestVersion = refs?.targetVersion ?? null; next.etag = found.etag;
            if (refs) next.candidate = { channel: releaseChannel, refs }; else delete next.candidate;
          }
          if (held !== undefined && request) report(next, 'refused', held.version, heldWords(held), request);
          else if (refs === null && request?.targetVersion !== undefined && request.targetVersion !== currentVersion) report(next, 'refused', request.targetVersion, olderWords(request.targetVersion) ?? missing(request.targetVersion, releaseChannel), request);
          else if (refs === null && request) report(next, 'no_update', currentVersion, undefined, request);
        });
        if (recordsAutomaticCandidate) {
          try { recordUpdateCheck(home, releaseChannel, currentVersion, refs?.targetVersion ?? currentVersion); }
          catch (error) { log(`runner update notice cache could not be saved: ${sanitizeRunnerUpdateReason(String(error))}`); }
        }
      } catch (error) {
        changeState(next => { next.failures++; next.nextCheckAt = now() + backoff(next.failures); report(next, 'failed', currentVersion, String(error), request); });
        return 'continue';
      }
      if (!localCandidate && refs === null) return 'continue';
      if (!localCandidate && !isNewer(refs!)) {
        if (request) changeState(next => { if (next.requests?.[serverUrl]?.id === request.id) report(next, 'no_update', refs!.targetVersion, undefined, request); });
        return 'continue';
      }
      const version = localCandidate?.version ?? refs!.targetVersion;
      const hold = heldBack(read(), version);
      if (hold !== undefined) {
        changeState(next => { next.nextCheckAt = Math.min(hold.until, now() + jitter()); if (request) report(next, 'refused', version, hold.reason, request); });
        return 'continue';
      }
      let attempt = read().attempts?.[version];
      if (!attempt) {
        attempt = { id: crypto.randomUUID(), failures: 0, nextRetryAt: 0 };
        changeState(next => { (next.attempts ??= {})[version] = attempt!; next.attempts = Object.fromEntries(Object.entries(next.attempts).slice(-MAX_VERSION_ATTEMPTS)); });
      }
      const refuse = (reason: string): void => changeState(next => {
        const retry = (next.attempts ??= {})[version] ?? attempt!;
        retry.failures++; retry.nextRetryAt = now() + backoff(retry.failures); next.attempts[version] = retry;
        next.nextCheckAt = retry.nextRetryAt; report(next, 'refused', version, reason, request, retry.id);
      });
      const probe = deps.probe ?? strictRunnerReleaseProbe;
      if (localCandidate) {
        try {
          assertSourceAdoptionAllowed(home, binaryPath);
          const ready = probeRunnerLocalCandidate(localCandidate, localCandidate.binaryPath,
            () => probe(localCandidate.binaryPath, version, platform));
          if (!ready.runs) { refuse(ready.detail); return 'continue'; }
        } catch (error) { refuse(error instanceof Error ? error.message : String(error)); return 'continue'; }
      }
      const stageRelease = async () => {
        const download = { id: crypto.randomUUID(), pid: process.pid, since: now(), release: version };
        changeState(next => { next.download = download; });
        try {
          return await (deps.stage ?? stageBinary)({ refs: refs!, home, platform, localAppData: options.localAppData,
            signal: runnerRequestSignal(signal, RUNNER_DOWNLOAD_TIMEOUT_MS) }, {
            ...(deps.stageDeps ?? createBinaryUpdateDeps({ downloadIdleTimeoutMs: RUNNER_REQUEST_TIMEOUT_MS })), ready: file => probe(file, version, platform),
          });
        } finally { changeState(next => { if (next.download?.id === download.id) delete next.download; }); }
      };
      const staged = localCandidate ? { stagedPath: localCandidate.binaryPath } : await stageRelease();
      if (signal?.aborted) {
        if (!localCandidate) fs.rmSync(path.dirname(versionBinaryPath(home, platform, version, options.localAppData)), { recursive: true, force: true });
        changeState(next => { next.nextCheckAt = now(); });
        return 'continue';
      }
      if ('error' in staged) { refuse(staged.error); return 'continue'; }
      const live = runnerCurrentReleaseProbe(binaryPath, currentVersion, platform);
      if (!live.runs) { refuse('installed runner changed before handoff: ' + live.detail); return 'continue'; }
      const previous = versionBinaryPath(home, platform, currentVersion, options.localAppData);
      fs.mkdirSync(path.dirname(previous), { recursive: true });
      try {
        placeExecutable(binaryPath, previous, { platform, ready: file => runnerCurrentReleaseProbe(file, currentVersion, platform) });
        prepareGuardian(version, localCandidate);
      } catch (error) { refuse('trusted current binary backup failed: ' + String(error)); return 'continue'; }
      if (!localCandidate && channelFor(request) !== releaseChannel) {
        fs.rmSync(path.dirname(versionBinaryPath(home, platform, version, options.localAppData)), { recursive: true, force: true });
        changeState(next => { next.nextCheckAt = 0; });
        return 'again';
      }
      const tx: RunnerUpdateTransaction = {
        id: crypto.randomUUID(), attemptId: attempt.id, serverUrl, fromVersion: currentVersion, toVersion: version,
        binaryPath, home, platform, ...(options.localAppData ? { localAppData: options.localAppData } : {}),
        serviceSpec: options.serviceSpec, ...(localCandidate ? { localCandidate } : {}), ...(request?.aheadOfServer ? { aheadOfServer: true } : {}), installMarker: readInstallMarker(home, true)!, ownerPid: process.pid, startedAt: now(),
        deadlineAt: now() + TX_DEADLINE_MS, recoveryAttempts: 0, ...(request ? { requestId: request.id } : {}), phase: 'waiting',
      };
      return await launch(tx);
    } finally { held.lock.release(); if (!installationReleased) cleanupGuardian(true); }
    } finally { if (!installationReleased) installation.release(); }
  };
  return {
    contactPayload: guard(contactPayload, () => payload(freshState())),
    statusPayload: () => payload(inspectState(home).state),
    hasLiveDownload: () => liveDownload(inspectState(home).state) !== undefined,
    onContact: guard(onContact, () => undefined), underWay, available, asked: guard(asked, async () => false), startup: guard(startup, () => undefined),
    acknowledgeHealthy: guard(acknowledgeHealthy, () => undefined), recordClaim: guard(recordClaim, () => undefined), endClaim: guard(endClaim, () => undefined),
    recordHealthRefusal: guard(recordHealthRefusal, () => undefined), recordRuntimeCapability: guard(recordRuntimeCapability, () => undefined), queueManual, queueLocal,
    check, declined, follows,
    idle: async (handoff, signal) => {
      carrying = undefined;
      try {
        const outcome = await idle(handoff, signal);
        if (outcome !== 'again') return outcome;
        // Once more, and no further: a channel that keeps changing must not keep a stopped runner from its work. What is left is taken up at the next look.
        const second = await idle(handoff, signal);
        return second === 'again' ? 'continue' : second;
      } catch (error) { fail(error, carrying); return 'continue'; }
    },
  };
}

export { readState as readRunnerUpdateState, statePath as runnerUpdateStatePath, withState as withRunnerUpdateState };
export type { RunnerUpdateState, RunnerUpdateTransaction };
