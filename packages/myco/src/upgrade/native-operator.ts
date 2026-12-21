import { compareReleaseVersions } from '../../scripts/release-policy.mjs';
import { localRecovery, localFloor } from './local-recovery.js';
import { readDeploymentMembership } from '../member/registry.js';
import { outsideRunnerUpdate } from '../runner/update.js';
import { operatorState, pruneLocalHandoffs } from '../runtime/operator-state.js';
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
      if (!options.replacement) pruneLocalHandoffs(home);
      const db = localDatabase(home, deps);
      return {
        ...db,
        recovery: LOCAL_UPDATE_RECOVERY,
        serving: async () => (await db.inspect()).serving,
        async manual(row, binding) {
          const { registered, serving, answering } = await db.inspect();
          if (!options.replacement && serving && row && (row.fingerprint || readDeploymentMembership(target.origin, home)?.memberId)) {
            if (!options.ask && row.fingerprint && !binding) {
              throw new Error('Run myco server update on the bound machine or bind this machine at a terminal.');
            }
            return;
          }
          const launch = await localRecovery(options, target, registered, row);
          if (launch) return launch;
          const replace = () => db.replace(!!row?.attempt);
          const applied = await (answering ? outsideRunnerUpdate(home, replace) : replace());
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
          const registered = installedServiceProgram(localServiceSpec(home, deps), deps.service);
          const floor = localFloor(home, registered, null);
          if (floor !== 'source' && compareReleaseVersions(held.release, floor) < 0) {
            throw new Error(`A newer program (${floor}) owns this volume. Run myco server update --target local.`);
          }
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
