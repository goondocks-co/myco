import {
  claimGuard, finishPlacement, membershipClaimLost, MembershipUpgradeRefused, writesTogether, type PlacementProgress,
} from '@goondocks/myco-server/deployment';
import { cloudflareClaimRestore, type CloudflarePlacement } from './cloudflare-claimed-update.js';
import type { D1QueryContext } from './cloudflare-d1-export.js';
import { CloudflareMaintenanceRefused, CLOUDFLARE_STATUS_COMMAND, readCloudflareMaintenance } from './cloudflare-maintenance.js';
import { cloudflareClaimExit, CLOUDFLARE_UPDATE_COMMAND } from './cloudflare-update-receipt.js';
import { d1OperatorWriteStore } from './d1-operator-store.js';

const placedLine = ({ people, projects, ended_credentials, ended_codes, unresolved }: PlacementProgress): string =>
  `Placed ${people} people in ${projects} projects. Ended ${ended_credentials} sign-ins and ${ended_codes} codes issued before. ${unresolved} records are left to review on the People page.`;

/** Places a hosted Deployment's people under its update's claim, over the operator's own login. */
export const placeHostedPeople = (operator: Omit<D1QueryContext, 'accountId' | 'databaseId'>): CloudflarePlacement => async ({ database, record, receipt }) => {
  const { claim, schema } = await readCloudflareMaintenance(database);
  const exit = cloudflareClaimExit(receipt, schema, cloudflareClaimRestore(database, record, receipt));
  const again = `Run ${CLOUDFLARE_UPDATE_COMMAND}; it goes on from here. If it stops here again: ${exit}`;
  if (receipt.unfenced) throw new CloudflareMaintenanceRefused(`People are placed in projects only while the Deployment's writes are held, and this update could not hold them. ${exit}`);
  if (claim?.owner !== receipt.owner) throw new CloudflareMaintenanceRefused(`D1 no longer holds this update's claim. Run ${CLOUDFLARE_STATUS_COMMAND}.`);
  const guard = claimGuard({ owner: claim.owner, operation: claim.operation, claimed_at: Date.parse(claim.since) });
  const db = d1OperatorWriteStore({ ...operator, accountId: record.accountId, databaseId: receipt.databaseId });
  try {
    if (!await writesTogether(db, guard.held())) {
      throw new CloudflareMaintenanceRefused(`D1 kept part of a batch of writes that it refused. People are placed only in batches that land whole, so nobody was placed. ${again}`);
    }
    operator.report?.('Placing people in the projects their work names. Writes stay held until this is done.');
    const done = await finishPlacement(db, guard);
    if (done.phase === 'complete') operator.report?.(placedLine(done));
  } catch (error) {
    if (membershipClaimLost(error)) throw new CloudflareMaintenanceRefused(`D1 no longer holds this update's claim. Run ${CLOUDFLARE_STATUS_COMMAND}.`, { cause: error });
    if (!(error instanceof MembershipUpgradeRefused)) throw error;
    throw new CloudflareMaintenanceRefused(`Placing people stopped twice at one page, because what it had read changed before the page was written (${error.at ?? 'before its first page'}). Every page before it is kept. ${again}`, { cause: error });
  }
};
