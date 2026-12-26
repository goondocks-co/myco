import { count } from '@goondocks/myco-shared/count-words';
import {
  claimGuard, finishPlacement, membershipClaimLost, MembershipUpgradeRefused, ownPlacementClaim, writesTogether, type PlacementGuard, type PlacementProgress,
} from '@goondocks/myco-server/deployment';
import { cloudflareClaimRestore, type CloudflarePlacement } from './cloudflare-claimed-update.js';
import type { DeploymentRecord } from './cloudflare.js';
import type { D1QueryContext } from './cloudflare-d1-export.js';
import { CloudflareMaintenanceRefused, CLOUDFLARE_STATUS_COMMAND, peopleUnplaced, readCloudflareMaintenance, type MaintenanceDatabase } from './cloudflare-maintenance.js';
import { cloudflareClaimExit, CLOUDFLARE_UPDATE_COMMAND, MANUAL_CLAIM_RECOVERY } from './cloudflare-update-receipt.js';
import { d1OperatorWriteStore } from './d1-operator-store.js';

/** How the operator reaches a Deployment's D1 under their own login. */
export type PlacementOperator = Omit<D1QueryContext, 'accountId' | 'databaseId'>;

const CLAIM_GONE = `D1 no longer holds this update's claim. Run ${CLOUDFLARE_STATUS_COMMAND}.`;
/** Why no Worker is started over a database whose people are not placed, and what places them. */
export const PEOPLE_UNPLACED = `The people on this Deployment are not placed in projects yet, so no Worker was started over its database. Run ${CLOUDFLARE_UPDATE_COMMAND}; it places them first.`;

const placedLine = ({ people, projects, ended_credentials, ended_codes, unresolved }: PlacementProgress): string =>
  `Placed ${count(people, 'person', 'people')} in ${count(projects, 'project')}. Ended ${count(ended_credentials, 'sign-in')} and ${count(ended_codes, 'code')} issued before. ${count(unresolved, 'record is', 'records are')} left to review on the People page.`;

const storeOf = (operator: PlacementOperator, record: DeploymentRecord, databaseId: string) =>
  d1OperatorWriteStore({ ...operator, accountId: record.accountId, databaseId });

/** Places everybody under `guard`. `again` says how to go on from a stop. */
async function place(operator: PlacementOperator, db: ReturnType<typeof storeOf>, guard: PlacementGuard, again: string): Promise<void> {
  try {
    if (!await writesTogether(db, guard.held())) {
      throw new CloudflareMaintenanceRefused(`D1 kept part of a batch of writes that it refused. People are placed only in batches that land whole, so nobody was placed. ${again}`);
    }
    operator.report?.('Placing people in the projects their work names. Writes stay held until this is done, which takes about a minute.');
    const done = await finishPlacement(db, guard);
    if (done.phase === 'complete') operator.report?.(placedLine(done));
  } catch (error) {
    if (membershipClaimLost(error)) throw new CloudflareMaintenanceRefused(CLAIM_GONE, { cause: error });
    if (!(error instanceof MembershipUpgradeRefused)) throw error;
    throw new CloudflareMaintenanceRefused(`Placing people stopped twice at one page, because what it had read changed before the page was written (${error.at ?? 'before its first page'}). Every page before it is kept. ${again}`, { cause: error });
  }
}

/** Places a hosted Deployment's people under its update's claim, over the operator's own login. */
export const placeHostedPeople = (operator: PlacementOperator): CloudflarePlacement => async ({ database, record, receipt }) => {
  if (!await peopleUnplaced(database)) return;
  const { claim, schema } = await readCloudflareMaintenance(database);
  const exit = cloudflareClaimExit(receipt, schema, cloudflareClaimRestore(database, record, receipt));
  if (claim?.owner !== receipt.owner) throw new CloudflareMaintenanceRefused(CLAIM_GONE);
  const guard = claimGuard({ owner: claim.owner, operation: claim.operation, claimed_at: Date.parse(claim.since) });
  await place(operator, storeOf(operator, record, receipt.databaseId), guard, `Run ${CLOUDFLARE_UPDATE_COMMAND}; it goes on from here. If it stops here again: ${exit}`);
};

/**
 * Places the people of a database no Worker serves yet, under a claim taken for that alone and released as it completes.
 * `serving` says whether one does, and then nothing is written: the update holds its writes first. `next` goes on from a stop.
 */
export async function placeUnservedPeople(operator: PlacementOperator, { database, record, serving, next }: {
  database: MaintenanceDatabase; record: DeploymentRecord; serving: () => Promise<boolean>; next: string;
}): Promise<void> {
  if (!await peopleUnplaced(database)) return;
  if (record.databaseId === undefined || await serving()) throw new CloudflareMaintenanceRefused(PEOPLE_UNPLACED);
  const db = storeOf(operator, record, record.databaseId);
  const claim = await ownPlacementClaim(db, Date.now());
  if (claim === null) throw new CloudflareMaintenanceRefused(`Another operation holds this Deployment's writes, so nobody was placed in projects. Finish it, then ${next}. If none is running: ${MANUAL_CLAIM_RECOVERY}`);
  await place(operator, db, claimGuard(claim, { releases: true }), `To go on from here, ${next}.`);
}
