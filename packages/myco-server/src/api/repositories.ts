import { RepositoryInputError } from '@goondocks/myco-shared/repository';
import type { ServerEnv } from '../core/adapters.js';
import type { OwnerContext } from '../context.js';
import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectCommand, projectRead } from '../auth/operation-handler.js';
import { RepositoryConflictError } from '../core/repositories.js';
import { projectRepositoryListing } from '../db/github-app/project-repositories.js';
import { githubRefusal } from './github-app.js';
import { badRequest, ok } from './scope.js';

/** Fields of the token-era connection body, each refused by name rather than ignored. */
const REMOVED_FIELDS = ['url', 'username', 'credential'] as const;

function connectionRefusal(error: unknown): Response {
  if (error instanceof RepositoryConflictError) return Response.json({ error: 'conflict', reason: error.message }, { status: 409 });
  return githubRefusal(error);
}

/** How many connected repositories one page of the listing names, at most and by default. */
export const REPOSITORY_PAGE_MAX = 200;

/**
 * One page of live Projects' connected repositories, in Project id order, from storage alone: `?cursor=` is the
 * `cursor` the previous page answered, `?limit=` at most REPOSITORY_PAGE_MAX.
 */
export async function handleProjectRepositories(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const limit = Number(ctx.url.searchParams.get('limit') ?? REPOSITORY_PAGE_MAX);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > REPOSITORY_PAGE_MAX) return badRequest(`limit is a whole number from 1 to ${REPOSITORY_PAGE_MAX}.`);
  return ok(await projectRepositoryListing(env.db, ctx.url.searchParams.get('cursor') ?? '', limit));
}

/**
 * Why a Project with no repository is or is not connected by the remote its machine joined from, asked of GitHub now.
 * Nothing is written; a connected Project answers `{ match: null }`.
 */
export const handleRepositoryRemote = projectRead(dashboardPolicies.projectConnections, () => undefined, ({ repositoryRemote }) => async () => {
  try { return { match: await repositoryRemote() }; }
  catch (error) { return githubRefusal(error); }
});

/**
 * `POST /api/projects/{p}/repository/remote`: an administrator connects the Project to the one repository its remotes
 * name, as GitHub answers now, whoever bound them. `repository` is null, with `match` saying why, when none was saved.
 */
export const handleConnectRepositoryRemote = projectCommand('connectRepository', () => undefined, ok, { refuse: connectionRefusal });

/** The stored connection and whether this server can use it, from storage alone. */
export const handleRepository = projectRead(dashboardPolicies.projectConnections, () => undefined, ({ repository }) => repository);

export const handleSaveRepository = projectCommand('saveRepository', ({ fields }, projectId) => {
  const removed = REMOVED_FIELDS.find(field => field in fields);
  if (removed !== undefined) {
    return badRequest(`Nothing was saved: \`${removed}\` is no longer accepted. Choose a repository the GitHub App can read and send PUT /api/projects/${projectId}/repository with { installationId, repositoryId, branch, revision }.`);
  }
  const { installationId, repositoryId, branch, revision } = fields;
  return typeof installationId === 'number' && typeof repositoryId === 'number' && typeof branch === 'string' && (revision === null || typeof revision === 'string')
    ? { installationId, repositoryId, branch, revision } : badRequest('installationId, repositoryId, branch and current revision are required.');
}, repository => ok({ repository, disconnected: null, appConfigured: true }), {
  refuse: error => error instanceof RepositoryInputError ? badRequest(error.message) : connectionRefusal(error),
});

export const handleRemoveRepository = projectCommand('removeRepository', ({ fields: { revision } }) =>
  typeof revision === 'string' ? revision : badRequest('Current revision is required.'), () => ok({ removed: true }), { refuse: connectionRefusal });
