import { readKpis, type KpiWindow } from '../db/insights/kpis.js';
import { runnerAttempts, runnerFacts, type RunnerAttemptKey } from '../db/runners/recent-runs.js';
import { readFleetProjection } from '../db/runs/fleet.js';
import { listAgents } from '../db/runs/state.js';
import { sessions_listProjects as listProjects } from '../read/catalog/sessions.js';
import type { AdmittedProjects } from '../read/scope.js';
import type { ServerEnv } from './adapters.js';
import { deploymentSettings } from './deployment-settings.js';
import { readCredentialStatus, readDeploymentStatus } from './deployment-status.js';
import { embeddingSwitchStatus, passedOverForHealth } from './embedding/switch.js';
import { fleetTotals, pageRunners, type FleetPage } from './fleet-page.js';
import { readModelCatalogs } from './model-catalogs.js';
import { readSetup } from './setup.js';
import { readRemovedRunners } from './worker-contacts.js';

/** The member a dashboard summary answers, as the decision admitted them, and the Projects it may name to them. */
export interface SummaryViewer {
  env: ServerEnv;
  memberId: string;
  owner: boolean;
  admin: boolean;
  admitted: AdmittedProjects;
  now: number;
}

/** Reads of the Deployment that name no Project. Runner and storage detail an administrator alone may see follows the viewer. */
export const deploymentSummaries = {
  /**
   * The Deployment's leaves, raw to an administrator and redacted to every other member. An administrator is also
   * answered the models each machine's worker listed lately, which say which providers each machine is signed in to.
   */
  async settings({ env, admin, now }: SummaryViewer) {
    const models = admin ? await readModelCatalogs(env.db, now) : undefined;
    return { ...await deploymentSettings(env, !admin), ...(models === undefined ? {} : { models }) };
  },
  projects: ({ env, admitted }: SummaryViewer, { includeArchived }: { includeArchived: boolean }) => listProjects(env.db, admitted, { includeArchived }),
  status: (viewer: SummaryViewer) => readDeploymentStatus(viewer.env, viewer),
  setup: ({ env, memberId, owner, admin, admitted, now }: SummaryViewer) =>
    readSetup(env, { memberId, owner, admitted, machines: admin ? { all: true } : { all: false, memberId }, now }),
  agents: ({ env, admitted }: SummaryViewer) => listAgents(env.db, admitted),
  kpis: ({ env, now }: SummaryViewer, { window }: { window: KpiWindow }) => readKpis(env.db, { window, now }),
  presence: async (_viewer: SummaryViewer) => ({ present: true }),
  /** One page of the active runners, with totals over them all. */
  async fleet({ env, admin, admitted, now }: SummaryViewer, { limit, cursor }: FleetPage) {
    const { observedAt, queue, storedCredentials, runners } = await readFleetProjection(env, admitted, now, admin);
    const page = pageRunners(runners, limit, cursor);
    return { observedAt, queue, ...(storedCredentials === undefined ? {} : { storedCredentials }), runners: page.rows, cursor: page.cursor, totals: fleetTotals(runners) };
  },
  removedRunners: ({ env, admitted, now }: SummaryViewer, { limit, after }: { limit: number; after: { removedAt: number; id: string } | null }) =>
    readRemovedRunners(env.db, admitted, now, limit, after),
  /** One row past the page says whether another page follows. */
  async runnerRuns({ env, admitted }: SummaryViewer, { runnerId, limit, cursor }: { runnerId: string; limit: number; cursor?: RunnerAttemptKey }) {
    const [runner, rows] = await Promise.all([runnerFacts(env.db, runnerId), runnerAttempts(env.db, admitted, runnerId, limit + 1, cursor)]);
    return { runner, rows };
  },
  embeddingSwitch: ({ env, now }: SummaryViewer) => embeddingSwitchStatus(env, now),
  passedOver: ({ env, now }: SummaryViewer) => passedOverForHealth(env, now),
};

/** The credential a member summary answers, and the Projects that credential may name. */
export interface CredentialViewer {
  env: ServerEnv;
  tokenId: string;
  deploymentId: string;
  admitted: AdmittedProjects;
}

/** The same for a member's own machine, over the credential it presents. */
export const credentialSummaries = {
  projects: ({ env, admitted }: CredentialViewer) => listProjects(env.db, admitted),
  status: ({ env, ...credential }: CredentialViewer) => readCredentialStatus(env, credential),
};
