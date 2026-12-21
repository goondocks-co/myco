import { readDeploymentMembership } from '../member/registry.js';
import { outsideRunnerUpdate } from '../runner/update.js';
import { operatorState } from '../runtime/operator-state.js';
import { LOCAL_UPDATE_RECOVERY, localDatabase, localTarget } from '../server/local-operator.js';
import { localServiceSpec } from '../server/local-lifecycle.js';
import { localProgram } from '../server/local-program.js';
import { LocalUpdateStopped } from '../server/local-update.js';
import { installedServiceProgram } from '../server/service.js';
import type { NativeOptions, Operator } from './operator-target.js';

export function nativeOperator(options: NativeOptions): Operator {
  const { mycoHome: home, local: deps } = options;
  const target = localTarget(home, deps);
  const { attemptFile, pruneOperatorPrograms } = operatorState('local');
  const prune = () => pruneOperatorPrograms(home, localProgram(home)?.release,
    () => installedServiceProgram(localServiceSpec(home, deps), deps.service));
  return {
    target, prune, allowScript: true,
    memberChanged(binding) {
      const member = readDeploymentMembership(binding.origin, home);
      return !!member && (member.machineId !== binding.machineId || member.memberId !== binding.memberId);
    },
    async connect() {
      const db = localDatabase(home, deps);
      return {
        ...db,
        recovery: LOCAL_UPDATE_RECOVERY,
        async manual(row, binding, retire) {
          if (await db.available() && row && (row.fingerprint || readDeploymentMembership(target.origin, home)?.memberId)) {
            if (!options.ask && row.fingerprint && !binding) {
              throw new Error('Run myco server update on the bound machine or bind this machine at a terminal.');
            }
            return;
          }
          const applied = await outsideRunnerUpdate(home, () => db.replace(retire));
          options.report?.(`Deployment updated. ${applied} schema steps applied.`);
          return localProgram(home) ? 'service' : 'volume';
        },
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
  };
}
