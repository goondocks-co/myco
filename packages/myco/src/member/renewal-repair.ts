/**
 * Asking again about renewals a Deployment answered with a plain 401. A machine updated before its Deployment records
 * that answer against its own build, so an explicit update on the same build is what asks again. A replayed credential,
 * a definitive expiry and a credential that does not rotate are never asked about.
 */
import { canStartRequest, clippedRequestBudget, type HookBudget } from './budget.js';
import { refreshMembership } from './refresh.js';
import { listDeploymentMemberships, type DeploymentMembership } from './registry.js';
import type { FetchLike } from './transport.js';

/** The memberships whose last renewal answer was a 401 that may have been the Deployment's age. */
export const refusedRenewals = (mycoHome: string): DeploymentMembership[] => listDeploymentMemberships(mycoHome)
  .filter(held => held.refreshTerminal === true && held.refreshTerminalReason === 'unauthorized' && held.nonRotating !== true);

export interface RenewalRepairReport {
  /** Deployments that refused the token again. */
  refused: string[];
  /** Deployments that gave no answer: the budget was spent, the registry was held, or the request did not land. */
  unchecked: string[];
}

/** Ask each refusing Deployment once, each under the registry lock, within `budget`. */
export async function repairRefusedRenewals(mycoHome: string, opts: { fetch?: FetchLike; now: () => number; budget: HookBudget }): Promise<RenewalRepairReport> {
  const report: RenewalRepairReport = { refused: [], unchecked: [] };
  for (const { serverUrl } of refusedRenewals(mycoHome)) {
    if (!canStartRequest(opts.budget, opts.now())) { report.unchecked.push(serverUrl); continue; }
    const { status, membership } = await refreshMembership(serverUrl, {
      mycoHome, repair: true, fetch: opts.fetch, now: opts.now, budget: clippedRequestBudget(opts.budget, opts.now()),
    });
    if (membership?.refreshTerminal !== true || membership.refreshTerminalReason !== 'unauthorized') continue;
    (status === 'unauthorized' ? report.refused : report.unchecked).push(serverUrl);
  }
  return report;
}
