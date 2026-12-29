/**
 * Tells a server which release this machine runs and takes the settings chosen for it there, where no agent does: an
 * agent's capture carries both. An update ends with it, and a runner repeats it while it has no work.
 */
import { machineSettingsReportPending, seedMachineSettings } from './machine-settings.js';
import { loginOver } from './refresh.js';
import { listDeploymentMembershipsResult, readDeploymentMembership, type DeploymentMembership } from './registry.js';
import type { FetchLike } from './transport.js';

/** How often a runner without work checks in for its machine. */
export const MACHINE_CHECK_IN_MS = 15 * 60 * 1000;

/** What an update waits for one server: a slow one must not take the time the others' reports have. */
const CHECK_IN_TIMEOUT_MS = 2_000;

interface CheckInDeps { fetch?: FetchLike; now?: () => number }

async function checkIn(login: DeploymentMembership, mycoHome: string, deps: CheckInDeps): Promise<void> {
  if (loginOver(login, (deps.now ?? Date.now)())) return;
  const ask = () => seedMachineSettings(login, { mycoHome, fetch: deps.fetch, budget: { connectTimeoutMs: CHECK_IN_TIMEOUT_MS, requestTimeoutMs: CHECK_IN_TIMEOUT_MS } });
  // A change the answer brought is applied by now, and the server waits to hear so.
  if (await ask() && machineSettingsReportPending(login.serverUrl, mycoHome)) await ask();
}

/** Check in with every server this machine is signed in to. One that does not answer hears it from the next agent or runner. */
export async function checkInEverywhere(mycoHome: string, deps: CheckInDeps = {}): Promise<void> {
  await Promise.all(listDeploymentMembershipsResult(mycoHome).memberships.map((login) => checkIn(login, mycoHome, deps)));
}

/** A runner's check-in with its own server: at its first turn without work, then every {@link MACHINE_CHECK_IN_MS}. A machine that only runs jobs is signed in nowhere and has nothing to say. */
export function runnerCheckIn(serverUrl: string, mycoHome: string, deps: CheckInDeps = {}): () => Promise<void> {
  const now = deps.now ?? Date.now;
  let due = Number.NEGATIVE_INFINITY;
  return async () => {
    if (now() < due) return;
    due = now() + MACHINE_CHECK_IN_MS;
    const login = readDeploymentMembership(serverUrl, mycoHome);
    if (login !== null) await checkIn(login, mycoHome, deps);
  };
}
