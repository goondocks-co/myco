import { operatorState } from '../runtime/operator-state.js';
import type { HostedOptions, Operator } from './operator-target.js';
import { beginCloudflareUpdate, requireCloudflareUpdateState } from '../server/cloudflare-claimed-update.js';
import { migrationRefused } from '../server/cloudflare-schema.js';
import { peopleUnplaced, readCloudflareMaintenance, releaseCloudflareClaim, requireCloudflareUpdateDatabase } from '../server/cloudflare-maintenance.js';
import { CLOUDFLARE_UPDATE_COMMAND, MANUAL_CLAIM_RECOVERY, expectedTraffic, openCloudflareUpdate, saveCloudflareUpdate, unsettledRequest } from '../server/cloudflare-update-receipt.js';
import { readDeploymentRecord, writeDeploymentRecord } from '../server/cloudflare.js';
import { operatorDatabase, operatorTarget, type OperatorDatabase } from '../server/cloudflare-operator.js';
import { bootstrapCloudflareUpdates, rollbackCloudflareDeployment, cloudflareUpdateLines, updateCloudflareDeployment } from '../server/cloudflare-lifecycle.js';
import { WorkerUpdateStopped } from '../server/cloudflare-worker-update.js';
import { outsideRunnerUpdate } from '../runner/update.js';

/** Only a confirmed, unchanged predecessor permits a terminal failure. */
async function unchangedFailure(home: string, db: OperatorDatabase, attempt: string, error?: unknown) {
  const record = readDeploymentRecord(home);
  const receipt = record?.updateReceipts?.find(r => r.owner === attempt && unsettledRequest(r));
  if (!record || !receipt || receipt.activationSent || (receipt.migrationSent && receipt.reached !== receipt.start)) return false;
  const preparation = error !== undefined && receipt.stage === 'prepared' && !receipt.migrationSent;
  if (!preparation && !migrationRefused(error, receipt) && receipt.stage !== 'failed') return false;
  const live = await readCloudflareMaintenance(db.database);
  requireCloudflareUpdateDatabase(live, record, receipt);
  if (live.schema !== receipt.start || (live.claim && live.claim.owner !== attempt) ||
      await db.traffic() !== receipt.predecessor) return false;
  // Persist the terminal decision before releasing the claim or reporting the result.
  if (receipt.stage !== 'failed') writeDeploymentRecord(saveCloudflareUpdate(record, { ...receipt, stage: 'failed' }), home);
  if (live.claim) await releaseCloudflareClaim(db.database, receipt, { schema: receipt.start, next: CLOUDFLARE_UPDATE_COMMAND });
  return true;
}

/** Runs an update that no request on the server names, and says how to pass a release that cannot finish it. */
async function updateByHand<Result>(options: HostedOptions, run: () => Promise<Result>): Promise<Result> {
  try { return await run(); }
  catch (error) {
    const record = readDeploymentRecord(options.mycoHome);
    const left = record ? openCloudflareUpdate(record) : undefined;
    if (left?.migrationSent && !left.requestId) {
      options.report?.(`If ${left.release} cannot finish this update, wait for a fixed release, run myco update on this machine, then ${CLOUDFLARE_UPDATE_COMMAND}.`);
    }
    throw error;
  }
}

export function hostedOperator(options: HostedOptions): Operator {
  const home = options.mycoHome;
  const record = readDeploymentRecord(home);
  if (!record) throw new Error('Missing Cloudflare deployment record.');
  const target = operatorTarget(record);
  const open = openCloudflareUpdate(record);
  const evidence = record.updateReceipts?.filter(unsettledRequest) ?? [];
  return {
    target, open: !!open, evidence,
    reopen(row) {
      const restored = record.updateReceipts?.find(r => r.settled && r.owner === row.attempt && r.generation === row.generation);
      if (!restored) return;
      const reopened = { ...restored, stage: 'rollback-serving' as const, settled: undefined, closedAt: undefined };
      writeDeploymentRecord(saveCloudflareUpdate(record, reopened), home);
      evidence.push(reopened);
    },
    owns: receipt => evidence.find(r => r.owner === receipt.owner)?.databaseId === target.database,
    prune: () => operatorState('cloudflare').pruneOperatorPrograms(home),
    retire(owners) {
      const latest = readDeploymentRecord(home);
      if (!latest) throw new Error('Missing Cloudflare deployment record.');
      const saved = latest.updateReceipts?.filter(r => owners.includes(r.owner) && !r.settled) ?? [];
      if (saved.length) writeDeploymentRecord(saved.reduce((next, receipt) =>
        saveCloudflareUpdate(next, { ...receipt, settled: true }), latest), home);
    },
    async connect() {
      const db = await operatorDatabase(record, options);
      const database = db.database;
      return {
        ...db,
        recovery: MANUAL_CLAIM_RECOVERY,
        async serving() {
          if ((await readCloudflareMaintenance(database)).claim) return;
          return (await db.live()).servingRelease;
        },
        async forward(receipt) {
          const state = await readCloudflareMaintenance(database);
          const saved = evidence.find(entry => entry.owner === receipt?.owner);
          if (saved) requireCloudflareUpdateState(record, saved, state);
          const serving = await db.traffic();
          if (saved && expectedTraffic(saved, serving)) {
            if (state.claim) return 'claimed';
            const activated = ['serving', 'released', 'completed'].includes(saved.stage);
            if (serving === (activated ? saved.candidate : saved.predecessor) ||
                (saved.activationSent && serving === saved.candidate)) return 'restart';
          }
          if (!receipt && !state.claim && serving === (await db.read()).predecessor) return 'restart';
          throw new Error('Cannot confirm the accepted update’s claim and traffic. Run myco server status --target cloudflare.');
        },
        unchanged: (attempt, error) => unchangedFailure(home, db, attempt, error),
        notice: error => error instanceof WorkerUpdateStopped && error.phase === 'triggers'
          ? 'Trigger deployment failed. Run myco server update --target cloudflare to resume.' : undefined,
        async bootstrap() {
          const updated = await updateByHand(options, () => bootstrapCloudflareUpdates(database));
          if (!updated) return false;
          for (const line of cloudflareUpdateLines(updated.summary)) options.report?.(line);
          options.report?.(`  Worker version applied: ${updated.versionId ?? 'unknown'}.`);
          return true;
        },
        async source() {
          const result = await updateCloudflareDeployment({ ...database, sourceDeploy: true });
          for (const line of cloudflareUpdateLines(result.summary)) options.report?.(line);
          if (!result.versionId) throw new Error('Missing source deployment version.');
        },
        async resume(mode, row) {
          if (mode === 'source' && !open?.source && row?.state) throw new Error('Settle the server update request before deploying a source build.');
          if (mode === 'rollback') return rollbackCloudflareDeployment(database);
          if (open?.stage === 'rollback-serving') throw new Error('Resume with myco server rollback --target cloudflare.');
          if (open && !open.requestId && mode !== 'source') {
            if (open.source) throw new Error('Resume the source deployment with make source-deploy.');
            if (mode !== 'manual') throw new Error('Recovery needed. Run myco server update --target cloudflare to resume.');
            const updated = await updateByHand(options, () => outsideRunnerUpdate(home, () => updateCloudflareDeployment(database), options.runnerWait));
            for (const line of cloudflareUpdateLines(updated.summary)) options.report?.(line);
            options.report?.(`  Worker version applied: ${updated.versionId ?? 'unknown'}.`);
            return {};
          }
        },
        async activate({ held, automatic, receipt, equal, rollback }) {
          const { attempt } = held;
          let candidate = receipt?.candidate;
          const complete = receipt?.stage === 'completed';
          if (!receipt) {
            const state = await readCloudflareMaintenance(db.database);
            const latest = readDeploymentRecord(home);
            if (!latest) throw new Error('Missing Cloudflare deployment record.');
            const initial = await beginCloudflareUpdate(db.database, latest, state, held.servingVersion, options.report, attempt);
            const codeOnly = initial.start === initial.target && !await peopleUnplaced(db.database);
            writeDeploymentRecord(saveCloudflareUpdate(latest, { ...initial, requestId: held.id, generation: held.generation,
              release: held.release, cpuLimit: held.cpuLimit, codeOnly, stage: equal ? 'completed' : 'prepared' }), home);
          }
          if (rollback) {
            await rollbackCloudflareDeployment({ ...db.database, rollbackAttempt: attempt });
            return;
          }
          if (equal) return;
          if (!complete) {
            const serving = await db.traffic();
            if (!expectedTraffic(receipt ?? { predecessor: held.servingVersion }, serving)) throw new Error('Unexpected serving version. Check myco server status.');
            const result = await updateCloudflareDeployment({ ...db.database, automatic, cpuLimit: held.cpuLimit, admission: { attempt, release: held.release } });
            for (const line of cloudflareUpdateLines(result.summary)) options.report?.(line);
            candidate = result.versionId ?? undefined;
          }
          if (!candidate || await db.traffic() !== candidate) throw new Error('The requested Worker is not serving.');
          return candidate;
        },
      };
    },
  };
}
