import { readKpis, type KpiWindow } from '../db/insights/kpis.js';
import { runnerAttempts, runnerFacts, type RunnerAttemptKey } from '../db/runners/recent-runs.js';
import { readFleetProjection, readRunners } from '../db/runs/fleet.js';
import { sessions_listProjects as listProjects } from '../read/catalog/sessions.js';
import type { AdmittedProjects } from '../read/scope.js';
import type { ServerEnv } from './adapters.js';
import { deploymentSettings } from './deployment-settings.js';
import { readCredentialStatus, readDeploymentStatus } from './deployment-status.js';
import { embeddingSwitchStatus, passedOverForHealth } from './embedding/switch.js';
import { fleetTotals, pageRunners, type FleetPage } from './fleet-page.js';
import { readModelCatalogs } from './model-catalogs.js';
import { readSetup } from './setup.js';
import { readSharing } from './sharing.js';
import { pluginsFor } from './plugins.js';
import { retiredRunnerHarnessNotices } from '@goondocks/myco-shared/runner-fleet';
import { memberRunner } from './agents/standing.js';
import { parseOffers, readRemovedRunners } from './worker-contacts.js';

/** The member a dashboard summary answers, as the decision admitted them, and the Projects it may name to them. */
export interface SummaryViewer {
  env: ServerEnv;
  memberId: string;
  owner: boolean;
  admin: boolean;
  admitted: AdmittedProjects;
  now: number;
}

/** Reads of the Deployment that name no Project. What an administrator alone may see is read only for one. */
export const deploymentSummaries = {
  /** The Deployment's leaves, raw, and the models each machine's worker listed lately, which say which providers each machine is signed in to. */
  async settings({ env, now }: SummaryViewer) {
    const models = await readModelCatalogs(env.db, now);
    return { ...await deploymentSettings(env, false), models };
  },
  /** Who archived a Project is told to an administrator. */
  projects: ({ env, admin, admitted }: SummaryViewer, { includeArchived }: { includeArchived: boolean }) => listProjects(env.db, admitted, { includeArchived, archivedBy: admin }),
  status: (viewer: SummaryViewer) => readDeploymentStatus(viewer.env, viewer),
  setup: ({ env, memberId, owner, admin, admitted, now }: SummaryViewer) =>
    readSetup(env, { memberId, owner, admitted, machines: admin ? { all: true } : { all: false, memberId }, now }),
  kpis: ({ env, now }: SummaryViewer, { window }: { window: KpiWindow }) => readKpis(env.db, { window, now }),
  /** What this server's machines share, for everyone on it. */
  sharing: ({ env }: SummaryViewer) => readSharing(env.db),
  /** The plugins session pages take their words from. */
  plugins: ({ env, admin }: SummaryViewer) => pluginsFor(env.db, admin),
  presence: async (_viewer: SummaryViewer) => ({ present: true }),
  /** One page of the active runners, with totals over them all, and to an administrator the server's queue. */
  async fleet({ env, admin, admitted, now }: SummaryViewer, { limit, cursor }: FleetPage) {
    const { runners, ...read }: Awaited<ReturnType<typeof readRunners>> & Partial<Awaited<ReturnType<typeof readFleetProjection>>> =
      await (admin ? readFleetProjection : readRunners)(env, admitted, now);
    const page = pageRunners(runners, limit, cursor);
    return { observedAt: read.observedAt, ...(admin ? { queue: read.queue } : {}),
      runners: page.rows, cursor: page.cursor, totals: fleetTotals(runners) };
  },
  async removedRunners({ env, admin, admitted, now }: SummaryViewer, { limit, after }: { limit: number; after: { removedAt: number; id: string } | null }) {
    const { runners, cursor } = await readRemovedRunners(env.db, admitted, now, limit, after);
    return { runners: admin ? runners : runners.map(memberRunner), cursor };
  },
  /** One row past the page says whether another page follows. */
  async runnerRuns({ env, admitted }: SummaryViewer, { runnerId, limit, cursor }: { runnerId: string; limit: number; cursor?: RunnerAttemptKey }) {
    const [runner, rows] = await Promise.all([runnerFacts(env.db, runnerId), runnerAttempts(env.db, admitted, runnerId, limit + 1, cursor)]);
    return { runner, rows, retiredHarnessNotices: retiredRunnerHarnessNotices(parseOffers(runner?.offers) ?? []) };
  },
  embeddingSwitch: ({ env, now }: SummaryViewer) => embeddingSwitchStatus(env, now),
  passedOver: ({ env, now }: SummaryViewer) => passedOverForHealth(env, now),
};

/** The credential a member summary answers, and the Projects that credential may name. */
export interface CredentialViewer {
  env: ServerEnv;
  tokenId: string;
  deploymentId: string;
  /** Whether the member administers the server and the credential is bound to no Project. */
  admin: boolean;
  admitted: AdmittedProjects;
}

/** The same for a member's own machine, over the credential it presents. */
export const credentialSummaries = {
  projects: ({ env, admitted }: CredentialViewer) => listProjects(env.db, admitted),
  status: ({ env, ...credential }: CredentialViewer) => readCredentialStatus(env, credential),
};
