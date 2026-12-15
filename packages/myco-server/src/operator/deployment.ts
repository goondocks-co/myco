/** Operations over either target's store: the first administrator and the reads a status command shows. */
export { setupFirstOwner, type OwnerLinkState } from '../core/first-owner.js';
export { firstOwnerLinked } from '../db/identity/first-owner.js';
export { storedSchemaVersion } from '../db/meta/deployment.js';
export { readBudgetStatus } from '../db/runs/budget.js';
export { CONTEXT_PLACEMENT_STATUS_DAYS, deliveriesNotPlaced, type DeliveriesNotPlaced } from '../db/sessions/placement.js';
