/** Where 1.4 history goes is settled before a cutover changes anything: each server is asked for its Projects, and those it lacks are created there. */
import { cutoverCreatedProjects, cutoverCreationRefused, cutoverMissingProject, cutoverUnansweredDestination } from '@goondocks/myco-shared/setup-guidance';
import { legacyDestinationEnd, type LegacyConfirmation } from '@myco/member/legacy-confirmation.js';
import { completedLegacyVault, readCutoverState } from '@myco/member/legacy-migration.js';
import { repositoryPresent, type LegacyDestination } from '@myco/member/legacy-placement.js';
import { legacyProjectNames } from '@myco/member/legacy-sources.js';
import { deploymentUrl, listDeploymentMemberships } from '@myco/member/registry.js';
import { ServerClient, type FetchLike } from '@myco/member/transport.js';
import { repositoryName, repositoryRemote } from '@myco/utils/git.js';
import { createDeploymentProject, PROJECT_REQUEST_TIMEOUT_MS, projectHoldingRemote, type HeldProject } from './deployment-projects.js';
import { openDeploymentRequests, ROUTE_MISSING, type DeploymentError } from './deployment-reader.js';
import { STATUS_READ_PATH } from './member-reads.js';

/** A 1.4 Project its server does not hold, as it will be created there. */
export interface MissingProject {
  projectId: string;
  serverUrl: string;
  name: string;
  /** The folder's address, or null where it has none or another Project holds it. */
  remote: string | null;
  heldBy: HeldProject | null;
}
interface Moving { projectId: string; root: string | null; vault: string; destination: LegacyDestination }
interface Deps { fetch?: FetchLike; now?: () => number }

const requestsTo = (serverUrl: string, mycoHome: string, deps: Deps) =>
  openDeploymentRequests('registry', { mycoHome, fetch: deps.fetch, now: deps.now, requestTimeoutMs: PROJECT_REQUEST_TIMEOUT_MS }, serverUrl);

const CAUSES: Readonly<Record<string, LegacyConfirmation>> = {
  timeout: 'pending', deferred: 'pending', unreachable: 'unavailable', unavailable: 'unavailable',
  unauthorized: 'sign-in-required', credential_unavailable: 'sign-in-required', [ROUTE_MISSING]: 'update-required',
};
const unanswered = (serverUrl: string, { code, message }: DeploymentError): string =>
  cutoverUnansweredDestination(serverUrl, CAUSES[code] ?? 'unavailable', CAUSES[code] === undefined ? `${code}: ${message}` : undefined);

/**
 * Asks each server about the Projects whose history is still to move there. A Project is held and active, or missing
 * and to be created by an administrator; any other answer is a problem the cutover stops on. It changes nothing.
 */
export async function checkCutoverDestinations(home: string, projects: readonly Moving[], deps: Deps): Promise<{ missing: MissingProject[]; problems: string[] }> {
  const { migrations } = readCutoverState(home);
  const servers = new Map<string, Map<string, Moving[]>>();
  for (const project of projects) {
    if (project.destination.kind !== 'destination' || completedLegacyVault(migrations?.[project.vault]?.projects[project.projectId]?.vault)) continue;
    const { serverUrl } = project.destination, moving = servers.get(serverUrl) ?? new Map<string, Moving[]>();
    servers.set(serverUrl, moving.set(project.projectId, [...(moving.get(project.projectId) ?? []), project]));
  }
  const missing: MissingProject[] = [], problems: string[] = [];
  for (const [serverUrl, moving] of servers) {
    const opened = await requestsTo(serverUrl, home, deps);
    if (!opened.ok) { problems.push(unanswered(serverUrl, opened.error)); continue; }
    const standing = await opened.value.post(STATUS_READ_PATH, {});
    if (!standing.ok) { problems.push(unanswered(serverUrl, standing.error)); continue; }
    const membership = listDeploymentMemberships(home).find(held => deploymentUrl(held.serverUrl) === serverUrl);
    for (const [projectId, sources] of moving) {
      const state = membership === undefined ? 'sign-in-required' : await legacyDestinationEnd(new ServerClient({ ...membership, projectId }, deps.fetch));
      if (state === 'active') continue;
      if (state !== 'project_deleted') { problems.push(`${projectId}: ${cutoverUnansweredDestination(serverUrl, state)}`); continue; }
      if (typeof standing.value.administrator !== 'boolean') { problems.push(`${projectId}: ${cutoverUnansweredDestination(serverUrl, 'update-required')}`); continue; }
      if (!standing.value.administrator) { problems.push(cutoverMissingProject(projectId, serverUrl)); continue; }
      const root = sources.map(source => source.root).find(repositoryPresent) ?? null;
      const remote = root === null ? null : repositoryRemote(root);
      const holder = remote === null ? null : await projectHoldingRemote(opened.value, remote);
      if (holder !== null && !holder.ok) { problems.push(`${projectId}: ${unanswered(serverUrl, holder.error)}`); continue; }
      const heldBy = holder?.value ?? null;
      missing.push({ projectId, serverUrl, heldBy, remote: heldBy === null ? remote : null,
        name: root === null ? legacyProjectNames(sources).get(projectId)! : repositoryName(root, { remote }) });
    }
  }
  return { missing, problems };
}

/**
 * Creates the missing Projects in turn under their 1.4 ids, and stops at the first one its server does not create, with
 * why and what was created before it. An address another Project holds is left with that Project.
 */
export async function createMissingProjects(home: string, missing: readonly MissingProject[], deps: Deps & { onCreated: (project: MissingProject) => void }): Promise<string | null> {
  const created: string[] = [];
  for (const project of missing) {
    const { projectId, serverUrl, name, remote } = project;
    const opened = await requestsTo(serverUrl, home, deps);
    const ask = async (address: string | null) => opened.ok ? createDeploymentProject(opened.value, { name, remote: address, legacyProjectId: projectId }) : opened;
    let address = remote, answer = await ask(address);
    if (address !== null && (answer.ok ? !answer.value.created : answer.error.code === 'archived')) answer = await ask(address = null);
    if (!answer.ok || !answer.value.created || answer.value.projectId !== projectId) {
      const why = !answer.ok && CAUSES[answer.error.code] === undefined ? answer.error.message
        : answer.ok ? cutoverUnansweredDestination(serverUrl, 'update-required') : unanswered(serverUrl, answer.error);
      const lost = !answer.ok && ['pending', 'unavailable'].includes(CAUSES[answer.error.code] ?? '');
      return `${cutoverCreationRefused(projectId, serverUrl, why)} ${cutoverCreatedProjects(created, lost)}`;
    }
    created.push(`${name} (${projectId}) on ${serverUrl}`);
    deps.onCreated({ ...project, remote: address });
  }
  return null;
}
