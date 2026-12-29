/**
 * Tells a server which release this machine runs and takes the settings chosen for it there, where no agent does: an
 * agent's capture carries both. An update ends with it, and a runner repeats it while it has no work.
 */
import { machineSettingsReportPending, seedMachineSettings } from './machine-settings.js';
import { loginOver, refreshDue, refreshMembership } from './refresh.js';
import { listDeploymentMembershipsResult, readDeploymentMembership, type DeploymentMembership } from './registry.js';
import type { FetchLike } from './transport.js';

/** How often a runner without work checks in for its machine. */
export const MACHINE_CHECK_IN_MS = 15 * 60 * 1000;

/** What each request waits: an update ends with the check-in, and one slow server must not hold it up. */
const CHECK_IN_BUDGET = { connectTimeoutMs: 2_000, requestTimeoutMs: 2_000 };

interface CheckInDeps { fetch?: FetchLike; now?: () => number }

/** The sign-in to check in with, renewed where that is due; null where it is over. */
async function renewed(held: DeploymentMembership, mycoHome: string, deps: CheckInDeps): Promise<DeploymentMembership | null> {
  const now = deps.now ?? Date.now;
  if (loginOver(held, now())) return null;
  // Agents renew a sign-in as they work; where none does, it would end while the machine still has something to say.
  return refreshDue(held, now()) ? (await refreshMembership(held.serverUrl, { mycoHome, fetch: deps.fetch, now, budget: CHECK_IN_BUDGET })).membership : held;
}

async function checkIn(login: DeploymentMembership | null, mycoHome: string, deps: CheckInDeps): Promise<void> {
  if (login === null) return;
  const ask = () => seedMachineSettings(login, { mycoHome, fetch: deps.fetch, budget: CHECK_IN_BUDGET });
  // A change the answer brought is applied by now, and the server waits to hear so.
  if (await ask() && machineSettingsReportPending(login.serverUrl, mycoHome)) await ask();
}

/** Check in with every server this machine is signed in to. One that does not answer hears it from the next agent or runner. */
export async function checkInEverywhere(mycoHome: string, deps: CheckInDeps = {}): Promise<void> {
  // A renewal holds the connections of all, so they go one after the other, before any asks.
  const logins: Array<DeploymentMembership | null> = [];
  for (const held of listDeploymentMembershipsResult(mycoHome).memberships) logins.push(await renewed(held, mycoHome, deps));
  await Promise.all(logins.map((login) => checkIn(login, mycoHome, deps)));
}

/** A runner's check-in with its own server: at its first turn without work, then every {@link MACHINE_CHECK_IN_MS}. A machine that only runs jobs is signed in nowhere and has nothing to say. */
export function runnerCheckIn(serverUrl: string, mycoHome: string, deps: CheckInDeps = {}): () => Promise<void> {
  const now = deps.now ?? Date.now;
  let due = Number.NEGATIVE_INFINITY;
  return async () => {
    if (now() < due) return;
    due = now() + MACHINE_CHECK_IN_MS;
    const login = readDeploymentMembership(serverUrl, mycoHome);
    if (login !== null) await checkIn(await renewed(login, mycoHome, deps), mycoHome, deps);
  };
}
