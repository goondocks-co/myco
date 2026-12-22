import fs from 'node:fs';
import { maintenanceClaimOf, PLACEMENT_OPERATION } from '@goondocks/myco-server/hosted';
import { operatorRows, volumeMetaValue, withNativeStore, stampedSchemaVersion } from '@goondocks/myco-server/native';
import { servingRelease, type OperatorSql } from '@goondocks/myco-shared/server-update';
import { operatorAccess, OperatorRefusal } from './cloudflare-operator.js';
import { assertRecordServable, localDeploymentId, peekLocalPaths, readLocalRecord } from './local.js';
import { localOwner, localProgram, ownsService, selectLocalProgram } from './local-program.js';
import { liveServeHolder, localServiceSpec, type LocalPrepareDeps } from './local-lifecycle.js';
import { getPluginVersion } from '../version.js';
import { LocalVolume } from './local-volume.js';
import { assertServiceTargetHome, completeServerTaskUpdate, installedServiceProgram } from './service.js';
import { type LocalChange, updateLocalService } from './local-update.js';

export const LOCAL_UPDATE_RECOVERY = 'See “Recover a self-hosted update” in docs/self-hosting.md.';

class ServiceRefusal extends OperatorRefusal {}

export function localTarget(home: string, deps: LocalPrepareDeps) {
  const paths = peekLocalPaths(home);
  const record = readLocalRecord(paths);
  assertRecordServable(record);
  const deployment = localDeploymentId(paths, deps.native);
  if (!deployment) throw new ServiceRefusal('Missing local Deployment identity.');
  const origin = new URL(record.origin ?? `http://127.0.0.1:${record.port}`).origin;
  return { target: 'local' as const, origin, volume: fs.realpathSync(paths.root), deployment };
}

export function localDatabase(home: string, deps: LocalPrepareDeps) {
  const paths = peekLocalPaths(home);
  const target = localTarget(home, deps);
  const volume = new LocalVolume(paths);
  const claim = volumeMetaValue(paths.databasePath, 'maintenance_claim', deps.native);
  if (claim && maintenanceClaimOf(claim)?.operation !== PLACEMENT_OPERATION) {
    throw new ServiceRefusal('This volume holds a maintenance claim. Run myco server status --target local. ' + LOCAL_UPDATE_RECOVERY);
  }
  const check = () => {
    if (JSON.stringify(target) !== JSON.stringify(localTarget(home, deps))) throw new Error('The local Deployment changed.');
  };
  const execute = async (command: OperatorSql) => {
    check();
    return withNativeStore(paths.databasePath, { mode: 'write', native: deps.native }, db => operatorRows(db, command));
  };
  const rows = (command: OperatorSql) => volume.reading(() => execute(command));
  const loopback = `http://127.0.0.1:${readLocalRecord(paths).port}`;
  const access = operatorAccess(rows, target.origin, deps.fetchImpl);
  const listener = operatorAccess(rows, loopback, deps.fetchImpl);
  const ownedPin = () => {
    const selected = localProgram(home);
    if (selected && selected.owner !== localOwner(home)) throw new ServiceRefusal('The service belongs to another account or machine. Run myco server update --target local as its owner. ' + LOCAL_UPDATE_RECOVERY);
    return selected && fs.existsSync(selected.program) ? selected : null;
  };
  const requirePin = () => {
    if (!ownedPin()) throw new ServiceRefusal('The server program is missing. Run myco server update --target local.');
  };
  const service = (optional = false) => {
    check();
    const spec = localServiceSpec(home, deps);
    assertServiceTargetHome(spec, deps.service);
    for (let retries = 2; retries >= 0; retries--) {
      const holder = liveServeHolder(paths.root);
      if (!holder) {
        if (optional) return;
        throw new Error('The service is not running. Run myco server update --target local.');
      }
      if (ownsService(spec, holder.pid, deps.service)) return spec;
      if (liveServeHolder(paths.root)?.pid === holder.pid) {
        throw new ServiceRefusal('This process is running in a terminal or under another account. Stop it and run myco server update --target local as the service owner.');
      }
    }
    throw new ServiceRefusal('The serving process keeps changing. Run myco server update --target local again.');
  };
  const live = async () => {
    requirePin();
    service();
    const health = await listener.release();
    if (!health) throw new Error('The local service did not name its release. Run myco server update --target local.');
    const release = servingRelease(health);
    return { servingVersion: release, servingRelease: release };
  };
  const resumed = async (release: string, program: string, predecessor: string) => {
    const spec = service(true);
    if (!spec) return false;
    const serving = await listener.release();
    if (serving === release && installedServiceProgram(spec, deps.service) === program) {
      selectLocalProgram(home, release);
      if ((deps.service?.platform ?? process.platform) === 'win32') completeServerTaskUpdate(spec, deps.service);
      return true;
    }
    if (serving !== predecessor) throw new Error('Unexpected local service release.');
    return false;
  };
  return {
    ...access, target, live,
    async inspect() {
      const pin = ownedPin();
      const active = service(true);
      const registered = installedServiceProgram(active ?? localServiceSpec(home, deps), deps.service);
      let health;
      if (active) {
        try { health = await listener.release(); }
        catch (error) { deps.log?.('Local health check failed: ' + String(error)); }
      }
      const serving = health && pin && pin.program === registered && servingRelease(health) === pin.release ? pin.release : undefined;
      return { registered, serving, answering: health && servingRelease(health) };
    },
    async replace(accepted: boolean) {
      const applied = await updateLocalService(home, deps, undefined, { check, accepted });
      const selected = ownedPin();
      if (selected || accepted || installedServiceProgram(localServiceSpec(home, deps), deps.service)) {
        if (!selected || selected.release !== servingRelease(getPluginVersion())) {
          throw new ServiceRefusal('The selected service program changed. Run myco server update --target local.');
        }
        const spec = service()!;
        if (installedServiceProgram(spec, deps.service) !== selected.program) {
          throw new ServiceRefusal('The service registration changed. Run myco server update --target local.');
        }
        const release = servingRelease(await listener.release() ?? '');
        if (release !== selected.release) throw new ServiceRefusal(`Expected ${selected.release}, but the service reported ${release || 'no release'}. Run myco server update --target local.`);
      }
      return applied;
    },
    refusal: (error: unknown) => error instanceof ServiceRefusal ? 'manual_update' as const : undefined,
    schema: () => stampedSchemaVersion(paths.databasePath, deps.native),
    async deploy(change: LocalChange, predecessor: string) {
      check();
      requirePin();
      if (change.restart && await resumed(change.release, change.program, predecessor)) return change.release;
      if (!change.restart && (await live()).servingRelease !== predecessor) {
        throw new Error('Unexpected local service release.');
      }
      await updateLocalService(home, deps, { ...change, predecessor, beforeStop(schema) { check(); change.beforeStop(schema); } }, { check });
      service();
      await listener.confirm(change.release);
      return change.release;
    },
  };
}
