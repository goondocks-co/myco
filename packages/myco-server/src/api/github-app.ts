import type { OwnerContext } from '../context.js';
import type { ServerEnv } from '../core/adapters.js';
import { GitHubAccessRefused, githubAppProjects, MAX_REPOSITORY_PAGE } from '../core/github-app.js';
import { connectByRemote } from '../core/github-app-connect.js';
import { githubAppSetup } from '../core/github-app-setup.js';
import { remotesForAdministrator } from '../db/github-app/project-repositories.js';
import { badRequest, ok, readJsonObject } from './scope.js';

const NO_STORE = { 'cache-control': 'no-store' };

/** A refusal from GitHub access, in the reader's words; anything else propagates. */
export function githubRefusal(error: unknown): Response {
  if (!(error instanceof GitHubAccessRefused)) throw error;
  const status = error.failure === 'github_unavailable' || error.failure === 'rate_limited' ? 503 : 409;
  return Response.json({ error: 'github_access', failure: error.failure, reason: error.message }, { status, headers: NO_STORE });
}

const positiveId = (raw: unknown): number | null => {
  const value = typeof raw === 'string' && /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : raw;
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : null;
};

/** The live facts the dashboard's setup checklist is derived from, asked of GitHub on an admin's check. */
export async function handleGitHubApp(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  return Response.json(await githubAppSetup(env, ctx.now), { headers: NO_STORE });
}

/**
 * `POST /api/github-app/connect` with `{ after? }`: one pass over the Projects an administrator joined, in id order after
 * `after`, connecting each to the one repository its remotes name as GitHub answers now. `next` is the `after` of the
 * following pass, null when none is left. Settings → Repositories runs it on each visit and on a return from GitHub.
 */
export async function handleConnectByRemote(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const body = await readJsonObject(ctx.request);
  const after = body?.after ?? '';
  if (typeof after !== 'string' || after.length > 64) return badRequest('after is the next value an earlier pass answered.');
  try { return ok(await connectByRemote(env, ctx.now, { after })); }
  catch (error) { return githubRefusal(error); }
}

/** Up to this many remotes are listed for an administrator in one answer. */
const REMOTES_FOR_ADMINISTRATOR = 100;
const REMOTE_MAX = 512;

/**
 * `GET /api/github-app/remote-projects?after=`: GitHub remotes no administrator bound, of live Projects with no
 * repository, so Myco never connects a Project by them, each with its Project and the member it came from. In remote
 * order after `after`; `next` is the `after` of the following answer, null when none is left. Read from storage alone.
 */
export async function handleRemoteProjects(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const after = new URL(ctx.request.url).searchParams.get('after') ?? '';
  if (after.length > REMOTE_MAX) return badRequest('after is the next value an earlier answer gave.');
  const rows = await remotesForAdministrator(env.db, after, REMOTES_FOR_ADMINISTRATOR + 1);
  const remotes = rows.slice(0, REMOTES_FOR_ADMINISTRATOR);
  return Response.json({ remotes, next: rows.length > REMOTES_FOR_ADMINISTRATOR ? remotes.at(-1)!.remote : null }, { headers: NO_STORE });
}

/** One page of the App's installations and which accounts this server approved: asked of GitHub on an admin's refresh. */
export async function handleGitHubAppInstallations(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const page = positiveId(new URL(ctx.request.url).searchParams.get('page') ?? '1');
  if (page === null || page > MAX_REPOSITORY_PAGE) return badRequest(`page is a whole number from 1 to ${MAX_REPOSITORY_PAGE}.`);
  try { return Response.json(await githubAppProjects(env, () => ctx.now).installations(page), { headers: NO_STORE }); }
  catch (error) { return githubRefusal(error); }
}

/** One page of an approved installation's repositories. */
export async function handleGitHubAppRepositories(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const installationId = positiveId(ctx.params.installationId);
  const page = positiveId(new URL(ctx.request.url).searchParams.get('page') ?? '1');
  if (installationId === null) return badRequest('installationId is GitHub’s numeric installation id.');
  if (page === null || page > MAX_REPOSITORY_PAGE) return badRequest(`page is a whole number from 1 to ${MAX_REPOSITORY_PAGE}.`);
  try { return Response.json(await githubAppProjects(env, () => ctx.now).repositories(installationId, page), { headers: NO_STORE }); }
  catch (error) { return githubRefusal(error); }
}

/**
 * Approves the GitHub account that holds an installation; GitHub names the account, never the request. Its
 * installation is then usable, so Projects whose remote it reads are connected; when that cannot be asked of GitHub
 * now, the approval stands and `notConnected` says why.
 */
export async function handleApproveGitHubAccount(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const body = await readJsonObject(ctx.request);
  const installationId = positiveId(body?.installationId);
  if (installationId === null) return badRequest('Nothing was approved: send { installationId } with GitHub’s numeric installation id.');
  let account;
  try { account = await githubAppProjects(env, () => ctx.now).approve(installationId, ctx.member.id, ctx.now); }
  catch (error) { return githubRefusal(error); }
  try { return ok({ account, ...await connectByRemote(env, ctx.now, { after: '' }) }); }
  catch (error) {
    if (!(error instanceof GitHubAccessRefused)) throw error;
    return ok({ account, connected: [], next: null, notConnected: error.message });
  }
}

/** Withdraws an account's approval; its installations are no longer offered, saved or minted for. */
export async function handleWithdrawGitHubAccount(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const accountId = positiveId(ctx.params.accountId);
  if (accountId === null) return badRequest('accountId is GitHub’s numeric account id.');
  return ok({ withdrawn: await githubAppProjects(env).withdraw(accountId) });
}
