import fs from 'node:fs';
import { SOURCE_BUILD_REASON } from '@myco/install/installation.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readBinaryVersion } from '@myco/runtime/binary-version.js';
import semver from 'semver';
import { isDevelopmentVersion, selectChannelRelease, isV2Version } from '../../scripts/release-policy.mjs';
import { installedBinaryPath, readLayeredPin } from '@myco/runtime/binary-resolution.js';
import { canonicalHomePath, isDefaultMycoHome, resolveMycoHome } from '@myco/paths/home.js';
import { readInstallMarker, type InstallFilePublisher } from '@myco/install/managed-binary.js';
import { automaticUpdatesEnabled } from '@myco/install/marker-reader.js';
import { placeExecutable, readyExecutable, ExecutableVerificationError } from '@myco/install/place-binary.js';
import { assertSourceAdoptionAllowed, validateSourceIntent, publishAdoptedMarker, restoreInstallMarker, beginBinaryPublication, finishBinaryPublication, acquireInstallationLease, recoverInterruptedBinaryPublication, RETIRED_BINARY_PREFIX } from '@myco/install/adoption.js';
import { syncDirectoryForDurability } from '@myco/utils/sync-directory.js';
import type { atomicWriteFileSync } from '@myco/utils/atomic-write.js';
import { heldReleaseWords, servedBounds, type ServedBound } from '@myco/runner/served-release.js';
import { readRunnerUpdateState, runnerHandoffUnread, runnerVersionBlock, takeRunnerRecordDamage } from '@myco/runner/update.js';
import { getPluginVersion } from '@myco/version.js';
import { pruneVersions, stageBinary, createBinaryUpdateDeps, type StageBinaryDeps } from './apply-binary.js';
import { resolveMycoBinaryUpdateRefs, fetchMycoReleases, type ReadReleases } from './release-resolver.js';
import { assetName, pickRelease, resolveAssetRefs, resolveTargetTriple, type AssetRefs, type GitHubRelease, type TargetTriple } from './release-assets.js';
import { heldRelease, type HeldRelease, type ReleaseRefs } from './release-choice.js';
import { recordUpdateCheck, effectiveUpdateChannel } from './check-cache.js';
import { hasAdoptFailed, markAdoptFailed, clearAdoptFailed } from './adopt-failed.js';
import { updateBudget, type UpdateDeadline } from '@myco/upgrade/update-budget.js';
import type { ReleaseChannel } from '@myco/constants/update.js';
import { PERSON_WAITS_MS } from '../runtime/operator-lock.js';
import { sleep } from '../utils/sleep.js';

export const BINARY_UPDATE_WAIT_MS = 250;
export const BINARY_VERSION_TIMEOUT_MS = 30_000;
export const AUTOMATIC_DOWNLOAD_MIN_BUDGET_MS = 15_000;
const UPDATE_DIRECTORY_PREFIX = '.myco-update-';

type RetainedPrevious = { path: string; reason: string };

export type BinaryUpdateOutcome = (
  | { kind: 'skipped'; reason: string }
  /** `held`: a server goes first, and the reason says so in full. */
  | { kind: 'failed'; reason: string; held?: true }
  | { kind: 'already-current'; version: string; reason: string }
  | { kind: 'adopted'; version: string; previousVersion?: string }
  | { kind: 'rolled-back'; version: string; reason: string }
) & { warnings?: string[]; retainedPrevious?: RetainedPrevious[] };

export interface BinaryUpdateDeps extends UpdateDeadline {
  /** How long a person's update waits for another one on this machine, and where it says that it does. */
  turn?: { limitMs?: number; everyMs?: number; say?: (line: string) => void };
  resolveRefs?: (channel: ReleaseChannel) => Promise<AssetRefs | null>;
  fetchReleases?: ReadReleases;
  stageBinary?: typeof stageBinary;
  stageDeps?: StageBinaryDeps;
  failureRecordWriter?: typeof atomicWriteFileSync;
  markerPublisher?: InstallFilePublisher;
  placeBinary?: typeof placeExecutable;
  probeVersion?: (binary: string) => string | Promise<string>;
  currentVersion?: string;
  sourceBinary?: string;
  home?: string;
  platform?: NodeJS.Platform;
  localAppData?: string;
  mycoBinary?: string;
  cwd?: string;
  targetTriple?: () => TargetTriple;
  fs?: Pick<typeof fs, 'linkSync' | 'renameSync' | 'rmSync'>;
}

/** The installed destination shared by replacement and post-update agent refresh. */
export function binaryUpdatePath(home: string, deps: BinaryUpdateDeps = {}): string {
  return deps.mycoBinary ?? installedBinaryPath(home, { platform: deps.platform, localAppData: deps.localAppData ?? process.env.LOCALAPPDATA });
}

export function admitsUpdate(target: string, current: string, channel: ReleaseChannel, allowOlder = false): boolean {
  if (!semver.valid(target) || !semver.valid(current) || !(allowOlder ? !semver.eq(target, current) : semver.gt(target, current)) || !isV2Version(target)) return false;
  return !isV2Version(current) || selectChannelRelease([{
    tag_name: `myco/v${target}`, prerelease: semver.prerelease(target) !== null, assets: [],
  }], channel, allowOlder ? {} : { currentVersion: current }) !== null;
}

export function explicitUpdateRefusal(target: string, current: string, channel: ReleaseChannel): string {
  if (!semver.valid(target) || !isV2Version(target) || isDevelopmentVersion(target)) return `version ${target} is not a Myco 2.x release; staying put`;
  if (semver.valid(current) && semver.eq(target, current)) return `version ${target} is already installed; staying put`;
  return `version ${target} is outside '${channel}'; staying put`;
}

/** The servers this machine's release may not run ahead of; none where the person goes ahead of them. */
export function updateBounds(home: string, aheadOfServer: boolean | undefined, now: number): ServedBound[] {
  return aheadOfServer ? [] : servedBounds(home, readRunnerUpdateState(home).servers, now);
}

/** What a person who runs `myco update`, or its check, is told of a release a server holds back. */
export function heldUpdateWords(home: string, { version, by }: HeldRelease): string {
  return `${heldReleaseWords(home, version, by)} Then run myco update again.`;
}

/** The release to install, the one named or else the newest that may be. A server holds back only a release that is out and that this machine could take. */
export async function resolveUpdateRelease(target: string | null, channel: ReleaseChannel, deps: BinaryUpdateDeps, bounds: readonly ServedBound[]): Promise<ReleaseRefs> {
  const currentVersion = deps.currentVersion ?? getPluginVersion();
  const fetchReleases = deps.fetchReleases ?? (enough => fetchMycoReleases(updateBudget(deps).fetch, enough));
  if (target !== null) {
    const triple = (deps.targetTriple ?? resolveTargetTriple)();
    // Whether the version is out for this machine at all. That it is on another channel is said apart, by `explicitUpdateRefusal`.
    const named = (found: GitHubRelease[]) => found.filter(each => each.tag_name === `myco/v${target}`);
    const release = pickRelease(named(await fetchReleases(found => named(found).length > 0)), 'alpha', { asset: assetName(triple) });
    const refs = release === null ? null : resolveAssetRefs(release, triple);
    const held = refs !== null && admitsUpdate(target, currentVersion, channel, true) ? heldRelease(target, currentVersion, bounds) : undefined;
    return held === undefined ? { refs } : { refs: null, held };
  }
  if (deps.resolveRefs !== undefined) return { refs: await deps.resolveRefs(channel) };
  return resolveMycoBinaryUpdateRefs(channel, { fetchReleases, targetTriple: deps.targetTriple ?? resolveTargetTriple }, currentVersion, bounds);
}

const detail = (error: unknown): string => error instanceof Error ? error.message : String(error);

type BinaryFileOps = NonNullable<BinaryUpdateDeps['fs']>;

function renameBinary(source: string, destination: string, fileOps: BinaryFileOps): void {
  try { fileOps.renameSync(source, destination); }
  catch (error) { throw new Error(`rename ${source} to ${destination}: ${detail(error)}`); }
}

function keepPrevious(binary: string, previous: string, staging: string, platform: NodeJS.Platform, fileOps: BinaryFileOps): string | undefined {
  if (platform !== 'win32') {
    const next = path.join(staging, 'myco.prev');
    try { fileOps.linkSync(binary, next); }
    catch (error) { throw new Error(`link ${binary} to ${next}: ${detail(error)}`); }
    renameBinary(next, previous, fileOps);
    return undefined;
  }
  const retired = fs.existsSync(previous) ? path.join(path.dirname(binary), `${RETIRED_BINARY_PREFIX}${randomUUID()}.exe`) : undefined;
  if (retired !== undefined) renameBinary(previous, retired, fileOps);
  try { renameBinary(binary, previous, fileOps); }
  catch (error) {
    try { if (retired !== undefined) renameBinary(retired, previous, fileOps); }
    catch (restoreError) { throw new Error(`${detail(error)}; restore earlier backup failed: ${detail(restoreError)}`); }
    throw error;
  }
  return retired;
}

function removeLeftover(file: string, fileOps: BinaryFileOps, report: UpdateReport, recursive = false): void {
  try { fileOps.rmSync(file, { recursive, force: true }); }
  catch (error) { report.retainedPrevious.push({ path: file, reason: `remove ${file}: ${detail(error)}` }); }
}

function retirePrevious(retired: (string | undefined)[], fileOps: BinaryFileOps, report: UpdateReport): void {
  for (const file of retired) if (file !== undefined) removeLeftover(file, fileOps, report);
}

async function verifyVersion(binary: string, target: string, probe: (binary: string) => string | Promise<string>): Promise<void> {
  try {
    const version = await probe(binary);
    if (version !== target) throw new ExecutableVerificationError(`expected ${target}, received ${version}`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== undefined && code !== 'ETIMEDOUT') throw error;
    throw new ExecutableVerificationError(`check ${binary} --version: ${detail(error)}`);
  }
}

function sweepLeftovers(binary: string, fileOps: BinaryFileOps, report: UpdateReport): void {
  const directory = path.dirname(binary);
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!(entry.isDirectory() && entry.name.startsWith(UPDATE_DIRECTORY_PREFIX)) && !(entry.isFile() && entry.name.startsWith(RETIRED_BINARY_PREFIX))) continue;
    const file = path.join(directory, entry.name);
    removeLeftover(file, fileOps, report, entry.isDirectory());
  }
}

export type BinaryUpdateOptions = { skipBinary?: boolean; targetVersion?: string | null; channel?: ReleaseChannel;
  /** On a machine that is also a runner: the person goes ahead of a server that cannot serve the release yet. */
  aheadOfServer?: true;
  source?: { checkout: string; commit: string } };
type UpdateReport = { warnings: string[]; retainedPrevious: RetainedPrevious[] };

function recordFailedVerification(home: string, platform: NodeJS.Platform, version: string, localAppData: string | undefined, report: UpdateReport, writeFile?: typeof atomicWriteFileSync): void {
  try { markAdoptFailed(home, platform, version, localAppData, writeFile); }
  catch (error) { report.warnings.push(`Could not record the failed version ${version}: ${detail(error)}`); }
}

/** The installation's lease: the automatic check leaves it to another update, and a person's update waits its turn and says so. */
async function takeInstallation(caller: 'manual' | 'automatic', home: string, remaining: () => number,
  { limitMs = PERSON_WAITS_MS, everyMs = 500, say = console.log }: NonNullable<BinaryUpdateDeps['turn']> = {}): Promise<ReturnType<typeof acquireInstallationLease>> {
  const until = performance.now() + (caller === 'manual' ? limitMs : 0);
  for (let said = false; ; said = true) {
    const lease = acquireInstallationLease(home, { wait: true, timeoutMs: () => Math.min(BINARY_UPDATE_WAIT_MS, remaining()), command: 'myco update binary' });
    if (lease.acquired || performance.now() >= until) return lease;
    if (!said) say('Another Myco update is running on this machine. This goes on when it ends.');
    await sleep(everyMs);
  }
}

async function performBinaryUpdate(
  caller: 'manual' | 'automatic',
  options: BinaryUpdateOptions,
  deps: BinaryUpdateDeps,
  report: UpdateReport,
): Promise<BinaryUpdateOutcome> {
  const budget = updateBudget(deps);
  const home = deps.home ?? resolveMycoHome();
  const platform = deps.platform ?? process.platform;
  const localAppData = deps.localAppData ?? process.env.LOCALAPPDATA;
  const runningVersion = deps.currentVersion ?? getPluginVersion();
  if (caller === 'automatic' && isDevelopmentVersion(runningVersion)) return { kind: 'skipped', reason: SOURCE_BUILD_REASON };
  if (caller === 'automatic' && !automaticUpdatesEnabled(home)) return { kind: 'skipped', reason: 'automatic updates are turned off' };
  if (options.skipBinary) return { kind: 'skipped', reason: '--skip-binary requested' };
  if (options.source && caller !== 'manual') return { kind: 'skipped', reason: SOURCE_BUILD_REASON };
  if (caller === 'automatic' && !isDefaultMycoHome(home)) return { kind: 'skipped', reason: 'this is not the default Myco home' };
  let lease: ReturnType<typeof acquireInstallationLease> | undefined;
  try {
    if (options.source) validateSourceIntent(options.source.checkout, options.source.commit, runningVersion);
    lease = await takeInstallation(caller, home, budget.remaining, deps.turn);
    if (!lease.acquired) return { kind: caller === 'manual' ? 'failed' : 'skipped', reason: 'an update is running' };
    const runnerState = readRunnerUpdateState(home);
    if (runnerState.transaction !== undefined || runnerHandoffUnread(home, runnerState)) return {
      kind: caller === 'manual' ? 'failed' : 'skipped', reason: 'a runner binary handoff is pending',
    };
    const damage = caller === 'manual' ? takeRunnerRecordDamage(home) : undefined;
    if (damage !== undefined) report.warnings.push(damage);
    const binary = binaryUpdatePath(home, deps);
    const fileOps = deps.fs ?? fs;
    const previous = path.join(path.dirname(binary), platform === 'win32' ? 'myco.prev.exe' : 'myco.prev');
    recoverInterruptedBinaryPublication(home, binary, platform, { fs: fileOps, onRetained: (file, reason) => report.retainedPrevious.push({ path: file, reason }) });
    sweepLeftovers(binary, fileOps, report);
    const pin = readLayeredPin({ kind: 'walk-up', from: deps.cwd ?? process.cwd() }, { mycoHome: home, platform });
    if (pin !== null && canonicalHomePath(pin.pin) !== canonicalHomePath(binary)) return { kind: 'skipped', reason: `runtime pin selects another binary: ${pin.pin}` };
    const probe = async (binary: string): Promise<string> => {
      budget.remaining();
      try { return await (deps.probeVersion ?? (file => readBinaryVersion(file, Math.min(BINARY_VERSION_TIMEOUT_MS, budget.remaining()))))(binary); }
      finally { budget.remaining(); }
    };
    if (options.source) assertSourceAdoptionAllowed(home, binary);
    const current = fs.existsSync(binary) ? await probe(binary) : runningVersion;
    if (caller === 'automatic' && (isDevelopmentVersion(current) || readInstallMarker(home, true)?.source === 'checkout')) return { kind: 'skipped', reason: SOURCE_BUILD_REASON };
    if (!semver.valid(current)) throw new Error(`installed binary reported an invalid version: ${current}`);
    const followed = effectiveUpdateChannel(home), channel = options.channel ?? followed;
    const target = options.targetVersion ?? null;
    const { refs, held }: ReleaseRefs = options.source ? { refs: { targetVersion: runningVersion, assetUrl: '', sha256sumsUrl: '', assetName: '' } }
      : await resolveUpdateRelease(target, channel, { ...deps, fetchReleases: deps.fetchReleases ?? (enough => fetchMycoReleases(budget.fetch, enough)), currentVersion: current }, updateBounds(home, options.aheadOfServer, (deps.now ?? Date.now)()));
    if (!options.source && !options.aheadOfServer && target === null) recordUpdateCheck(home, channel, current, refs?.targetVersion ?? current);
    if (held !== undefined) return caller === 'manual' ? { kind: 'failed', reason: heldUpdateWords(home, held), held: true } : { kind: 'skipped', reason: heldUpdateWords(home, held) };
    if (refs === null) return target !== null
      ? { kind: 'failed', reason: `no release found for version ${target}` }
      : { kind: 'already-current', version: current, reason: 'no newer eligible release' };
    if (!options.source && !admitsUpdate(refs.targetVersion, current, channel, caller === 'manual' && target !== null)) return {
      kind: 'already-current', version: current, reason: target === null
        ? refs.targetVersion === current ? 'the newest eligible release' : `channel target ${refs.targetVersion} is older or outside '${channel}'; staying put`
        : explicitUpdateRefusal(refs.targetVersion, current, channel),
    };
    const failedBefore = hasAdoptFailed(home, platform, refs.targetVersion, localAppData);
    const named = caller === 'manual' && (target !== null || options.source !== undefined);
    const rolledBack = named ? undefined : runnerVersionBlock(runnerState, refs.targetVersion, (deps.now ?? Date.now)());
    if (rolledBack !== undefined) return { kind: 'skipped', reason: `this machine's runner went back from version ${refs.targetVersion}: ${rolledBack.reason}; install it anyway with myco update ${refs.targetVersion}` };
    if (failedBefore && !named) return { kind: 'skipped', reason: `version ${refs.targetVersion} failed an earlier update; retry with myco update ${refs.targetVersion}` };
    if (caller === 'automatic' && budget.remaining() < AUTOMATIC_DOWNLOAD_MIN_BUDGET_MS) return { kind: 'skipped', reason: 'not enough time remains to download an update' };
    budget.remaining();
    const staged = options.source ? { version: runningVersion, versionDir: '' } : await (deps.stageBinary ?? stageBinary)({ refs, home, platform, localAppData }, deps.stageDeps ?? { ...createBinaryUpdateDeps({ fetch: budget.fetch }), ready: file => readyExecutable(file, platform, budget.run) });
    budget.remaining();
    if ('error' in staged) {
      if (staged.verificationFailed) recordFailedVerification(home, platform, refs.targetVersion, localAppData, report, deps.failureRecordWriter);
      return { kind: 'failed', reason: staged.error };
    }
    budget.remaining();
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    const staging = fs.mkdtempSync(path.join(path.dirname(binary), UPDATE_DIRECTORY_PREFIX));
    const candidate = path.join(staging, path.basename(binary));
    try {
      try {
        (deps.placeBinary ?? placeExecutable)(options.source ? (deps.sourceBinary ?? process.execPath) : path.join(staged.versionDir, platform === 'win32' ? 'myco.exe' : 'myco'), candidate, {
          platform, ready: file => readyExecutable(file, platform, budget.run),
        });
        await verifyVersion(candidate, refs.targetVersion, probe);
      } catch (error) {
        if (error instanceof ExecutableVerificationError) recordFailedVerification(home, platform, refs.targetVersion, localAppData, report, deps.failureRecordWriter);
        return { kind: 'failed', reason: `prepare ${options.source ? 'source build' : 'downloaded version'}: ${detail(error)}` };
      }
      budget.remaining();
      const follows = effectiveUpdateChannel(home);
      if (options.channel === undefined && !options.source && follows !== followed) return { kind: caller === 'manual' ? 'failed' : 'skipped',
        reason: `the release channel changed to ${follows} during the download, so ${refs.targetVersion} from ${followed} was not installed. Next: myco update` };
      const publication = beginBinaryPublication(home, binary, previous);
      const hadLive = fs.existsSync(binary);
      const retired = hadLive ? keepPrevious(binary, previous, staging, platform, fileOps) : undefined;
      let swapped = false;
      let operation = `rename ${candidate} to ${binary}`;
      try {
        syncDirectoryForDurability(path.dirname(binary));
        fileOps.renameSync(candidate, binary);
        swapped = true;
        syncDirectoryForDurability(path.dirname(binary));
        operation = `verify installed version at ${binary}`;
        await verifyVersion(binary, refs.targetVersion, probe);
        operation = 'publish installed provenance';
        publishAdoptedMarker(home, binary, refs.targetVersion, options.source ? { kind: 'checkout', ...options.source } : { kind: 'release' }, publication.marker, deps.markerPublisher);
      } catch (error) {
        const verificationFailed = error instanceof ExecutableVerificationError;
        let failedLive: string | undefined;
        let restoreOperation = '';
        try {
          if (platform === 'win32' && swapped) {
            const retiredFailed = path.join(path.dirname(binary), `${RETIRED_BINARY_PREFIX}${randomUUID()}.exe`);
            restoreOperation = `rename failed executable ${binary} to ${retiredFailed}`;
            fileOps.renameSync(binary, retiredFailed);
            failedLive = retiredFailed;
          }
          if (hadLive) {
            restoreOperation = `rename ${previous} to ${binary}`;
            fileOps.renameSync(previous, binary);
          } else if (platform !== 'win32') {
            restoreOperation = `remove failed executable ${binary}`;
            fileOps.rmSync(binary, { force: true });
          }
        } catch (restoreError) {
          if (verificationFailed) recordFailedVerification(home, platform, refs.targetVersion, localAppData, report, deps.failureRecordWriter);
          for (const file of [retired, failedLive]) if (file !== undefined) report.retainedPrevious.push({ path: file, reason: 'kept after failed recovery' });
          const recovery = fs.existsSync(binary) ? '' : ` No ${path.basename(binary)} is at ${binary}. Recovery: move "${previous}" "${binary}".`;
          return { kind: 'failed', reason: `${operation} failed (${detail(error)}); ${restoreOperation} failed (${detail(restoreError)}).${recovery}` };
        }
        syncDirectoryForDurability(path.dirname(binary));
        restoreInstallMarker(home, publication.marker);
        finishBinaryPublication(home);
        if (verificationFailed) recordFailedVerification(home, platform, refs.targetVersion, localAppData, report, deps.failureRecordWriter);
        const reason = `${operation} failed: ${detail(error)}`;
        retirePrevious([retired, failedLive], fileOps, report);
        return hadLive && verificationFailed ? { kind: 'rolled-back', version: current, reason }
          : { kind: 'failed', reason };
      }
      finishBinaryPublication(home);
      try { clearAdoptFailed(home, platform, refs.targetVersion, localAppData, deps.failureRecordWriter); }
      catch (error) { report.warnings.push(`Updated to ${refs.targetVersion}, but could not clear its failure records: ${detail(error)}`); }
      retirePrevious([retired], fileOps, report);
      pruneVersions(home, platform, 2, refs.targetVersion, hadLive ? current : undefined, localAppData);
      return { kind: 'adopted', version: refs.targetVersion, ...(hadLive ? { previousVersion: current } : {}) };
    } finally { removeLeftover(staging, fileOps, report, true); }
  } catch (error) {
    return { kind: 'failed', reason: detail(error) };
  } finally { if (lease?.acquired) lease.release(); }
}

/** Guards and verifies one binary replacement, releasing the lease before returning. */
export async function updateBinary(caller: 'manual' | 'automatic', options: BinaryUpdateOptions = {}, deps: BinaryUpdateDeps = {}): Promise<BinaryUpdateOutcome> {
  const report: UpdateReport = { warnings: [], retainedPrevious: [] };
  const outcome = await performBinaryUpdate(caller, options, deps, report);
  return { ...outcome, ...(report.retainedPrevious.length > 0 ? { retainedPrevious: report.retainedPrevious } : {}), ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}) };
}
