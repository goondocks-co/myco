import { claimGuard, writesTogether } from '@goondocks/myco-server/deployment';
import { releaseClaimSql } from '@goondocks/myco-server/hosted';
import { reconcileServingSql, renderOperatorSql, servingRelease } from '@goondocks/myco-shared/server-update';
import type { DeploymentRecord } from './cloudflare.js';
import { readCloudflareMaintenance, refuseCloudflareClaim, releaseCloudflareClaim, requireCloudflareUpdateDatabase, type MaintenanceDatabase, type MaintenanceState } from './cloudflare-maintenance.js';
import { readOperator } from './cloudflare-operator.js';
import type { PlacementOperator } from './cloudflare-placement.js';
import type { CloudflareUpdateReceipt } from './cloudflare-update-receipt.js';
import { confirmCloudflareActivation } from './cloudflare-version-evidence.js';
import { d1OperatorWriteStore } from './d1-operator-store.js';

/** Traffic and triggers must agree before the new identity becomes visible to the next operator. */
export async function finishServing(database: MaintenanceDatabase, operator: PlacementOperator, record: DeploymentRecord,
  receipt: CloudflareUpdateReceipt, target: { versionId: string; schema: number; next: string; release: string },
  triggers: () => Promise<void>, confirmed?: MaintenanceState) {
  const { versionId, schema, next, release } = target;
  const state = confirmed ?? await confirmCloudflareActivation(database, { workerName: record.workerName, versionId, schema, next, claimed: true });
  requireCloudflareUpdateDatabase(state, record, receipt);
  const { claim } = state;
  const { owner, deploymentId, binding } = receipt;
  if (claim && claim.owner !== owner) refuseCloudflareClaim(state, receipt.operation);
  if (claim) {
    await triggers();
    if (!binding) return releaseCloudflareClaim(database, receipt, { schema, next });
    const store = d1OperatorWriteStore({ ...operator, accountId: record.accountId, databaseId: receipt.databaseId });
    const guard = claimGuard({ owner, operation: claim.operation, claimed_at: Date.parse(claim.since) });
    if (!await writesTogether(store, guard.held())) throw new Error('D1 did not confirm atomic writes. Check myco server status.');
    const published = { ...binding, servingVersion: versionId, servingRelease: servingRelease(release) };
    await store.batch([
      store.prepare(renderOperatorSql(reconcileServingSql(binding, published, owner))),
      store.prepare(releaseClaimSql({ owner, deploymentId, schema, published })),
    ]);
    const after = await readCloudflareMaintenance(database);
    requireCloudflareUpdateDatabase(after, record, receipt);
    if (after.claim || after.schema !== schema) throw new Error(`Claim release unconfirmed. Run ${next}.`);
  }
  if (binding) {
    const row = await readOperator(database);
    if (row.generation !== binding.generation || row.fingerprint !== binding.fingerprint ||
        row.servingVersion !== versionId || row.servingRelease !== servingRelease(release)) {
      throw new Error(`Could not confirm the new serving identity. Run ${next}.`);
    }
  }
}
