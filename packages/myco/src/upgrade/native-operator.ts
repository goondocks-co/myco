import fs from 'node:fs';
import { readDeploymentMembership } from '../member/registry.js';
import { outsideRunnerUpdate } from '../runner/update.js';
import { operatorState } from '../runtime/operator-state.js';
import { LOCAL_UPDATE_RECOVERY, localDatabase, localTarget } from '../server/local-operator.js';
import { localServiceSpec, startLocalService } from '../server/local-lifecycle.js';
import { firstProgram, localOwner, localProgram } from '../server/local-program.js';
import { LocalUpdateStopped, updateLocalService } from '../server/local-update.js';
import { installedServiceProgram, statusOfService } from '../server/service.js';
import { DEFAULT_BINARY_UPDATE_DEPS } from './apply-binary.js';
import { restoreServerRelease } from './server-release.js';
import type { NativeOptions, Operator } from './operator-target.js';

export function nativeOperator(options: NativeOptions): Operator {
  const { mycoHome: home, local: deps } = options;
  const target = localTarget(home, deps);
  const { attemptFile, bootstrapFile, operatorProgram, readBootstrap, pruneOperatorPrograms, operatorRecovery } = operatorState('local');
  const prune = () => pruneOperatorPrograms(home, localProgram(home)?.release,
    () => installedServiceProgram(localServiceSpec(home, deps), deps.service));
  return {
    target, prune, allowScript: true,
    async connect() {
      const db = localDatabase(home, deps);
      return {
        ...db,
        recovery: LOCAL_UPDATE_RECOVERY,
        beforeChange: error => error instanceof LocalUpdateStopped && error.phase === 'before-stop',
        async unchanged(attempt, error) {
          const job = attemptFile.read(home);
          if (!job || job.attempt !== attempt || (!job.failed && !(error instanceof LocalUpdateStopped && error.phase === 'restored'))) return false;
          if (!job.failed) attemptFile.write(home, { ...job, failed: true });
          return db.schema() === job.beforeSchema && (await db.live()).servingRelease === job.servingRelease;
        },
        async activate({ job, held, equal }) {
          if (equal) return;
          if (!job?.program) throw new Error('Missing server update program.');
          return db.deploy({
            program: job.program, release: held.release,
            restart: !!job.restart, beforeSchema: job.beforeSchema,
            beforeStop: beforeSchema => attemptFile.write(home, { ...job, restart: true, beforeSchema }),
          }, held.servingRelease);
        },
      };
    },
    async initial(mode, binding, legacy) {
      const bootstrap = readBootstrap(home);
      const pin = localProgram(home);
      if (legacy && pin && !bootstrap && (mode === 'manual' || mode === 'setup')) {
        throw new Error('The restored database predates server update requests. Run myco server install --target local to start the selected release and migrate the volume, then run myco server update --target local.');
      }
      if (!bootstrap && mode === 'manual' && pin && !fs.existsSync(pin.program)) {
        const spec = localServiceSpec(home, deps);
        if (pin.owner !== localOwner(home)) throw new Error('Run myco server install --target local as the service owner. ' + LOCAL_UPDATE_RECOVERY);
        await startLocalService(spec, target.origin, { ...deps, restoreProgram: release => restoreServerRelease(home, release, options) }, 'install');
      }
      if (bootstrap || (mode === 'manual' && !pin && !binding)) {
        const spec = localServiceSpec(home, deps);
        const service = statusOfService(spec, { ...deps.service, inspectMissing: true });
        const managed = service.installed || service.loaded || service.running;
        const apply = async () => {
          if (!managed && !bootstrap) return updateLocalService(home, deps);
          const release = bootstrap?.release ?? firstProgram(spec, deps.service).release;
          const program = operatorProgram(home, release);
          const digest = await DEFAULT_BINARY_UPDATE_DEPS.computeSha256(program);
          if (bootstrap) {
            if (digest !== bootstrap.digest || bootstrap.deployment !== target.deployment || bootstrap.volume !== target.volume ||
                bootstrap.owner !== localOwner(home) || bootstrap.origin !== target.origin) {
              throw new Error('The initial server update no longer matches the volume or program. ' + LOCAL_UPDATE_RECOVERY);
            }
            if (fs.realpathSync(deps.binaryPath ?? process.execPath) !== fs.realpathSync(program)) return { program, attempt: null };
          }
          try {
            const running = bootstrap && await localDatabase(home, deps).resumed(release, program);
            const applied = running ? 0 : await updateLocalService(home, deps, { program, release, restart: !!bootstrap,
              beforeSchema: bootstrap?.beforeSchema, beforeStop: beforeSchema => bootstrapFile.write(home, { ...target, owner: localOwner(home), release, digest, beforeSchema }) });
            bootstrapFile.clear(home);
            operatorRecovery.clear(home);
            return applied;
          } catch (error) {
            if (error instanceof LocalUpdateStopped && error.phase === 'restored') bootstrapFile.clear(home);
            if (error instanceof LocalUpdateStopped && error.phase === 'recovery') operatorRecovery.delay(home, digest);
            else prune();
            throw error;
          }
        };
        const result = await outsideRunnerUpdate(home, apply);
        if (typeof result !== 'number') return { launch: result };
        options.report?.(result === 0 ? 'Deployment already current.' : `Deployment updated; ${result} schema steps applied.`);
        return { bind: managed && mode === 'manual' && !!readDeploymentMembership(target.origin, home)?.memberId };
      }
    },
  };
}
