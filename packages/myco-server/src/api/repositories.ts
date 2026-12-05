import { RepositoryInputError } from '@goondocks/myco-shared/repository';
import type { ServerEnv } from '../core/adapters.js';
import type { OwnerContext } from '../context.js';
import { githubAppConfigured } from '../core/github-app.js';
import { projectRepositories, RepositoryConflictError } from '../core/repositories.js';
import { projectRepositoryListing } from '../db/github-app/project-repositories.js';
import { githubRefusal } from './github-app.js';
import { connectByPerson, remoteMatch } from '../core/github-app-connect.js';
import { badRequest, notFound, ok, readJsonObject, resolveProjectScope } from './scope.js';

/** Fields of the token-era connection body, each refused by name rather than ignored. */
const REMOVED_FIELDS = ['url', 'username', 'credential'] as const;
const CONFLICT = (reason: string) => Response.json({ error: 'conflict', reason }, { status: 409 });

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
export async function handleRepositoryRemote(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  if (await resolveProjectScope(env.db, ctx.member, ctx.params.projectId) === null) return notFound();
  if (await projectRepositories(env).describe(ctx.params.projectId) !== null) return ok({ match: null });
  try { return ok({ match: await remoteMatch(env, ctx.now, ctx.params.projectId) }); }
  catch (error) { return githubRefusal(error); }
}

/**
 * `POST /api/projects/{p}/repository/remote`: an administrator connects the Project to the one repository its remotes
 * name, as GitHub answers now, whoever bound them. `repository` is null, with `match` saying why, when none was saved.
 */
export async function handleConnectRepositoryRemote(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  if (await resolveProjectScope(env.db, ctx.member, ctx.params.projectId) === null) return notFound();
  try { return ok(await connectByPerson(env, ctx.now, ctx.params.projectId, ctx.member.id)); }
  catch (error) {
    if (error instanceof RepositoryConflictError) return CONFLICT(error.message);
    return githubRefusal(error);
  }
}

/** The stored connection and whether this server can use it, from storage alone. */
export async function handleRepository(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  if (await resolveProjectScope(env.db, ctx.member, ctx.params.projectId) === null) return notFound();
  const repositories = projectRepositories(env);
  return ok({ repository: await repositories.describe(ctx.params.projectId), disconnected: await repositories.disconnected(ctx.params.projectId), appConfigured: githubAppConfigured(env) });
}

export async function handleSaveRepository(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  if (await resolveProjectScope(env.db, ctx.member, ctx.params.projectId) === null) return notFound();
  const body = await readJsonObject(ctx.request);
  const removed = REMOVED_FIELDS.find(field => body !== null && field in body);
  if (removed !== undefined) {
    return badRequest(`Nothing was saved: \`${removed}\` is no longer accepted. Choose a repository the GitHub App can read and send PUT /api/projects/${ctx.params.projectId}/repository with { installationId, repositoryId, branch, revision }.`);
  }
  if (body === null || typeof body.installationId !== 'number' || typeof body.repositoryId !== 'number' || typeof body.branch !== 'string'
    || !(body.revision === null || typeof body.revision === 'string')) return badRequest('installationId, repositoryId, branch and current revision are required.');
  try {
    const repository = await projectRepositories(env).save(ctx.params.projectId,
      { installationId: body.installationId, repositoryId: body.repositoryId, branch: body.branch, revision: body.revision }, ctx.member.id, ctx.now);
    return ok({ repository, disconnected: null, appConfigured: true });
  } catch (error) {
    if (error instanceof RepositoryInputError) return badRequest(error.message);
    if (error instanceof RepositoryConflictError) return CONFLICT(error.message);
    return githubRefusal(error);
  }
}

export async function handleRemoveRepository(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  if (await resolveProjectScope(env.db, ctx.member, ctx.params.projectId) === null) return notFound();
  const body = await readJsonObject(ctx.request);
  if (body === null || typeof body.revision !== 'string') return badRequest('Current revision is required.');
  try {
    await projectRepositories(env).remove(ctx.params.projectId, body.revision, ctx.member.id, ctx.now);
    return ok({ removed: true });
  } catch (error) {
    if (error instanceof RepositoryConflictError) return CONFLICT(error.message);
    throw error;
  }
}
