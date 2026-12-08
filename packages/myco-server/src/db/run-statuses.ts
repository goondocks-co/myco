export const LIVE_RUN_STATUSES = "status IN ('pending', 'running')";
export const IN_FLIGHT_RUN_STATUSES = "status IN ('pending', 'running', 'queued')";
export const UNCLAIMED_RUN_STATUSES = "status IN ('pending', 'queued')";
/** The statuses after which a run does no further work; the update surface releases run-scoped resources when one lands. */
export const TERMINAL_RUN_STATUSES = ['completed', 'failed', 'skipped'] as const;
