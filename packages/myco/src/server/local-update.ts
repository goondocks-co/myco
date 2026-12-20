import { admitNativeUpgrade, stampedSchemaVersion } from '@goondocks/myco-server/native';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { assertRecordServable, peekLocalPaths, readLocalRecord, updateLocalDeployment } from './local.js';
import { localServiceSpec, startLocalService, waitForLocalStop, type LocalPrepareDeps } from './local-lifecycle.js';
import { completeServerTaskUpdate, interruptedServerTask, sameTaskProgram, assertServiceTargetHome, statusOfService, stopService, servicePaths, UNIT_NOT_HELD, type WindowsTaskBackup, type WindowsTaskRestart } from './service.js';
import { LocalVolume } from './local-volume.js';

function admitUpdate(databasePath: string, deps: LocalPrepareDeps): number {
  const before = stampedSchemaVersion(databasePath, deps.native);
  if (!Number.isSafeInteger(before) || before < 0 || before > SERVER_SCHEMA_VERSION) {
    throw new Error(`native update refused before stopping: schema ${before} cannot be updated by this binary (schema ${SERVER_SCHEMA_VERSION}); update Myco first, then run myco server update --target local`);
  }
  admitNativeUpgrade(databasePath, before, { native: deps.native, report: deps.log ?? console.warn });
  return before;
}

/** Admit while serving, migrate while stopped, and restore only a schema the previous service can serve. */
export async function updateLocalService(home: string, deps: LocalPrepareDeps): Promise<number> {
  const spec = localServiceSpec(home, deps);
  assertServiceTargetHome(spec, deps.service);
  const paths = peekLocalPaths(home);
  const record = readLocalRecord(paths);
  assertRecordServable(record);
  const url = `http://127.0.0.1:${record.port}`;
  let previous: WindowsTaskBackup | undefined;
  const restart = (mode: WindowsTaskRestart['mode']) =>
    startLocalService(spec, url, deps, 'start', previous && { previous, mode });
  let before: number | undefined;
  const sameProgram = () => previous !== undefined && sameTaskProgram(spec, previous);
  let restore = false;
  let stopped = false;
  let applied: number;
  try {
    applied = await new LocalVolume(paths).updating(
      () => admitUpdate(paths.databasePath, deps), async (accepted) => {
        before = accepted;
        const service = statusOfService(spec, { ...deps.service, inspectMissing: true });
        if (service.installed && service.detail && !service.loaded && !service.running && service.detail !== UNIT_NOT_HELD) {
          throw new Error(service.detail);
        }
        const registered = service.loaded || service.running;
        if (!registered && (deps.service?.platform ?? process.platform) === 'win32') previous = interruptedServerTask(spec, deps.service);
        restore = registered || previous !== undefined;
        if (restore) {
          stopped = true;
          if (registered) stopService(spec, { ...deps.service, saveTask: task => { previous = task; } });
          await waitForLocalStop(home, deps);
        }
        return updateLocalDeployment(deps.native, paths);
    });
  } catch (cause) {
    if (!stopped) throw cause;
    const reason = cause instanceof Error ? cause.message : String(cause);
    try {
      const reached = sameProgram() ? before : stampedSchemaVersion(paths.databasePath, deps.native);
      if (reached !== before) throw new Error(`schema advanced from ${before} to ${reached}; the previous service cannot safely serve it. Run myco server update --target local with a compatible binary, or myco server restore --target local --from <artifact> --secrets-from <file> --source-retired --yes under a fresh MYCO_HOME`);
      await restart('restore');
    } catch (recovery) {
      throw new AggregateError([cause, recovery], `native update failed (${reason}); serving could not be restored: ${recovery instanceof Error ? recovery.message : String(recovery)}`);
    }
    throw new Error(`native update failed (${reason}); the previous service is answering again. Run myco server update --target local after resolving the failure`, { cause });
  }
  if (restore) {
    try { await restart('upgrade'); }
    catch (cause) {
      if (previous && (sameProgram() || stampedSchemaVersion(paths.databasePath, deps.native) === before)) {
        try {
          stopService(spec, deps.service);
          await waitForLocalStop(home, deps);
          await restart('restore');
        } catch (recovery) {
          throw new AggregateError([cause, recovery], 'Windows service update failed (' + String(cause) + '); restoring the previous task failed: ' + String(recovery));
        }
        throw new Error('Windows service update failed; the previous task is answering again: ' + String(cause), { cause });
      }
      throw new Error(`native schema updated to ${SERVER_SCHEMA_VERSION}; the service did not answer: ${cause instanceof Error ? cause.message : String(cause)}. Check ${servicePaths(spec, deps.service?.platform).errLog}; run myco server status --target local, then myco server install --target local`, { cause });
    }
    if (previous) completeServerTaskUpdate(spec, deps.service);
    deps.log?.('Deployment running again.');
  }
  return applied;
}
