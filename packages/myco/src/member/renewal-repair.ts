/**
 * Asking again about renewals a Deployment answered with a plain 401. A machine updated before its Deployment records
 * that answer against its own build, so an explicit update on the same build is what asks again. A replayed credential,
 * a definitive expiry and a credential that does not rotate are never asked about.
 */
import { canStartRequest, clippedRequestBudget, type HookBudget } from './budget.js';
import { deliveryNotice } from './delivery-notice.js';
import { buildIdentity, refreshMembership, renewalRefused } from './refresh.js';
import { listDeploymentMemberships, type DeploymentMembership } from './registry.js';
import type { FetchLike } from './transport.js';

/**
 * The memberships whose renewal may be asked about again, in the order to ask: those this build never asked about, then
 * the one it asked longest ago, so a Deployment that uses up one pass is behind the others in the next.
 */
export function refusedRenewals(mycoHome: string): DeploymentMembership[] {
  const build = buildIdentity();
  const askedAt = (held: DeploymentMembership): number => held.refreshRetries?.[build] ?? 0;
  return listDeploymentMemberships(mycoHome).filter(renewalRefused).sort((a, b) => askedAt(a) - askedAt(b));
}

export interface RenewalRepairReport {
  /** What the person must do, for each membership that still cannot renew: the refusal stood, or became final. */
  notices: Array<{ serverUrl: string; notice: string }>;
  /** Deployments that gave no answer: the budget was spent, the registry was held, or the request did not land. */
  unchecked: string[];
}

/** Ask each refusing Deployment once, each under the registry lock, within `budget`. */
export async function repairRefusedRenewals(mycoHome: string, opts: { fetch?: FetchLike; now: () => number; budget: HookBudget }): Promise<RenewalRepairReport> {
  const report: RenewalRepairReport = { notices: [], unchecked: [] };
  for (const { serverUrl } of refusedRenewals(mycoHome)) {
    if (!canStartRequest(opts.budget, opts.now())) { report.unchecked.push(serverUrl); continue; }
    const { status, membership } = await refreshMembership(serverUrl, {
      mycoHome, repair: true, fetch: opts.fetch, now: opts.now, budget: clippedRequestBudget(opts.budget, opts.now()),
    });
    if (membership === null) continue;
    if (renewalRefused(membership) && status !== 'unauthorized') { report.unchecked.push(serverUrl); continue; }
    const notice = deliveryNotice(membership, opts.now());
    if (notice !== null) report.notices.push({ serverUrl, notice });
  }
  return report;
}
