/** Detached runner update handoff and authenticated-contact health rollback. */
import { isMemberHome } from '../member/home-role.js';
import path from 'node:path';
import { placeExecutable } from '../install/place-binary.js';
import { acquireInstallationLease, recoverInterruptedBinaryPublication, assertSourceAdoptionAllowed, publishAdoptedMarker, restoreInstallMarker, pendingBinaryPublication } from '../install/adoption.js';
import { versionBinaryPath } from '../install/managed-binary.js';
import { pruneVersions } from '../upgrade/apply-binary.js';
import { ServiceUnread, startService, serviceReportedStopped, statusOfService, stopService, type ServiceOutcome, type ServiceSpec, type WindowsTaskBackup, type WindowsTaskRestart, type ServiceRunner } from '../server/service.js';
import { probeRunnerLocalCandidate, assertRunnerLocalCandidate, finishRunnerUpdate, runnerUpdateHealthReady, startedBeforeThisBoot, startMoment, cleanupRunnerUpdateGuardian, readRunnerUpdateState, runnerCurrentReleaseProbe, runnerUpdateStatePath, strictRunnerReleaseProbe, withRunnerUpdateState, UPDATE_HELPER_LOCK, type RunnerUpdateState, type RunnerUpdateTransaction } from './update.js';
import { updatePhase } from './update-phases.js';
import { LifecycleLock } from '../utils/lifecycle-lock.js';
import { presenceOf } from '../utils/process-presence.js';
import type { ProcessPresence } from '@goondocks/myco-shared/vocabulary';

export const HELPER_INSTALLATION_WAIT_MS = 15_000;
const OLD_EXIT_WAIT_MS = 60_000;
const HEALTH_WAIT_MS = 90_000;
const POLL_MS = 500;
const SERVICE_ASKS = 5;

class AdoptionRefusal extends Error {}
class HealthRollback extends Error {}
class HandoffCanceled extends Error {}

export interface RunnerUpdateHelperDeps {
  log?: (line: string) => void;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  presence?: (pid: number) => ProcessPresence;
  runner?: ServiceRunner;
  stop?: (spec: ServiceSpec, platform: NodeJS.Platform) => void;
  start?: (spec: ServiceSpec, platform: NodeJS.Platform) => ServiceOutcome;
  stopped?: (spec: ServiceSpec, platform: NodeJS.Platform) => boolean;
  place?: typeof placeExecutable;
  probe?: typeof strictRunnerReleaseProbe;
  prune?: typeof pruneVersions;
  removeGuardian?: (spec: ServiceSpec, platform: NodeJS.Platform) => void;
}
const defaultWait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Called only by the hidden CLI verb under the update guardian service. */
export async function runRunnerUpdateHelper(file: string, deps: RunnerUpdateHelperDeps = {}): Promise<void> {
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? defaultWait;
  /**
   * `cannot_tell` is never an exit. Before the handoff it is waited out and then refused with the installed binary
   * unchanged; in probation it rolls nothing back, and the service state and authenticated contact decide.
   */
  const presence = deps.presence ?? presenceOf;
  /** A step the platform left unread has changed nothing, so it is asked again before it counts as a failure. */
  const answered = async <T>(step: () => T): Promise<T> => {
    for (let asked = 1; ; asked++) {
      try { return step(); }
      catch (error) { if (!(error instanceof ServiceUnread) || asked === SERVICE_ASKS) throw error; }
      await wait(POLL_MS);
    }
  };
  const stop = (spec: ServiceSpec, platform: NodeJS.Platform, saveTask?: (backup: WindowsTaskBackup) => void) =>
    answered(() => deps.stop ? deps.stop(spec, platform) : stopService(spec, { platform, runner: deps.runner, saveTask }));
  const start = (spec: ServiceSpec, platform: NodeJS.Platform, task?: WindowsTaskRestart) =>
    deps.start ? deps.start(spec, platform) : startService(spec, { platform, runner: deps.runner, task });
  /** Whether the service is stopped; null where the platform, asked again, still does not say. */
  const stopped = async (spec: ServiceSpec, platform: NodeJS.Platform): Promise<boolean | null> => {
    try {
      return await answered(() => {
        if (deps.stopped) return deps.stopped(spec, platform);
        const status = statusOfService(spec, { platform, runner: deps.runner });
        if (status.unread) throw new ServiceUnread(status.detail);
        return !status.running;
      });
    } catch (error) { if (error instanceof ServiceUnread) return null; throw error; }
  };
  /** Only the platform's own answer ends a trial; a read it did not answer is asked again. */
  const ended = deps.stopped ?? ((spec, platform) => serviceReportedStopped(spec, { platform, runner: deps.runner }));
  const place = deps.place ?? placeExecutable;
  const probe = deps.probe ?? strictRunnerReleaseProbe;
  const currentProbe = runnerCurrentReleaseProbe;
  const home = path.dirname(path.dirname(file));
  if (path.resolve(file) !== path.resolve(runnerUpdateStatePath(home))) throw new Error('Invalid runner update handoff path');
  const state = readRunnerUpdateState(home);
  const tx = state.transaction;
  /** This helper's update as the record last held it. A record damaged since names no update, and gets this one back. */
  let known = structuredClone(tx);
  const change = <T>(step: (next: RunnerUpdateState) => T): T => withRunnerUpdateState(home, next => {
    if (known !== undefined && next.transaction === undefined && next.metadataFailure?.lost) {
      next.transaction = structuredClone(known);
      next.guardian ??= state.guardian;
      delete next.metadataFailure.lost;
    }
    const result = step(next);
    if (known !== undefined && next.transaction?.id === known.id) known = structuredClone(next.transaction);
    return result;
  });
  const observe = (): RunnerUpdateTransaction | undefined => {
    const seen = readRunnerUpdateState(home);
    if (seen.transaction === undefined && seen.metadataFailure?.lost && known !== undefined) return change(next => next.transaction);
    if (known !== undefined && seen.transaction?.id === known.id) known = structuredClone(seen.transaction);
    return seen.transaction;
  };
  const finish: typeof finishRunnerUpdate = (...result) => { observe(); return finishRunnerUpdate(...result); };
  if (tx !== undefined && (tx.home !== home || !path.isAbsolute(tx.binaryPath)
    || tx.serviceSpec.binaryPath !== tx.binaryPath || (deps.presence === undefined && tx.ownerPid === process.pid))) throw new Error('Invalid runner update handoff');
  const held = LifecycleLock.acquire(path.join(home, 'runner', UPDATE_HELPER_LOCK), { command: 'myco runner update helper' });
  if (!held.acquired) return;
  try {
  let installation: { release(): void } | undefined;
  const releaseInstallation = (): void => { installation?.release(); installation = undefined; };
  const holdInstallation = async (keepRetrying = false): Promise<boolean> => {
    if (installation) return true;
    let warned = false;
    for (let elapsed = 0; ; elapsed += POLL_MS) {
      const heldInstallation = acquireInstallationLease(home, { command: 'myco runner update helper installation' });
      if (heldInstallation.acquired) { installation = heldInstallation; return true; }
      if (elapsed >= HELPER_INSTALLATION_WAIT_MS && !warned) {
        const phase = observe()?.phase;
        (deps.log ?? console.warn)(keepRetrying
          ? `Runner ${phase !== undefined && updatePhase(phase).program === 'replacing' ? 'rollback' : 'recovery'} is waiting for another Myco setup or update to finish. This helper will keep retrying until installation access is available.`
          : 'Runner replacement has not started because another Myco setup or update is busy. The installed binary is unchanged; retry the update after it finishes.');
        if (!keepRetrying) return false;
        warned = true;
      }
      if (observe()?.id !== tx?.id) throw new HandoffCanceled('runner update handoff was canceled');
      await wait(POLL_MS);
    }
  };
  try {
  const current = observe();
  if (current?.id !== tx?.id) throw new Error('Runner update handoff changed');
  const cleanup = (): void => {
    if ((tx?.platform ?? process.platform) === 'win32') return;
    const heldCleanup = acquireInstallationLease(home, { command: 'myco runner update cleanup', work: 'cleanup' });
    if (!heldCleanup.acquired) return;
    try { cleanupRunnerUpdateGuardian(home, tx?.platform ?? process.platform, deps); }
    finally { heldCleanup.release(); }
  };
  if (tx === undefined) { cleanup(); return; }
  if (current === undefined) throw new Error('Runner update handoff disappeared');
  const restart = (mode: WindowsTaskRestart['mode']) =>
    answered(() => start(tx.serviceSpec, tx.platform, tx.previousTask && { previous: tx.previousTask, mode }));
  /** Starts the original runner unless the platform says it is running: whoever handed over to this helper left it to start the runner again. */
  const resume = async (): Promise<void> => {
    if (await stopped(tx.serviceSpec, tx.platform) === false) return;
    const resumed = await restart('restore');
    // Not known to run, the update stays open: the runner, once it starts, or this helper at the next boot ends it.
    if (!resumed.running) throw new Error(resumed.detail ?? 'original runner service did not restart');
  };
  const previousPublication = path.join(path.dirname(tx.binaryPath), tx.platform === 'win32' ? 'myco.prev.exe' : 'myco.prev');
  const pending = pendingBinaryPublication(tx.home, tx.binaryPath, previousPublication);
  const { program } = updatePhase(current.phase);
  if (program === 'before' || program === 'replacing' || pending !== null) {
    if (!await holdInstallation(pending !== null || current.phase !== 'waiting')) {
      await resume();
      finish(tx, 'refused', 'Another Myco setup or update is busy; the installed binary was kept. Retry this update after it finishes.', now());
      cleanup();
      return;
    }
    recoverInterruptedBinaryPublication(tx.home, tx.binaryPath, tx.platform);
  }

  const target = tx.localCandidate?.binaryPath ?? versionBinaryPath(tx.home, tx.platform, tx.toVersion, tx.localAppData);
  const previous = versionBinaryPath(tx.home, tx.platform, tx.fromVersion, tx.localAppData);
  const placeRelease = (source: string, version: string, ready: typeof strictRunnerReleaseProbe, verifyState: () => void): void => place(source, tx.binaryPath, {
    platform: tx.platform,
    ready: file => {
      const result = tx.localCandidate && version === tx.toVersion
        ? probeRunnerLocalCandidate(tx.localCandidate, file, () => ready(file, version, tx.platform))
        : ready(file, version, tx.platform);
      if (result.runs) verifyState();
      return result;
    },
  });
  const assertPhase = (observed: RunnerUpdateTransaction | undefined, phase: RunnerUpdateTransaction['phase']): void => {
    if (observed?.id !== tx.id || observed.phase !== phase) throw new HandoffCanceled('runner update handoff was canceled');
    if (phase !== 'rollback' && observed.deadlineAt !== undefined && now() >= observed.deadlineAt) {
      throw new AdoptionRefusal('runner update handoff deadline elapsed');
    }
  };
  /** For use outside a change: inside one the record is read as that change holds it, since reading a damaged file repairs it under the lock the change has. */
  const active = (phase: RunnerUpdateTransaction['phase']): void => assertPhase(observe(), phase);
  const restore = async (reason: string, result: 'rolled_back' | 'failed'): Promise<void> => {
    if (!await holdInstallation(true)) return;
    if (tx.taskOnly) throw new Error('A Windows task change cannot replace a runner binary');
    await stop(tx.serviceSpec, tx.platform);
    // A platform that does not say never keeps a failed release in place.
    if (await stopped(tx.serviceSpec, tx.platform) === false) throw new Error('runner service did not stop for rollback');
    const ready = currentProbe(previous, tx.fromVersion, tx.platform);
    if (!ready.runs) throw new Error(`previous binary cannot run: ${ready.detail}`);
    change(next => {
      const rollingBack = (): void => assertPhase(next.transaction, 'rollback');
      rollingBack();
      placeRelease(previous, tx.fromVersion, currentProbe, rollingBack);
    });
    restoreInstallMarker(tx.home, tx.installMarker);
    const restored = await restart('restore');
    if (!restored.running) throw new Error(restored.detail ?? 'restored runner service did not start');
    finish(tx, result, reason, now());
    releaseInstallation();
    cleanup();
  };
  if (current.phase === 'placing') {
    change(next => {
      if (next.transaction?.id !== tx.id) throw new Error('Runner update handoff changed');
      next.transaction.phase = 'rollback';
      next.transaction.failureReason = 'runner binary publication was interrupted';
      next.transaction.rollbackResult = 'failed';
    });
    await restore('runner binary publication was interrupted', 'failed');
    return;
  }
  if (current.phase === 'rollback') {
    await restore(current.failureReason ?? 'runner update is rolling back', current.rollbackResult ?? 'rolled_back');
    return;
  }
  let adopted = current.phase !== 'waiting';
  if (adopted) releaseInstallation();
  let finished = false;
  try {
    if (current.phase === 'waiting') {
      const started = now();
      let owner = presence(tx.ownerPid);
      while (owner !== 'absent' && now() - started < OLD_EXIT_WAIT_MS) { active('waiting'); await wait(POLL_MS); owner = presence(tx.ownerPid); }
      switch (owner) {
        case 'present': throw new AdoptionRefusal('the previous runner did not exit');
        case 'cannot_tell': throw new AdoptionRefusal('whether the previous runner exited could not be read');
        case 'absent': break;
      }
      active('waiting');
      const live = currentProbe(tx.binaryPath, tx.fromVersion, tx.platform);
      if (!live.runs) throw new AdoptionRefusal('installed runner changed before handoff: ' + live.detail);
      try {
        if (tx.localCandidate) {
          assertSourceAdoptionAllowed(tx.home, tx.binaryPath);
          assertRunnerLocalCandidate(tx.localCandidate);
        }
      } catch (error) { throw new AdoptionRefusal(error instanceof Error ? error.message : String(error)); }
      const ready = probe(tx.taskOnly ? tx.binaryPath : target, tx.toVersion, tx.platform);
      if (!ready.runs) throw new AdoptionRefusal(ready.detail);
      active('waiting');
      await stop(tx.serviceSpec, tx.platform, backup => {
        change(next => {
          assertPhase(next.transaction, 'waiting');
          next.transaction!.previousTask ??= backup;
          tx.previousTask = next.transaction!.previousTask;
        });
      });
      switch (await stopped(tx.serviceSpec, tx.platform)) {
        case false: throw new Error('runner service did not stop');
        case null: throw new AdoptionRefusal('whether the runner service stopped could not be read');
        case true: break;
      }
      active('waiting');
      if (tx.taskOnly) {
        const outcome = await restart('upgrade');
        if (!outcome.running && (!outcome.unread || await stopped(tx.serviceSpec, tx.platform) === true)) throw new Error(outcome.detail ?? 'runner task did not restart');
        finish(tx, 'updated', undefined, now());
        return;
      }
      change(next => {
        assertPhase(next.transaction, 'waiting');
        next.transaction!.phase = 'placing';
      });
      try {
        change(next => {
          const placing = (): void => assertPhase(next.transaction, 'placing');
          placing();
          placeRelease(target, tx.toVersion, probe, placing);
          next.transaction!.phase = 'adopted';
          adopted = true;
          publishAdoptedMarker(tx.home, tx.binaryPath, tx.toVersion, tx.localCandidate
            ? { kind: 'checkout', checkout: tx.localCandidate.checkout, commit: tx.localCandidate.commit }
            : { kind: 'release' }, tx.installMarker);
        });
      }
      catch (error) {
        if (error instanceof HandoffCanceled || error instanceof AdoptionRefusal) throw error;
        throw new AdoptionRefusal(error instanceof Error ? error.message : String(error));
      }
      releaseInstallation();
      if (tx.installMarker.source === 'checkout' && !tx.localCandidate) console.log('Replacing this source build with the selected channel release.');
      active('adopted');
      change((next) => { if (next.transaction?.id === tx.id) Object.assign(next.transaction, { startAttempts: (next.transaction.startAttempts ?? 0) + 1, startedBoot: startMoment() }); });
      const startedService = await restart('upgrade');
      if (!startedService.running && !startedService.unread) throw new HealthRollback(startedService.detail ?? 'runner service did not start');
    } else if (startedBeforeThisBoot(current)) {
      // The computer restarted during the trial. What starts at its boot may not have come up yet, which is no fault of the release: the watch below gives it its time.
      if (ended(tx.serviceSpec, tx.platform)) await restart('upgrade').catch(error => (deps.log ?? console.warn)(`The runner could not be started yet: ${error instanceof Error ? error.message : String(error)}`));
    } else if (current.phase === 'adopted' && ((current.startAttempts ?? 0) > 0 ? ended(tx.serviceSpec, tx.platform) : await stopped(tx.serviceSpec, tx.platform) !== false)) {
      if ((current.startAttempts ?? 0) > 0) throw new HealthRollback('updated runner stopped before authenticated contact');
      active('adopted');
      change((next) => { if (next.transaction?.id === tx.id) Object.assign(next.transaction, { startAttempts: 1, startedBoot: startMoment() }); });
      const restarted = await restart('upgrade');
      if (!restarted.running && !restarted.unread) throw new HealthRollback(restarted.detail ?? 'updated runner service did not restart');
    }
    let healthStart = now(), comingUp = false;
    for (;;) {
      const observed = observe();
      if (observed?.id !== tx.id) throw new Error('runner update handoff changed during health watch');
      if (observed.healthRefusal) throw new HealthRollback(observed.withoutWork?.reason ?? `updated runner contact was refused: ${observed.healthRefusal}`);
      if (startedBeforeThisBoot(observed)) {
        if (now() - healthStart >= HEALTH_WAIT_MS) throw new HealthRollback('updated runner did not start after the computer restarted');
        comingUp = true;
        releaseInstallation();
        await wait(POLL_MS);
        continue;
      }
      if (comingUp) { comingUp = false; healthStart = now(); }
      if (observed.startedPid !== undefined && presence(observed.startedPid) === 'absent') throw new HealthRollback('updated runner exited during health probation');
      if (ended(tx.serviceSpec, tx.platform)) throw new HealthRollback('updated runner service stopped during health probation');
      if (runnerUpdateHealthReady(observed, now()) && finish(tx, 'updated', undefined, now())) {
        finished = true;
        // The first helper an agent's hook starts from this build sets that home's agents up again.
        console.log(isMemberHome(tx.home)
          ? 'Agents refreshed: not yet. Agents this home set up refresh by themselves the next time one runs this version.'
          : 'Agents refreshed: no (this home is not a member machine).');
        cleanup();
        return;
      }
      if (observed.phase !== 'probation' && now() - healthStart >= HEALTH_WAIT_MS) throw new Error('updated runner did not make authenticated contact');
      releaseInstallation();
      await wait(POLL_MS);
    }
  } catch (error) {
    if (finished) throw error;
    if (error instanceof HandoffCanceled || observe()?.id !== tx.id) {
      if (!adopted) await resume();
      return;
    }
    const reason = error instanceof Error ? error.message : String(error);
    if (!adopted) {
      await resume();
      finish(tx, error instanceof AdoptionRefusal ? 'refused' : 'failed', reason, now());
      finished = true;
      releaseInstallation();
      cleanup();
      return;
    }
    const result = error instanceof HealthRollback ? 'rolled_back' : 'failed';
    change((next) => {
      if (next.transaction?.id !== tx.id) throw new Error('runner update handoff changed before rollback');
      next.transaction.phase = 'rollback';
      next.transaction.failureReason = reason;
      next.transaction.rollbackResult = result;
    });
    await restore(reason, result);
  }
  } finally { releaseInstallation(); }
  } finally { held.lock.release(); }
}
