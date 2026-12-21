import { selectLocalProgram } from './local-program.js';
import { admitNativeUpgrade, stampedSchemaVersion } from '@goondocks/myco-server/native';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { assertRecordServable, peekLocalPaths, readLocalRecord, updateLocalDeployment } from './local.js';
import { localServiceSpec, startLocalService, waitForLocalStop, type LocalPrepareDeps } from './local-lifecycle.js';
import { serverProgramPath } from '../paths/server-program.js';
import { defaultSpec, pauseForServerUpdate, completeServerTaskUpdate, interruptedServerTask, sameTaskProgram, assertServiceTargetHome, statusOfService, stopService, servicePaths, UNIT_NOT_HELD, type WindowsTaskBackup, type WindowsTaskRestart } from './service.js';
import { LocalVolume } from './local-volume.js';

function admitUpdate(databasePath: string, deps: LocalPrepareDeps): number {
  const before = stampedSchemaVersion(databasePath, deps.native);
  if (!Number.isSafeInteger(before) || before < 0 || before > SERVER_SCHEMA_VERSION) {
    throw new Error(`native update refused before stopping: schema ${before} cannot be updated by this binary (schema ${SERVER_SCHEMA_VERSION}); update Myco first, then run myco server update --target local`);
  }
  admitNativeUpgrade(databasePath, before, { native: deps.native, report: deps.log ?? console.warn });
  return before;
}

export class LocalUpdateStopped extends Error {
  constructor(readonly phase: 'before-stop' | 'restored' | 'recovery', cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export interface LocalChange {
  release: string;
  program: string;
  restart: boolean;
  predecessor?: string;
  beforeSchema?: number;
  beforeStop: (schema: number) => void;
}

/** Admit while serving, migrate while stopped, and restore only a schema the previous service can serve. */
export async function updateLocalService(home: string, deps: LocalPrepareDeps, change?: LocalChange): Promise<number> {
  try { return await replaceService(home, deps, change); }
  catch (error) {
    if (error instanceof LocalUpdateStopped || !change) throw error;
    throw new LocalUpdateStopped('before-stop', error);
  }
}

async function replaceService(home: string, deps: LocalPrepareDeps, change?: LocalChange) {
  const spec = localServiceSpec(home, deps);
  assertServiceTargetHome(spec, deps.service);
  const paths = peekLocalPaths(home);
  const record = readLocalRecord(paths);
  assertRecordServable(record);
  const url = `http://127.0.0.1:${record.port}`;
  let previous: WindowsTaskBackup | undefined;
  const next = change ? defaultSpec(change.program, spec.home, deps.service?.platform, home) : spec;
  const restart = async (mode: WindowsTaskRestart['mode']) => {
    if (change) {
      const restore = mode === 'restore';
      const release = restore ? change.predecessor ?? null : change.release;
      const program = release ? serverProgramPath(home, 'local', release) : deps.binaryPath ?? process.execPath;
      if (restore) selectLocalProgram(home, release);
      return startLocalService(defaultSpec(program, spec.home, deps.service?.platform, home), url, deps, restore ? 'replace' : 'start');
    }
    return startLocalService(spec, url, deps, 'start', previous && { previous, mode });
  };
  let before: number | undefined;
  const sameProgram = () => previous !== undefined && sameTaskProgram(next, previous);
  let restore = false;
  let stopped = false;
  let applied: number;
  try {
    applied = await new LocalVolume(paths).updating(
      () => admitUpdate(paths.databasePath, deps), async (accepted) => {
        before = change?.beforeSchema ?? accepted;
        const service = statusOfService(spec, { ...deps.service, inspectMissing: true });
        if (service.installed && service.detail && !service.loaded && !service.running && service.detail !== UNIT_NOT_HELD) {
          throw new Error(service.detail);
        }
        const registered = service.loaded || service.running;
        if (!change && !registered && (deps.service?.platform ?? process.platform) === 'win32') previous = interruptedServerTask(spec, deps.service);
        restore = registered || previous !== undefined || !!change && (change.restart || service.installed);
        if (restore) {
          change?.beforeStop(before);
          if (change) {
            pauseForServerUpdate(next, { ...deps.service, published: () => {
              stopped = true;
              selectLocalProgram(home, change.release);
            } });
          } else if (registered) {
            stopped = true;
            stopService(spec, { ...deps.service, saveTask: task => { previous = task; } });
          }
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
      const failure = new AggregateError([cause, recovery], `native update failed (${reason}); serving could not be restored: ${recovery instanceof Error ? recovery.message : String(recovery)}`);
      throw change ? new LocalUpdateStopped('recovery', failure) : failure;
    }
    const failure = new Error(`native update failed (${reason}); the previous service is answering again. Run myco server update --target local after resolving the failure`, { cause });
    throw change ? new LocalUpdateStopped('restored', failure) : failure;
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
      const failure = new Error(`native schema updated to ${SERVER_SCHEMA_VERSION}; the service did not answer: ${cause instanceof Error ? cause.message : String(cause)}. Check ${servicePaths(spec, deps.service?.platform).errLog}; run myco server status --target local, then myco server install --target local`, { cause });
      throw change ? new LocalUpdateStopped('recovery', failure) : failure;
    }
    if (previous || (change && (deps.service?.platform ?? process.platform) === 'win32')) {
      try { completeServerTaskUpdate(next, deps.service); }
      catch (error) { throw new LocalUpdateStopped('recovery', error); }
    }
    deps.log?.('Deployment running again.');
  }
  return applied;
}
