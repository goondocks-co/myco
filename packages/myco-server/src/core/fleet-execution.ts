import type { ServerEnv } from './adapters.js';
import { availableLogin, claimSettings, fleetSelection, type FleetReport } from './worker-selection.js';
import { recentWorkerReports } from './worker-contacts.js';
import { harnessCredentialAvailability } from './secrets.js';

/** What the recent fleet would run a task under with the current settings, or its current holder. */
export function fleetExecution(env: ServerEnv, task: string, reports: readonly FleetReport[], settings: ReadonlyMap<string, string>,
  login = availableLogin(harnessCredentialAvailability(env.db, env.wrappingKey))) {
  return fleetSelection(task, reports, settings, () => login);
}

/** Whether a recent eligible worker can execute this repository task with its required profile and capabilities. */
export async function repositoryWorkerAvailable(env: ServerEnv, task: string, now: number): Promise<boolean> {
  const [reports, settings] = await Promise.all([recentWorkerReports(env.db, now), claimSettings(env)]);
  return (await fleetExecution(env, task, reports, settings)).selected !== null;
}
