import { cancellableRun, finishedRun, inFlightRun, interruptedEnd, liveRun, terminalRun, runStatus, type RunStatus, unclaimedRun } from '@goondocks/myco-shared/vocabulary';

const list = (values: readonly RunStatus[], separator = ', ') => values.map(value => `'${value}'`).join(separator);
export const LIVE_RUN_STATUSES = `status IN (${list(liveRun.values)})`;
export const IN_FLIGHT_RUN_STATUSES = `status IN (${list(inFlightRun.values)})`;
export const UNCLAIMED_RUN_STATUSES = `status IN (${list(unclaimedRun.values)})`;
export const CANCELLABLE_RUN_STATUSES = `status IN (${list(cancellableRun.values)})`;
export const TERMINAL_SQL = list(terminalRun.values, ',');
export const RETENTION_SQL = list(terminalRun.values);
export const FINISHED_SQL = list(finishedRun.values, ',');
export const WAITING_SQL = list([...unclaimedRun.values].reverse(), ',');
export const INTERRUPTED_SQL = list([...interruptedEnd.values].reverse(), ',');
/** Runs a machine holds under a lease that ends after `instant`, over the run row `r`. */
export const heldRunSql = (instant: string, owner = "(NULLIF(r.leased_runner_id,'') IS NOT NULL OR NULLIF(r.leased_by,'') IS NOT NULL)"): string =>
  `r.status='${runStatus.key.running}' AND ${owner} AND r.lease_expires_at>${instant}`;
