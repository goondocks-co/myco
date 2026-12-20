/** The Projects a signed-in Deployment holds, as the command line finds one by its repository and creates one. */
import { LEGACY_PROJECT_ID_FIELD, PROJECT_BY_REMOTE_PATH } from '@goondocks/myco-shared/member-protocol';
import type { DeploymentHandle, DeploymentOutcome } from './deployment-reader.js';

export const MEMBER_PROJECTS_PATH = '/members/projects';
/** How long the command line waits for a Deployment to answer one request about its Projects. */
export const PROJECT_REQUEST_TIMEOUT_MS = 30_000;

export interface HeldProject { projectId: string; name: string }
type Requests = Pick<DeploymentHandle, 'post'>;

const heldProject = (value: unknown): HeldProject | null => {
  const { projectId, name } = (value ?? {}) as Partial<Record<string, unknown>>;
  return typeof projectId === 'string' && typeof name === 'string' ? { projectId, name } : null;
};
const unreadable = (what: string): DeploymentOutcome<never> => ({ ok: false, error: { code: 'unreadable_answer', message: `the Deployment returned an unreadable ${what}` } });

/** The active Project holding a repository's normalized remote, or null where this member may reach none. */
export async function projectHoldingRemote(client: Requests, remote: string): Promise<DeploymentOutcome<HeldProject | null>> {
  const matched = await client.post(PROJECT_BY_REMOTE_PATH, { remote });
  if (!matched.ok) return matched;
  if (matched.value.project === null) return { ok: true, value: null };
  const project = heldProject(matched.value.project);
  return project === null ? unreadable('project match') : { ok: true, value: project };
}

/**
 * Creates a Project for a repository. `created: false` names the Project already holding its remote, and nothing was
 * created. `legacyProjectId` is the id a Myco 1.4 Project keeps, which an administrator alone may send.
 */
export async function createDeploymentProject(client: Requests, { name, remote, legacyProjectId }: { name: string; remote: string | null; legacyProjectId?: string }): Promise<DeploymentOutcome<HeldProject & { created: boolean }>> {
  const made = await client.post(MEMBER_PROJECTS_PATH, { name, ...(remote === null ? {} : { remote: `https://${remote}` }),
    ...(legacyProjectId === undefined ? {} : { [LEGACY_PROJECT_ID_FIELD]: legacyProjectId }) });
  if (!made.ok) return made;
  const project = heldProject(made.value);
  return project === null ? unreadable('project') : { ok: true, value: { ...project, created: made.value.created !== false } };
}
