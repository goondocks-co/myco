import fs from 'node:fs';
import { servingRelease } from '@goondocks/myco-shared/server-update';
import { getPluginVersion } from '../version.js';
import { ensureLocalProgram, inspectLocalProgram, selectLocalProgram } from './local-program.js';
import { admitNativeUpgrade, stampedSchemaVersion } from '@goondocks/myco-server/native';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { assertRecordServable, peekLocalPaths, readLocalRecord, updateLocalDeployment } from './local.js';
import { localServiceSpec, startLocalService, waitForLocalStop, type LocalPrepareDeps } from './local-lifecycle.js';
import { serverProgramPath } from '../paths/server-program.js';
import { defaultSpec, pauseForServerUpdate, completeServerTaskUpdate, assertServiceTargetHome, statusOfService, UNIT_NOT_HELD } from './service.js';
import { LocalVolume } from './local-volume.js';

function admitUpdate(databasePath: string, deps: LocalPrepareDeps): number {
  const before = stampedSchemaVersion(databasePath, deps.native);
  if (!Number.isSafeInteger(before) || before < 0 || before > SERVER_SCHEMA_VERSION) {
    throw new Error(`native update refused before stopping: schema ${before} cannot be updated by this binary (schema ${SERVER_SCHEMA_VERSION}); run myco server update --target local when a compatible release is published`);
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

const forward = 'When a fixed release is published, run myco server update --target local.';

/** Admit while serving, migrate while stopped, and restore only a schema the previous service can serve. */
export async function updateLocalService(home: string, deps: LocalPrepareDeps, change?: LocalChange, { check, accepted }: { check?: () => void; accepted?: boolean } = {}) {
  const spec = localServiceSpec(home, deps);
  assertServiceTargetHome(spec, deps.service);
  const paths = peekLocalPaths(home);
  const record = readLocalRecord(paths);
  assertRecordServable(record);
  const url = `http://127.0.0.1:${record.port}`;
  const pin = inspectLocalProgram(home);
  const previous = change?.predecessor;
  const serviceSpec = (binary: string) => defaultSpec(binary, spec.home, deps.service?.platform, home);
  let before: number | undefined;
  let published: string | undefined;
  let applied: number;
  let next: ReturnType<typeof defaultSpec> | undefined;
  try {
    applied = await new LocalVolume(paths).updating(async () => {
      const schema = admitUpdate(paths.databasePath, deps);
      const service = statusOfService(spec, { ...deps.service, inspectMissing: true });
      if (service.installed && service.detail && !service.loaded && !service.running && service.detail !== UNIT_NOT_HELD) {
        throw new Error(service.detail);
      }
      const managed = change || accepted || pin || service.installed || service.loaded || service.running;
      const release = managed && (change?.release ?? servingRelease(getPluginVersion()));
      check?.();
      return { release, schema };
    }, async ({ release, schema }) => {
      if (release) {
        next = change ? serviceSpec(change.program) : ensureLocalProgram(spec, deps.service, deps.binaryPath ?? process.execPath, release).spec;
        before = change?.beforeSchema ?? schema;
        change?.beforeStop(before);
        pauseForServerUpdate(next, { ...deps.service, published: () => {
          published = release;
          selectLocalProgram(home, release);
        } });
        await waitForLocalStop(home, deps);
      }
      return updateLocalDeployment(deps.native, paths, () => {
        check?.();
        if (schema !== stampedSchemaVersion(paths.databasePath, deps.native)) throw new Error('Schema changed before migration.');
      });
    });
    if (next) await startLocalService(next, url, deps);
  } catch (cause) {
    if (!published) throw new LocalUpdateStopped('before-stop', cause);
    const reason = cause instanceof Error ? cause.message : String(cause);
    try {
      check?.();
      const reached = stampedSchemaVersion(paths.databasePath, deps.native);
      if (reached !== before) throw new Error(`schema advanced from ${before} to ${reached}`);
      if (!previous || previous === published || (change?.restart && change.beforeSchema === undefined)) throw new Error('No proven previous program is available');
      const program = serverProgramPath(home, 'local', previous);
      if (!fs.existsSync(program)) throw new Error('No previous program is available');
      selectLocalProgram(home, previous);
      await startLocalService(serviceSpec(program), url, deps, 'replace');
    } catch (recovery) {
      throw new LocalUpdateStopped('recovery', new AggregateError([cause, recovery],
        `Native update failed (${reason}). ${recovery instanceof Error ? recovery.message : String(recovery)}. ${forward}`));
    }
    throw new LocalUpdateStopped('restored', new Error(`Native update failed (${reason}); the previous service is answering again. ${forward}`, { cause }));
  }
  if (next) {
    if ((deps.service?.platform ?? process.platform) === 'win32') completeServerTaskUpdate(next, deps.service);
    deps.log?.('Deployment running again.');
  }
  return applied;
}
