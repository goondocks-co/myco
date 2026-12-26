import type { ServerEnv } from './adapters.js';
import { readAgentLists } from '../db/agents/lists.js';
import type { FleetSelection } from '../db/runs/fleet.js';
import { runnerModelLists } from './model-catalogs.js';
import { sealedLoginUsable } from './secrets.js';
import { recentWorkerReports, type Judged } from './worker-contacts.js';
import { availableLogin, claimSettings, fleetSelection, type FleetReport } from './worker-selection.js';

/** What every runner is judged by now. */
export const readJudged = async (env: Pick<ServerEnv, 'db'>, now: number): Promise<Judged> => {
  const [lists, models] = await Promise.all([readAgentLists(env.db, now), runnerModelLists(env.db, now)]);
  return { lists, models, now };
};

/** What the runners heard from lately would run tasks under, by one reading of the lists, the settings and the logins; `selection` is passed where this answer already judges by it. */
export async function fleetExecutions(env: ServerEnv, now: number, selection?: Pick<FleetSelection, 'judged' | 'settings'>) {
  const [judged, settings] = await Promise.all([selection?.judged() ?? readJudged(env, now), selection?.settings() ?? claimSettings(env)]);
  const reports: FleetReport[] = await recentWorkerReports(env.db, judged);
  const login = availableLogin(sealedLoginUsable(env.db, env.wrappingKey));
  return (task: string) => fleetSelection(task, reports, settings, login);
}

/** Whether a recent eligible worker can execute this repository task with its required profile and capabilities. */
export const repositoryWorkerAvailable = async (env: ServerEnv, task: string, now: number): Promise<boolean> =>
  (await (await fleetExecutions(env, now))(task)).selected !== null;
